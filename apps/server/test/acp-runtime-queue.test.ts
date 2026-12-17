import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  attachedContractHost as attachedHost,
  fixtureSessionSocket,
  encodeFixtureMessage as encodeMessage,
  fixtureJsonLines as ndjsonDecoder,
  scriptedSessionRunner,
} from "./helpers/scripted-session-runner.js";
/**
 * The runtime's prompt queue against scripted public session channels.
 * Fixtures supply lifecycle observations and normalized host messages.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  Infer,
  clientMessage,
  hostMessage,
} from "@dispatch/runner-protocol/contract";
type ClientMessage = Infer<typeof clientMessage>;
type HostMessage = Infer<typeof hostMessage>;
import type {
  PromptSource,
  PromptImage,
} from "../src/agents/acp/prompt-source.js";
import {
  COMBINE_MAX_CHARS,
  COMBINE_MAX_PROMPTS,
  createAcpRuntime,
  hostReconnectDisposition,
} from "./helpers/acp-runtime.js";

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => logger,
  level: "silent",
} as unknown as Parameters<typeof createAcpRuntime>[0]["logger"];

const agentId = "agt_queue_test";
let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const run of cleanup.splice(0)) run();
});

/**
 * A host that answers every prompt with a turn that fails at once, its
 * ack and both turn events written to the socket in a single chunk.
 */
async function fastFailingHost(
  options: {
    welcomeDelayMs?: number;
    dropFirstHello?: boolean;
    /** Journal events from an earlier host incarnation, before this one's. */
    journal?: unknown[];
    /** Holds each answer to a hello until this settles. */
    replayGate?: Promise<void>;
    /**
     * Answer as a real host still starting its engine: a welcome without a
     * running engine or session, the replay, then the running welcome.
     */
    engineStarting?: boolean;
  } = {}
): Promise<{
  stateRoot: string;
  prompts: string[];
  firstHello: Promise<void>;
}> {
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "dispatch-queue-"));
  const dir = path.join(stateRoot, agentId);
  mkdirSync(dir, { recursive: true });
  const prompts: string[] = [];
  let receivedHello!: () => void;
  const firstHello = new Promise<void>((resolve) => {
    receivedHello = resolve;
  });
  let dropped = false;
  let seq = 0;
  const history: HostMessage[] = [];
  const event = (e: unknown): HostMessage => {
    const frame = {
      v: 1,
      type: "event",
      seq: ++seq,
      at: new Date().toISOString(),
      event: e,
    } as HostMessage;
    history.push(frame);
    return frame;
  };
  for (const e of options.journal ?? []) event(e);
  const server = net.createServer((socket) => {
    const decode = ndjsonDecoder<ClientMessage>();
    socket.on("data", (chunk) => {
      for (const message of decode(chunk)) {
        if (message.type === "hello") {
          receivedHello();
          if (options.dropFirstHello && !dropped) {
            dropped = true;
            socket.destroy();
            continue;
          }
          setTimeout(async () => {
            await options.replayGate;
            if (socket.destroyed) return;
            const welcome = (running: boolean) =>
              encodeMessage({
                sessionProtocolVersion: 2,
                session: {
                  eventsVersion: 1,
                  adapter: null,
                  engineProtocol: null,
                },
                commands: [],
                settings: [],
                type: "welcome",

                engine: "claude",
                sessionId: running ? "sess" : "",
                resumed: false,
                running,
                turn: null,
                journalSeq: seq,
                journalId: "fixture-journal",
              } satisfies HostMessage);
            socket.write(welcome(!options.engineStarting));
            const from = message.fromSeq > seq ? 0 : message.fromSeq;
            for (const frame of history)
              if (frame.type === "event" && frame.seq > from)
                socket.write(encodeMessage(frame));
            if (message.replayComplete)
              socket.write(encodeMessage({ type: "replay_complete" }));
            if (options.engineStarting) socket.write(welcome(true));
          }, options.welcomeDelayMs ?? 0);
        } else if (message.type === "prompt") {
          prompts.push(message.text);
          socket.write(
            [
              event({
                origin: "prompt",
                type: "turn",

                state: "started",
                text: message.text,
                source: message.source,
              }),
              { type: "prompt_accepted", id: message.id } satisfies HostMessage,
              event({
                type: "turn",

                state: "settled",
                error: "API Error: 500",
                errorKind: "server_error",
              }),
            ]
              .map(encodeMessage)
              .join("")
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(fixtureSessionSocket(dir), resolve)
  );
  cleanup.push(() => {
    server.close();
    rmSync(stateRoot, { recursive: true, force: true });
  });
  return { stateRoot, prompts, firstHello };
}

describe("AcpRuntime prompt queue", () => {
  it.each(["local", "remote-default"])(
    "holds new work on a legacy built-in host when the default is %s",
    async (selectedDefault) => {
      const selection = await import("../src/runners/host.js");
      const selected = vi
        .spyOn(selection, "defaultRunnerId")
        .mockReturnValue(selectedDefault);
      const fixture = await fastFailingHost();
      const runtime = createAcpRuntime({
        localRunner: scriptedSessionRunner(fixture.stateRoot, agentId, true),
        placement: async () => "local",
        config: {
          agentStateRoot: fixture.stateRoot,
          agentRuntime: "acp",
          dispatchBinDir: "/nonexistent",
        } as Parameters<typeof createAcpRuntime>[0]["config"],
        logger,
        hostSeq: async () => ({ seq: 0, journalId: null }),
        syncJournal: async () => {},
      });
      try {
        const migrate = vi.fn(async () => {});
        runtime.onLegacyMcpIdle?.(migrate);
        expect(await runtime.attach(agentId)).toBe(true);
        await vi.waitFor(() => expect(migrate).toHaveBeenCalledWith(agentId));
        const queued = runtime.prompt(agentId, "after recovery");
        queued.accepted.catch(() => {});
        expect(fixture.prompts).toEqual([]);
      } finally {
        runtime.disownRunnerHost?.(agentId);
        selected.mockRestore();
      }
    }
  );

  it.each([false, true])(
    "queues input before the host welcome, preserving order (disconnect=%s)",
    async (dropFirstHello) => {
      const fixture = await fastFailingHost({
        welcomeDelayMs: 40,
        dropFirstHello,
      });
      const runtime = createAcpRuntime({
        localRunner: scriptedSessionRunner(fixture.stateRoot, agentId),
        config: {
          agentStateRoot: fixture.stateRoot,
          agentRuntime: "acp",
          dispatchBinDir: "/nonexistent",
        } as Parameters<typeof createAcpRuntime>[0]["config"],
        logger,
        hostSeq: async () => ({ seq: 0, journalId: null }),
        syncJournal: async () => {},
      });
      const attaching = runtime.attach(agentId);
      await fixture.firstHello;
      const one = runtime.prompt(agentId, "one", { userMessage: true });
      const two = runtime.prompt(agentId, "two", { userMessage: false });
      expect(fixture.prompts).toEqual([]);
      await expect(attaching).resolves.toBe(true);
      await Promise.all([one.accepted, one.settled, two.accepted, two.settled]);
      expect(fixture.prompts).toEqual(["one", "two"]);
      runtime.disownRunnerHost?.(agentId);
    }
  );

  it("reattaches to a still-running host after replacing the server runtime", async () => {
    const fixture = await fastFailingHost();
    const makeRuntime = () =>
      createAcpRuntime({
        localRunner: scriptedSessionRunner(fixture.stateRoot, agentId),
        config: {
          agentStateRoot: fixture.stateRoot,
          agentRuntime: "acp",
          dispatchBinDir: "/nonexistent",
        } as Parameters<typeof createAcpRuntime>[0]["config"],
        logger,
        hostSeq: async () => ({ seq: 0, journalId: null }),
        syncJournal: async () => {},
      });
    const first = makeRuntime();
    expect(await first.attach(agentId)).toBe(true);
    const before = first.prompt(agentId, "before restart");
    await Promise.all([before.accepted, before.settled]);
    first.disownRunnerHost?.(agentId);
    const second = makeRuntime();
    expect(await second.attach(agentId)).toBe(true);
    const after = second.prompt(agentId, "after restart");
    await Promise.all([after.accepted, after.settled]);
    expect(fixture.prompts).toEqual(["before restart", "after restart"]);
    second.disownRunnerHost?.(agentId);
  });

  it.each([false, true])(
    "delivers input queued during replay past an earlier host's exit (engine starting=%s)",
    async (engineStarting) => {
      // A resumed host keeps the journal, so attaching from a cursor behind
      // the stopped host's exit replays it. That exit ends nothing this host
      // holds, whether the replay runs before or after its engine is up.
      let releaseReplay!: () => void;
      const replayGate = new Promise<void>((resolve) => {
        releaseReplay = resolve;
      });
      const fixture = await fastFailingHost({
        journal: [
          {
            type: "exit",

            code: 0,
            signal: null,
            stderrTail: "",
            expected: true,
          },
        ],
        replayGate,
        engineStarting,
      });
      const runtime = createAcpRuntime({
        localRunner: scriptedSessionRunner(fixture.stateRoot, agentId),
        config: {
          agentStateRoot: fixture.stateRoot,
          agentRuntime: "acp",
          dispatchBinDir: "/nonexistent",
        } as Parameters<typeof createAcpRuntime>[0]["config"],
        logger,
        hostSeq: async () => ({ seq: 0, journalId: "fixture-journal" }),
        syncJournal: async () => {},
      });
      const exits: number[] = [];
      runtime.onEvent((_agentId, event, seq) => {
        if (event.type === "exit") exits.push(seq);
      });
      const attaching = runtime.attach(agentId);
      await fixture.firstHello;
      // Queued on the attaching host, ahead of its replay.
      const next = runtime.prompt(agentId, "after resume", {
        userMessage: true,
      });
      releaseReplay();
      await expect(attaching).resolves.toBe(true);
      await Promise.all([next.accepted, next.settled]);
      expect(fixture.prompts).toEqual(["after resume"]);
      // Still recorded as history.
      expect(exits).toEqual([1]);
      runtime.disownRunnerHost?.(agentId);
    }
  );

  it("attaches a surviving remote host on the first prompt after service startup", async () => {
    const { stateRoot, prompts } = await fastFailingHost();
    const placement = "test-runner";
    const openStream = vi.fn(async (target, op, input) => {
      expect(target).toBe(placement);
      expect(op).toBe("session.attach");
      expect(input).toEqual({ session: agentId });
      return attachedHost(
        net.createConnection(
          fixtureSessionSocket(path.join(stateRoot, agentId))
        )
      );
    });
    const runtime = createAcpRuntime({
      localRunner: scriptedSessionRunner(stateRoot, agentId),
      config: {
        agentStateRoot: stateRoot,
        agentRuntime: "acp",
        dispatchApiUrl: "https://test.invalid",
      } as Parameters<typeof createAcpRuntime>[0]["config"],
      logger,
      hostSeq: async () => ({ seq: 0, journalId: null }),
      placement: async () => placement,
      remote: {
        openStream,
        call: vi.fn(async (_target, op) =>
          op === "session.alive" ? { state: "live" } : undefined
        ),
        available: () => true,
      },
    });
    const delivery = runtime.prompt(agentId, "during service recovery");
    await Promise.all([delivery.accepted, delivery.settled]);
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(prompts).toEqual(["during service recovery"]);
    await runtime.discard(agentId);
  });

  it("takes the next prompt after a turn whose ack and settle arrive together", async () => {
    const { stateRoot, prompts } = await fastFailingHost();
    const runtime = createAcpRuntime({
      localRunner: scriptedSessionRunner(stateRoot, agentId),
      config: {
        agentStateRoot: stateRoot,
        agentRuntime: "acp",
        dispatchBinDir: "/nonexistent",
      },
      logger,
      hostSeq: async () => ({ seq: 0, journalId: null }),
      syncJournal: async () => {},
    });
    cleanup.push(() => runtime.disownRunnerHost?.(agentId));
    expect(await runtime.attach(agentId)).toBe(true);

    const first = runtime.prompt(agentId, "one");
    await first.accepted;
    await first.settled;
    expect(runtime.isBusy(agentId)).toBe(false);

    // The turn is over, so the next prompt goes straight to the host
    // rather than waiting on a settle that already happened.
    const second = runtime.prompt(agentId, "two");
    await Promise.race([
      second.accepted,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("second prompt never sent")), 2_000)
      ),
    ]);
    expect(prompts).toEqual(["one", "two"]);
  });

  it("a prompt that races a turn the engine started itself goes back to the queue", async () => {
    const stateRoot = mkdtempSync(path.join(os.tmpdir(), "dispatch-queue-"));
    const dir = path.join(stateRoot, agentId);
    mkdirSync(dir, { recursive: true });
    let seq = 0;
    const event = (e: unknown): HostMessage =>
      ({
        v: 1,
        type: "event",
        seq: ++seq,
        at: new Date().toISOString(),
        event: e,
      }) as HostMessage;
    const prompts: string[] = [];
    let socket!: net.Socket;
    const write = (...messages: HostMessage[]) =>
      socket.write(messages.map(encodeMessage).join(""));
    const server = net.createServer((s) => {
      socket = s;
      const decode = ndjsonDecoder<ClientMessage>();
      s.on("data", (chunk) => {
        for (const message of decode(chunk)) {
          if (message.type === "hello") {
            write({
              sessionProtocolVersion: 2,
              session: {
                eventsVersion: 1,
                adapter: null,
                engineProtocol: null,
              },
              commands: [],
              settings: [],
              type: "welcome",

              engine: "claude",
              sessionId: "sess",
              resumed: false,
              running: true,
              turn: null,
              journalSeq: seq,
              journalId: "fixture-journal",
            } satisfies HostMessage);
          } else if (message.type === "prompt") {
            prompts.push(message.text);
            if (prompts.length === 1) {
              // The engine's own turn opened just before the prompt arrived.
              write(
                event({
                  origin: "prompt",
                  type: "turn",

                  state: "started",
                  text: "",
                  source: { source: "engine", text: "on its own" },
                }),
                { type: "prompt_deferred", id: message.id }
              );
            } else {
              write(
                event({
                  origin: "prompt",
                  type: "turn",

                  state: "started",
                  text: message.text,
                }),
                { type: "prompt_accepted", id: message.id }
              );
            }
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(fixtureSessionSocket(dir), resolve)
    );
    cleanup.push(() => {
      server.close();
      rmSync(stateRoot, { recursive: true, force: true });
    });
    const runtime = createAcpRuntime({
      localRunner: scriptedSessionRunner(stateRoot, agentId),
      config: {
        agentStateRoot: stateRoot,
        agentRuntime: "acp",
        dispatchBinDir: "/nonexistent",
      },
      logger,
      hostSeq: async () => ({ seq: 0, journalId: null }),
      syncJournal: async () => {},
    });
    expect(await runtime.attach(agentId)).toBe(true);
    const prompt = runtime.prompt(agentId, "next");
    let accepted = false;
    let settled = false;
    void prompt.accepted.then(() => (accepted = true));
    void prompt.settled.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 50));
    // Handed back, not held: it waits in the runtime's queue, unsent.
    expect(prompts).toEqual(["next"]);
    expect(accepted).toBe(false);
    expect(runtime.isBusy(agentId)).toBe(true);
    write(event({ type: "turn", state: "settled", stopReason: "end_turn" }));
    await prompt.accepted;
    expect(prompts).toEqual(["next", "next"]);
    expect(settled).toBe(false);
    write(event({ type: "turn", state: "settled", stopReason: "end_turn" }));
    await prompt.settled;
    expect(runtime.isBusy(agentId)).toBe(false);
  });
});

describe("AcpRuntime user post priority", () => {
  it("keeps a person's posts in order behind a deferred prompt put back ahead of them", async () => {
    const stateRoot = mkdtempSync(path.join(os.tmpdir(), "dispatch-queue-"));
    const dir = path.join(stateRoot, agentId);
    mkdirSync(dir, { recursive: true });
    let seq = 0;
    const event = (e: unknown): HostMessage =>
      ({
        v: 1,
        type: "event",
        seq: ++seq,
        at: new Date().toISOString(),
        event: e,
      }) as HostMessage;
    const prompts: Array<{ id: string; text: string }> = [];
    let socket!: net.Socket;
    const write = (...messages: HostMessage[]) =>
      socket.write(messages.map(encodeMessage).join(""));
    const server = net.createServer((s) => {
      socket = s;
      const decode = ndjsonDecoder<ClientMessage>();
      s.on("data", (chunk) => {
        for (const message of decode(chunk)) {
          if (message.type === "hello") {
            write({
              sessionProtocolVersion: 2,
              session: {
                eventsVersion: 1,
                adapter: null,
                engineProtocol: null,
              },
              commands: [],
              settings: [],
              type: "welcome",

              engine: "claude",
              sessionId: "sess",
              resumed: false,
              running: true,
              turn: null,
              journalSeq: seq,
              journalId: "fixture-journal",
            } satisfies HostMessage);
          } else if (message.type === "prompt") {
            // The first is held unanswered; the test defers it below.
            prompts.push({ id: message.id, text: message.text });
            if (prompts.length > 1) {
              write(
                event({
                  origin: "prompt",
                  type: "turn",

                  state: "started",
                  text: message.text,
                }),
                { type: "prompt_accepted", id: message.id }
              );
            }
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(fixtureSessionSocket(dir), resolve)
    );
    cleanup.push(() => {
      server.close();
      rmSync(stateRoot, { recursive: true, force: true });
    });
    const runtime = await attached(stateRoot);
    const settle = () =>
      write(
        event({
          type: "turn",

          state: "settled",
          stopReason: "end_turn",
        })
      );

    const system = runtime.prompt(agentId, "nudge", {
      source: "system",
      text: "nudge",
    });
    await untilPrompts(prompts, 1);
    const one = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    // The engine's own turn wins the race: the nudge goes back ahead of one.
    write(
      event({
        origin: "prompt",
        type: "turn",

        state: "started",
        text: "",
        source: { source: "engine", text: "on its own" },
      }),
      { type: "prompt_deferred", id: prompts[0]!.id }
    );
    await new Promise((r) => setTimeout(r, 50));
    const two = runtime.prompt(agentId, envelope(2), post(2), {
      delivery: "auto",
    });
    settle();
    await withinSeconds(system.accepted, "the deferred nudge");
    settle();
    await withinSeconds(
      Promise.all([one.accepted, two.accepted]),
      "the person's posts"
    );
    expect(prompts.map((p) => p.text.slice(0, 40))).toEqual([
      "nudge",
      "nudge",
      expect.stringContaining("2 posts arrived"),
    ]);
    const combined = prompts[2]!.text;
    expect(combined.indexOf(envelope(1))).toBeGreaterThan(-1);
    expect(combined.indexOf(envelope(1))).toBeLessThan(
      combined.indexOf(envelope(2))
    );
    settle();
    await withinSeconds(two.settled, "the last settle");
  });
});

describe("AcpRuntime journal reset", () => {
  it("resets the stored cursor when the host journal is behind it", async () => {
    const stateRoot = mkdtempSync(path.join(os.tmpdir(), "dispatch-legacy-"));
    const dir = path.join(stateRoot, agentId);
    mkdirSync(dir, { recursive: true });
    const hellos: number[] = [];
    const entries: HostMessage[] = [
      {
        v: 1,
        type: "event",
        seq: 1,
        at: new Date().toISOString(),
        event: {
          origin: "prompt",
          type: "turn",

          state: "started",
          text: "old turn",
        },
      },
      {
        v: 1,
        type: "event",
        seq: 2,
        at: new Date().toISOString(),
        event: {
          type: "turn",

          state: "settled",
        },
      },
    ];
    const server = net.createServer((socket) => {
      const decode = ndjsonDecoder<ClientMessage>();
      socket.on("data", (chunk) => {
        for (const message of decode(chunk)) {
          if (message.type !== "hello") continue;
          hellos.push(message.fromSeq);
          socket.write(
            encodeMessage({
              sessionProtocolVersion: 2,
              session: {
                eventsVersion: 1,
                adapter: null,
                engineProtocol: null,
              },
              settings: [],
              type: "welcome",

              engine: "claude",
              sessionId: "session",
              journalId: "fixture-journal",
              resumed: true,
              running: true,
              turn: null,
              journalSeq: 2,
              commands: [],
            } satisfies HostMessage)
          );
          for (const entry of entries) {
            if (
              entry.type === "event" &&
              entry.seq > (message.fromSeq > 2 ? 0 : message.fromSeq)
            ) {
              socket.write(encodeMessage(entry));
            }
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(fixtureSessionSocket(dir), resolve)
    );
    cleanup.push(() => {
      server.close();
      rmSync(stateRoot, { recursive: true, force: true });
    });
    const seen: number[] = [];
    const syncs: boolean[] = [];
    const runtime = createAcpRuntime({
      localRunner: scriptedSessionRunner(stateRoot, agentId),
      config: {
        agentStateRoot: stateRoot,
        agentRuntime: "acp",
        dispatchBinDir: "/nonexistent",
      },
      logger,
      hostSeq: async () => ({ seq: 10, journalId: null }),
      syncJournal: async (_id, _journalId, reset) => {
        syncs.push(reset);
      },
    });
    runtime.onEvent((_id, _event, seq) => seen.push(seq));
    expect(await runtime.attach(agentId)).toBe(true);
    await untilPrompts(seen, 2);
    // Native welcome probing is covered in the conformance package; the app sends its stored cursor.
    expect(hellos).toEqual([10]);
    expect(syncs).toEqual([true]);
    expect(seen).toEqual([1, 2]);
  });
});

/**
 * A host whose turns stay open until the test settles them, so prompts can
 * be queued behind a running turn.
 */
async function heldTurnHost(
  steering?: "injected" | "promptRequired" | "error" | "deferred",
  interrupt?: "supported" | "error" | "deferred",
  deferPrompt = false
): Promise<{
  steers: string[];
  cancels: () => number;
  interruptTargets: number[];
  finishInterrupt: () => void;
  finishSteer: () => void;
  finishPrompt: () => void;
  rejectInterrupt: () => void;
  disconnect: () => void;
  stateRoot: string;
  prompts: Array<{
    text: string;
    source?: PromptSource;
    images?: PromptImage[];
  }>;
  settle: () => void;
  startEngine: () => void;
}> {
  let finishPrompt = () => {};
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "dispatch-queue-"));
  const dir = path.join(stateRoot, agentId);
  mkdirSync(dir, { recursive: true });
  const prompts: Array<{
    text: string;
    source?: PromptSource;
    images?: PromptImage[];
  }> = [];
  const steers: string[] = [];
  let cancelCount = 0;
  const interruptTargets: number[] = [];
  let finishInterrupt = () => {};
  let finishSteer = () => {};
  let rejectInterrupt = () => {};
  let seq = 0;
  let live: net.Socket | null = null;
  const event = (e: unknown): HostMessage =>
    ({
      v: 1,
      type: "event",
      seq: ++seq,
      at: new Date().toISOString(),
      event: e,
    }) as HostMessage;
  const server = net.createServer((socket) => {
    // A client may close with unread fixture events during runtime cleanup.
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") throw error;
    });
    live = socket;
    const decode = ndjsonDecoder<ClientMessage>();
    socket.on("data", (chunk) => {
      for (const message of decode(chunk)) {
        if (message.type === "hello") {
          socket.write(
            encodeMessage({
              sessionProtocolVersion: 2,
              session: {
                eventsVersion: 1,
                adapter: null,
                engineProtocol: null,
              },
              commands: [],
              settings: [],
              type: "welcome",

              engine: "claude",
              sessionId: "sess",
              resumed: false,
              running: true,
              steeringSupported: !!steering,
              interruptSupported: !!interrupt,
              turn: null,
              journalSeq: seq,
              journalId: "fixture-journal",
            } satisfies HostMessage)
          );
        } else if (message.type === "interrupt") {
          cancelCount++;
          interruptTargets.push(message.turnSeq);
          rejectInterrupt = () =>
            socket.write(
              encodeMessage({
                type: "error",
                id: message.id,
                message: "cancel rejected",
              })
            );
          finishInterrupt = () =>
            socket.write(
              encodeMessage(
                interrupt === "error"
                  ? {
                      type: "error",
                      id: message.id,
                      message: "cancel rejected",
                    }
                  : { type: "interrupt_result", id: message.id }
              )
            );
          if (interrupt !== "deferred") finishInterrupt();
        } else if (message.type === "cancel") {
          cancelCount++;
        } else if (message.type === "steer") {
          steers.push(message.text);
          if (steering === "promptRequired") {
            socket.write(
              encodeMessage(event({ type: "turn", state: "settled" }))
            );
          }
          finishSteer = () =>
            socket.write(
              encodeMessage(
                steering === "error"
                  ? { type: "error", id: message.id, message: "unconfirmed" }
                  : {
                      type: "steer_result",
                      id: message.id,
                      outcome:
                        steering === "deferred"
                          ? "injected"
                          : (steering ?? "promptRequired"),
                    }
              )
            );
          if (steering !== "deferred") finishSteer();
        } else if (message.type === "prompt") {
          prompts.push({
            text: message.text,
            ...(message.source ? { source: message.source } : {}),
            ...(message.images ? { images: message.images } : {}),
          });
          socket.write(
            encodeMessage(
              event({
                origin: "prompt",
                type: "turn",

                state: "started",
                text: message.text,
                source: message.source,
              })
            )
          );
          finishPrompt = () =>
            socket.write(
              encodeMessage({ type: "prompt_accepted", id: message.id })
            );
          if (!deferPrompt) finishPrompt();
        }
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(fixtureSessionSocket(dir), resolve)
  );
  cleanup.push(() => {
    server.close();
    rmSync(stateRoot, { recursive: true, force: true });
  });
  const settle = () => {
    live?.write(encodeMessage(event({ type: "turn", state: "settled" })));
  };
  return {
    stateRoot,
    prompts,
    startEngine: () =>
      live?.write(
        encodeMessage(
          event({
            origin: "engine",
            type: "turn",

            state: "started",
            text: "engine turn",
          })
        )
      ),
    settle,
    steers,
    cancels: () => cancelCount,
    interruptTargets,
    finishInterrupt: () => finishInterrupt(),
    finishSteer: () => finishSteer(),
    finishPrompt: () => finishPrompt(),
    rejectInterrupt: () => rejectInterrupt(),
    disconnect: () => live?.destroy(),
  };
}

function withinSeconds<T>(
  promise: Promise<T>,
  what: string,
  timeoutMs = 2000
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${what} timed out`)), timeoutMs)
    ),
  ]);
}

async function attached(
  stateRoot: string,
  classifySteering?: Parameters<typeof createAcpRuntime>[0]["classifySteering"],
  preparePromptFiles?: Parameters<
    typeof createAcpRuntime
  >[0]["preparePromptFiles"],
  legacyControllerMcp: boolean | (() => boolean) = false
) {
  const runtime = createAcpRuntime({
    localRunner: scriptedSessionRunner(stateRoot, agentId, legacyControllerMcp),
    classifySteering,
    preparePromptFiles,
    config: {
      agentStateRoot: stateRoot,
      agentRuntime: "acp",
      dispatchBinDir: "/nonexistent",
    },
    logger,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    syncJournal: async () => {},
  });
  cleanup.push(() => runtime.disownRunnerHost?.(agentId));
  expect(await runtime.attach(agentId)).toBe(true);
  return runtime;
}

const post = (n: number): PromptSource => ({
  source: "chat",
  conversation: { streamId: agentId, threadId: null },
  userMessage: true,
  chatMessageId: `00000000-0000-4000-8000-00000000000${n}`,
});
const envelope = (n: number, body = `note ${n}`) =>
  `--- DISPATCH POST (id: ${(post(n) as { chatMessageId: string }).chatMessageId}, from: user) ---\n${body}\n--- END DISPATCH POST ---`;

async function untilPrompts(prompts: unknown[], count: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (prompts.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`expected ${count} prompts, saw ${prompts.length}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("AcpRuntime combining queued posts", () => {
  it("delivers posts queued behind a running turn as one prompt", async () => {
    const { stateRoot, prompts, settle } = await heldTurnHost();
    const runtime = await attached(stateRoot);

    const work = runtime.prompt(agentId, "do the work", {
      source: "system",
      text: "do the work",
    });
    await withinSeconds(work.accepted, "the work");
    const images = [
      { path: "/tmp/one.png", mimeType: "image/png" },
      { path: "/tmp/two.jpg", mimeType: "image/jpeg" },
    ];
    const one = runtime.prompt(agentId, envelope(1), post(1), {
      images: [images[0]!],
    });
    const two = runtime.prompt(agentId, envelope(2), post(2), {
      images: [images[1]!],
    });

    settle();
    await withinSeconds(work.settled, "the work's settle");
    await withinSeconds(one.accepted, "the first post accepted");
    // Were they separate, the second would wait for this settle and go as
    // a call of its own.
    settle();
    await withinSeconds(two.accepted, "the second post accepted");
    expect(prompts.map((p) => p.text.slice(0, 60))).toHaveLength(2);
    const combined = prompts[1]!;
    expect(combined.images).toEqual(images);
    expect(combined.text.indexOf(envelope(1))).toBeGreaterThan(-1);
    expect(combined.text.indexOf(envelope(2))).toBeGreaterThan(
      combined.text.indexOf(envelope(1))
    );
    expect(combined.source).toEqual({
      ...post(1),
      source: "chat",
      chatMessageId: post(1).source === "chat" ? post(1).chatMessageId : "",
      chatMessageIds: [post(1), post(2)].map((p) =>
        p.source === "chat" ? p.chatMessageId : ""
      ),
    });

    await withinSeconds(
      Promise.all([one.settled, two.settled]),
      "both posts settled"
    );
    expect(runtime.isBusy(agentId)).toBe(false);
  });

  it("sends a prompt that arrives while nothing is running alone and unchanged", async () => {
    const { stateRoot, prompts, settle } = await heldTurnHost();
    const runtime = await attached(stateRoot);

    const one = runtime.prompt(agentId, envelope(1), post(1));
    await withinSeconds(one.accepted, "the post");
    expect(prompts).toEqual([{ text: envelope(1), source: post(1) }]);
    settle();
    await withinSeconds(one.settled, "the post's settle");
  });

  it("does not combine a prompt sent to interrupt", async () => {
    const { stateRoot, prompts, settle } = await heldTurnHost();
    const runtime = await attached(stateRoot);

    const work = runtime.prompt(agentId, "do the work");
    await withinSeconds(work.accepted, "the work");
    const images = [
      { path: "/tmp/one.png", mimeType: "image/png" },
      { path: "/tmp/two.jpg", mimeType: "image/jpeg" },
    ];
    const one = runtime.prompt(agentId, envelope(1), post(1), {
      images: [images[0]!],
    });
    const two = runtime.prompt(agentId, envelope(2), post(2), {
      images: [images[1]!],
    });
    const cut = runtime.prompt(agentId, envelope(3), post(3), {
      alone: true,
    });
    const four = runtime.prompt(agentId, envelope(4), post(4));

    settle();
    await withinSeconds(
      Promise.all([one.accepted, two.accepted]),
      "the posts ahead of it"
    );
    expect(prompts).toHaveLength(2);
    settle();
    await withinSeconds(cut.accepted, "the interrupting post");
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toEqual({ text: envelope(3), source: post(3) });
    settle();
    await withinSeconds(four.accepted, "the post behind it");
    expect(prompts[3]).toEqual({ text: envelope(4), source: post(4) });
    settle();
    await withinSeconds(four.settled, "the last settle");
  });

  it("keeps prompts that are not posts on their own", async () => {
    const { stateRoot, prompts, settle } = await heldTurnHost();
    const runtime = await attached(stateRoot);

    const work = runtime.prompt(agentId, "do the work");
    await withinSeconds(work.accepted, "the work");
    const one = runtime.prompt(agentId, envelope(1), post(1));
    const nudge = runtime.prompt(agentId, "a job's nudge", {
      source: "system",
      text: "a job's nudge",
    });
    const two = runtime.prompt(agentId, envelope(2), post(2));
    const three = runtime.prompt(agentId, envelope(3), post(3));

    // The person's posts go ahead of the nudge, together; the nudge alone.
    for (let i = 0; i < 2; i++) (settle(), await untilPrompts(prompts, i + 2));
    await withinSeconds(
      Promise.all([one.accepted, nudge.accepted, two.accepted, three.accepted]),
      "all accepted"
    );
    expect(prompts.map((p) => p.text)).toEqual([
      "do the work",
      expect.stringContaining(envelope(1)),
      "a job's nudge",
    ]);
    expect(prompts[1]!.text).toContain(envelope(2));
    expect(prompts[1]!.text).toContain(envelope(3));
    settle();
    await withinSeconds(nudge.settled, "the last settle");
  });

  it("carries a backlog past the cap into the next turn, dropping nothing", async () => {
    const { stateRoot, prompts, settle } = await heldTurnHost();
    const runtime = await attached(stateRoot);

    const work = runtime.prompt(agentId, "do the work");
    await withinSeconds(work.accepted, "the work");
    const total = COMBINE_MAX_PROMPTS + 2;
    const queued = Array.from({ length: total }, (_, i) =>
      runtime.prompt(agentId, envelope(i % 10, `note ${i}`), post(i % 10))
    );

    settle();
    await untilPrompts(prompts, 2);
    settle();
    await untilPrompts(prompts, 3);
    await withinSeconds(
      Promise.all(queued.map((q) => q.accepted)),
      "every post accepted"
    );
    settle();
    await withinSeconds(
      Promise.all(queued.map((q) => q.settled)),
      "every post settled"
    );
    expect(prompts).toHaveLength(3);
    const body = prompts
      .slice(1)
      .map((p) => p.text)
      .join("\n");
    for (let i = 0; i < total; i++) {
      expect(body).toContain(`note ${i}\n`);
    }
    const first = prompts[1]!.source as { chatMessageIds?: string[] };
    expect(first.chatMessageIds).toHaveLength(COMBINE_MAX_PROMPTS);
  });

  it("holds the combined text under the size cap", async () => {
    const { stateRoot, prompts, settle } = await heldTurnHost();
    const runtime = await attached(stateRoot);

    const work = runtime.prompt(agentId, "do the work");
    await withinSeconds(work.accepted, "the work");
    // Two of these fit under the cap with their envelopes; three do not.
    const big = "x".repeat(Math.floor(COMBINE_MAX_CHARS * 0.4));
    const queued = [1, 2, 3].map((n) =>
      runtime.prompt(agentId, envelope(n, big), post(n))
    );

    settle();
    await untilPrompts(prompts, 2);
    settle();
    await untilPrompts(prompts, 3);
    await withinSeconds(
      Promise.all(queued.map((q) => q.accepted)),
      "every post accepted"
    );
    expect(prompts[1]!.text).toContain(envelope(1, big));
    expect(prompts[1]!.text).toContain(envelope(2, big));
    expect(prompts[1]!.text.length).toBeLessThanOrEqual(COMBINE_MAX_CHARS);
    expect(prompts[2]).toEqual({ text: envelope(3, big), source: post(3) });
    settle();
  });
});

describe("queued post controls", () => {
  const id = (n: number) =>
    (post(n) as { chatMessageId: string }).chatMessageId;
  it("deletes only an unsent prompt and leaves the remaining queue intact", async () => {
    const host = await heldTurnHost();
    const runtime = await attached(host.stateRoot);
    const first = runtime.prompt(agentId, envelope(1), post(1));
    await first.accepted;
    const removed = runtime.prompt(agentId, envelope(2), post(2));
    const kept = runtime.prompt(agentId, envelope(3), post(3));
    expect(runtime.controlQueuedPrompt([agentId], id(1), "delete")).toBe(false);
    expect(
      runtime.controlQueuedPrompt([agentId, "absent"], id(2), "delete")
    ).toBe(false);
    expect(runtime.controlQueuedPrompt([agentId], id(2), "delete")).toBe(true);
    await expect(removed.accepted).rejects.toThrow("deleted");
    expect(runtime.controlQueuedPrompt([agentId], id(2), "send-now")).toBe(
      false
    );
    host.settle();
    await withinSeconds(kept.accepted, "remaining prompt");
    host.settle();
    await Promise.all([first.settled, removed.settled, kept.settled]);
    expect(host.prompts.map((p) => p.text)).toEqual([envelope(1), envelope(3)]);
  });

  it("prioritizes the selected post alone without losing older waiting posts", async () => {
    const host = await heldTurnHost();
    const runtime = await attached(host.stateRoot);
    const first = runtime.prompt(agentId, envelope(1), post(1));
    await first.accepted;
    const older = runtime.prompt(agentId, envelope(2), post(2));
    const urgent = runtime.prompt(agentId, envelope(3), post(3));
    expect(runtime.controlQueuedPrompt([agentId], id(3), "send-now")).toBe(
      true
    );
    host.settle();
    await withinSeconds(urgent.accepted, "urgent post");
    expect(host.prompts.map((p) => p.text)).toEqual([envelope(1), envelope(3)]);
    host.settle();
    await withinSeconds(older.accepted, "older post");
    host.settle();
    await Promise.all([first.settled, older.settled, urgent.settled]);
    expect(host.prompts.map((p) => p.text)).toEqual([
      envelope(1),
      envelope(3),
      envelope(2),
    ]);
  });

  it("interrupts the running turn for a queued post and opens it alone next", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const older = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "queue",
    });
    const urgent = runtime.prompt(agentId, envelope(2), post(2), {
      delivery: "queue",
    });
    expect(host.cancels()).toBe(0);
    expect(runtime.controlQueuedPrompt([agentId], id(2), "interrupt")).toBe(
      true
    );
    await expect.poll(host.cancels).toBe(1);
    expect(host.interruptTargets).toEqual([1]);
    // Already asked for: not asked for twice, and no longer steerable.
    expect(runtime.controlQueuedPrompt([agentId], id(2), "interrupt")).toBe(
      false
    );
    expect(runtime.controlQueuedPrompt([agentId], id(2), "send-now")).toBe(
      false
    );
    expect(host.prompts).toHaveLength(1);
    host.settle();
    await withinSeconds(urgent.accepted, "interrupting post");
    expect(host.prompts.map((p) => p.text)).toEqual(["active", envelope(2)]);
    host.settle();
    await withinSeconds(older.accepted, "older post");
    host.settle();
    await Promise.all([active.settled, older.settled, urgent.settled]);
    expect(host.prompts.map((p) => p.text)).toEqual([
      "active",
      envelope(2),
      envelope(1),
    ]);
    expect(host.cancels()).toBe(1);
  });

  it("refuses to interrupt on a host that cannot stop its turn", async () => {
    const host = await heldTurnHost();
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const queued = runtime.prompt(agentId, envelope(1), post(1));
    expect(runtime.controlQueuedPrompt([agentId], id(1), "interrupt")).toBe(
      false
    );
    expect(host.cancels()).toBe(0);
    host.settle();
    await withinSeconds(queued.accepted, "queued post still delivered");
    host.settle();
    await Promise.all([active.settled, queued.settled]);
  });
});

describe("Send now across conversations", () => {
  const inThread = (n: number, threadId: string | null): PromptSource => ({
    ...post(n),
    conversation: { streamId: agentId, threadId },
  });
  const id = (n: number) =>
    (post(n) as { chatMessageId: string }).chatMessageId;

  it("interrupts a thread turn for a root post, whose turn then answers at the root", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "thread work", inThread(0, "t1"));
    await active.accepted;
    const root = runtime.prompt(agentId, envelope(1), inThread(1, null));
    expect(runtime.controlQueuedPrompt([agentId], id(1), "send-now")).toBe(
      "interrupt"
    );
    await expect.poll(host.cancels).toBe(1);
    expect(host.interruptTargets).toEqual([1]);
    expect(host.steers).toEqual([]);
    host.settle();
    await withinSeconds(root.accepted, "root post opens the next turn");
    expect(host.prompts[1]).toEqual({
      text: envelope(1),
      source: inThread(1, null),
    });
    expect(runtime.inputState?.(agentId).conversation).toEqual({
      streamId: agentId,
      threadId: null,
    });
    host.settle();
    await Promise.all([active.settled, root.settled]);
  });

  it("steers a post from the same thread into the running turn", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "thread work", inThread(0, "t1"));
    await active.accepted;
    const same = runtime.prompt(agentId, envelope(1), inThread(1, "t1"), {
      delivery: "queue",
    });
    expect(runtime.controlQueuedPrompt([agentId], id(1), "send-now")).toBe(
      true
    );
    await withinSeconds(same.accepted, "steered post");
    expect(host.steers).toEqual([envelope(1)]);
    expect(host.cancels()).toBe(0);
    host.settle();
    await Promise.all([active.settled, same.settled]);
  });

  it("interrupts a root turn for a thread post", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "root work", inThread(0, null));
    await active.accepted;
    const thread = runtime.prompt(agentId, envelope(1), inThread(1, "t2"));
    expect(runtime.controlQueuedPrompt([agentId], id(1), "send-now")).toBe(
      "interrupt"
    );
    await expect.poll(host.cancels).toBe(1);
    host.settle();
    await withinSeconds(thread.accepted, "thread post opens the next turn");
    expect(host.steers).toEqual([]);
    expect(runtime.inputState?.(agentId).conversation).toEqual({
      streamId: agentId,
      threadId: "t2",
    });
    host.settle();
    await Promise.all([active.settled, thread.settled]);
  });

  it("interrupts for a post from another stream, such as a task conversation", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "home work", inThread(0, null));
    await active.accepted;
    const task = {
      ...post(1),
      conversation: { streamId: "tsk_other", threadId: null },
    } as PromptSource;
    const queued = runtime.prompt(agentId, envelope(1), task);
    expect(runtime.controlQueuedPrompt([agentId], id(1), "send-now")).toBe(
      "interrupt"
    );
    await expect.poll(host.cancels).toBe(1);
    host.settle();
    await withinSeconds(queued.accepted, "task post");
    host.settle();
    await Promise.all([active.settled, queued.settled]);
  });

  it("keeps steering a steering-excluded post, and refuses a cross-conversation one on a host that cannot interrupt", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "thread work", inThread(0, "t1"));
    await active.accepted;
    const excluded = runtime.prompt(agentId, envelope(1), {
      ...inThread(1, null),
      steeringExcluded: true,
    } as PromptSource);
    const root = runtime.prompt(agentId, envelope(2), inThread(2, null));
    expect(runtime.controlQueuedPrompt([agentId], id(2), "send-now")).toBe(
      false
    );
    expect(runtime.controlQueuedPrompt([agentId], id(1), "send-now")).toBe(
      true
    );
    await withinSeconds(excluded.accepted, "excluded post steered");
    expect(host.steers).toEqual([envelope(1)]);
    expect(host.cancels()).toBe(0);
    host.settle();
    await withinSeconds(root.accepted, "root post waits for its turn");
    host.settle();
    await Promise.all([active.settled, excluded.settled, root.settled]);
  });
});

describe("AcpRuntime interrupt without replacing delivery", () => {
  it("does not cancel the pending message's own turn before its ACK", async () => {
    const host = await heldTurnHost("injected", "supported", true);
    const runtime = await attached(host.stateRoot);
    let started = false;
    runtime.onEvent((_id, event) => {
      if (event.type === "turn" && event.state === "started") started = true;
    });
    const pending = runtime.prompt(agentId, envelope(1), post(1));
    await expect.poll(() => started).toBe(true);
    await expect.poll(() => host.prompts.length).toBe(1);
    expect(
      await runtime.interruptDelivery!(
        [agentId],
        "00000000-0000-4000-8000-000000000001"
      )
    ).toBe(false);
    expect(host.cancels()).toBe(0);
    host.finishPrompt();
    await pending.accepted;
    host.settle();
    await pending.settled;
  });

  it("does not cancel input already accepted into the current turn", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const pending = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await pending.accepted;
    expect(
      await runtime.interruptDelivery!(
        [agentId],
        "00000000-0000-4000-8000-000000000001"
      )
    ).toBe(false);
    expect(host.cancels()).toBe(0);
    host.settle();
    await Promise.all([active.settled, pending.settled]);
  });

  it("holds later delivery until cancellation returns even if settlement arrives first", async () => {
    const host = await heldTurnHost("injected", "deferred");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const queued = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "queue",
    });
    const interrupt = runtime.interruptDelivery!(
      [agentId],
      "00000000-0000-4000-8000-000000000002"
    );
    await expect.poll(host.cancels).toBe(1);
    host.settle();
    await active.settled;
    expect(host.prompts).toHaveLength(1);
    host.finishInterrupt();
    await interrupt;
    await queued.accepted;
    host.settle();
    await queued.settled;
    expect(host.prompts.map((item) => item.text)).toEqual([
      "active",
      envelope(1),
    ]);
    expect(host.interruptTargets).toEqual([1]);
  });

  it("can interrupt while steering awaits acknowledgement, keeping that single attempt", async () => {
    const host = await heldTurnHost("deferred", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const pending = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await expect.poll(() => host.steers.length).toBe(1);
    expect(
      await runtime.interruptDelivery!(
        [agentId],
        "00000000-0000-4000-8000-000000000002"
      )
    ).toBe(true);
    expect(host.cancels()).toBe(1);
    expect(host.interruptTargets).toEqual([1]);
    host.finishSteer();
    await pending.accepted;
    host.settle();
    await Promise.all([active.settled, pending.settled]);
    expect(host.steers).toEqual([envelope(1)]);
    expect(host.prompts.map((item) => item.text)).toEqual(["active"]);
  });

  it("interrupts once without resending accepted input or reordering queued input", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const steered = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await steered.accepted;
    const queued = runtime.prompt(agentId, envelope(2), post(2), {
      delivery: "queue",
    });
    expect(
      await runtime.interruptDelivery!(
        [agentId],
        "00000000-0000-4000-8000-000000000002"
      )
    ).toBe(true);
    expect(
      await runtime.interruptDelivery!(
        [agentId],
        "00000000-0000-4000-8000-000000000002"
      )
    ).toBe(true);
    expect(host.cancels()).toBe(1);
    expect(host.interruptTargets).toEqual([1]);
    expect(host.steers).toEqual([envelope(1)]);
    expect(host.prompts.map((item) => item.text)).toEqual(["active"]);
    host.settle();
    await queued.accepted;
    host.settle();
    await Promise.all([active.settled, steered.settled, queued.settled]);
    expect(host.prompts.map((item) => item.text)).toEqual([
      "active",
      envelope(2),
    ]);
    expect(host.steers).toEqual([envelope(1)]);
  });

  it("refuses unsupported interruption without changing pending delivery", async () => {
    const host = await heldTurnHost();
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const queued = runtime.prompt(agentId, envelope(1), post(1));
    expect(
      await runtime.interruptDelivery!(
        [agentId],
        "00000000-0000-4000-8000-000000000002"
      )
    ).toBe(false);
    expect(host.cancels()).toBe(0);
    host.settle();
    await queued.accepted;
    host.settle();
    await Promise.all([active.settled, queued.settled]);
    expect(host.prompts.map((item) => item.text)).toEqual([
      "active",
      envelope(1),
    ]);
  });
});

describe("AcpRuntime delivery during a turn", () => {
  it("keeps image prompts queued until a turn can carry their images", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", post(0));
    await work.accepted;
    const image = { path: "/tmp/queued.png", mimeType: "image/png" };
    const next = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
      images: [image],
    });
    expect(host.steers).toEqual([]);
    expect(host.prompts).toHaveLength(1);
    host.settle();
    await withinSeconds(next.accepted, "image prompt");
    expect(host.prompts[1]).toEqual({
      text: envelope(1),
      source: post(1),
      images: [image],
    });
    host.settle();
    await Promise.all([work.settled, next.settled]);
  });

  it.each(["auto", "queue"] as const)(
    "delivers a native composer text attachment through the runner with %s routing",
    async (delivery) => {
      const host = await heldTurnHost("injected");
      const deliver = vi.fn(async (_path: string, _purpose: "prompt") => {});
      const runtime = await attached(
        host.stateRoot,
        undefined,
        async (_id, inputs, text) => {
          for (const input of inputs) await deliver(input.path, "prompt");
          return { images: [], text };
        }
      );
      const file = path.join(host.stateRoot, "composer.txt");
      writeFileSync(file, "text from composer");
      const work = runtime.prompt(agentId, "work", post(0));
      await work.accepted;
      const text = envelope(1, `- file: ${file} (text/plain, 18 B)`);
      const attachedText = runtime.prompt(agentId, text, post(1), {
        delivery,
        images: [
          { path: file, mimeType: "text/plain", runnerName: "composer.txt" },
        ],
      });
      if (delivery === "queue") {
        expect(deliver).not.toHaveBeenCalled();
        expect(host.steers).toEqual([]);
        host.settle();
      }
      await withinSeconds(attachedText.accepted, "native text attachment");
      expect(deliver).toHaveBeenCalledExactlyOnceWith(file, "prompt");
      if (delivery === "auto") {
        expect(host.steers).toEqual([text]);
        expect(host.prompts).toHaveLength(1);
      } else {
        expect(host.prompts[1]).toEqual({ text, source: post(1) });
      }
      host.settle();
      await Promise.all([work.settled, attachedText.settled]);
    }
  );
  it("does not settle undispatched input when an engine turn ends during beforeSubmit", async () => {
    const host = await heldTurnHost();
    const runtime = await attached(host.stateRoot);
    let release!: () => void;
    let entered = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = runtime.prompt(
      agentId,
      "scheduled",
      { source: "system", text: "scheduled" },
      {
        beforeSubmit: async () => {
          entered = true;
          await held;
          return true;
        },
      }
    );
    await expect.poll(() => entered).toBe(true);
    host.startEngine();
    await expect.poll(() => runtime.inputState(agentId).active).toBe(true);
    host.settle();
    await expect.poll(() => runtime.inputState(agentId).active).toBe(false);
    release();
    await next.accepted;
    let settled = false;
    void next.settled.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    host.settle();
    await next.settled;
    expect(runtime.isBusy(agentId)).toBe(false);
  });

  it("settles steering accepted into an engine-started turn without leaking pending", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    host.startEngine();
    await expect.poll(() => runtime.isBusy(agentId)).toBe(true);
    const steered = runtime.prompt(
      agentId,
      "advice",
      { source: "chat", chatMessageId: "advice", userMessage: false },
      { delivery: "auto" }
    );
    await withinSeconds(steered.accepted, "engine steering accepted");
    host.settle();
    await expect.poll(() => runtime.isBusy(agentId)).toBe(false);
    await steered.settled;
  });

  it("steers consecutive messages while explicit queue waits, without canceling", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", post(0));
    await work.accepted;
    const later = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "queue",
    });
    const sends = [2, 3].map((n) =>
      runtime.prompt(agentId, envelope(n), post(n), { delivery: "auto" })
    );
    await withinSeconds(Promise.all(sends.map((p) => p.accepted)), "steering");
    expect(host.steers).toEqual([envelope(2), envelope(3)]);
    expect(host.prompts).toHaveLength(1);
    expect(host.cancels()).toBe(0);
    let finished = false;
    void sends[0]!.settled.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    host.settle();
    await withinSeconds(later.accepted, "queued post");
    host.settle();
    await Promise.all([
      work.settled,
      later.settled,
      ...sends.map((p) => p.settled),
    ]);
  });

  it("starts exactly one tracked prompt when the engine wins the idle race", async () => {
    const host = await heldTurnHost("promptRequired");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", post(0));
    await work.accepted;
    const next = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await withinSeconds(next.accepted, "fallback");
    expect(host.steers).toEqual([envelope(1)]);
    expect(host.prompts.map((p) => p.text)).toEqual(["work", envelope(1)]);
    host.settle();
    await next.settled;
    expect(host.cancels()).toBe(0);
  });

  it("keeps messages queued with an older host that does not advertise steering", async () => {
    const host = await heldTurnHost();
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", post(0));
    await work.accepted;
    const next = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    expect(host.steers).toEqual([]);
    expect(host.prompts).toHaveLength(1);
    host.settle();
    await withinSeconds(next.accepted, "old host fallback");
    host.settle();
    await next.settled;
  });

  it("promotes a queued post into the running turn without canceling", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", post(0));
    await work.accepted;
    const next = runtime.prompt(agentId, envelope(1), post(1));
    expect(
      runtime.controlQueuedPrompt(
        [agentId],
        (post(1) as { chatMessageId: string }).chatMessageId,
        "send-now"
      )
    ).toBe(true);
    await withinSeconds(next.accepted, "promotion");
    expect(host.steers).toEqual([envelope(1)]);
    expect(host.cancels()).toBe(0);
    host.settle();
    await next.settled;
  });

  it("does not resend a steer whose delivery failed ambiguously", async () => {
    const host = await heldTurnHost("error");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", post(0));
    await work.accepted;
    const next = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await expect(next.accepted).rejects.toThrow("unconfirmed");
    host.settle();
    await next.settled;
    expect(host.prompts).toHaveLength(1);
    expect(host.steers).toHaveLength(1);
  });
});

describe("conversation-authoritative delivery", () => {
  const inThread = (
    n: number,
    threadId: string | null,
    userMessage = true
  ): PromptSource => ({
    ...post(n),
    conversation: { streamId: agentId, threadId },
    userMessage,
  });

  it.each([null, "thread-a"])(
    "steers only the exact active conversation; Send now from another interrupts (%s)",
    async (threadId) => {
      const host = await heldTurnHost("injected", "supported");
      const runtime = await attached(host.stateRoot);
      const work = runtime.prompt(
        agentId,
        "work",
        inThread(0, threadId, false)
      );
      await work.accepted;
      const other = runtime.prompt(
        agentId,
        "other",
        inThread(1, threadId === null ? "thread-a" : null),
        { delivery: "auto" }
      );
      const same = runtime.prompt(agentId, "same", inThread(2, threadId), {
        delivery: "auto",
      });
      await withinSeconds(same.accepted, "same conversation");
      expect(host.steers).toEqual(["same"]);
      expect(
        runtime.controlQueuedPrompt(
          [agentId],
          (post(1) as { chatMessageId: string }).chatMessageId,
          "send-now"
        )
      ).toBe("interrupt");
      await expect.poll(host.cancels).toBe(1);
      expect(host.steers).toEqual(["same"]);
      expect(runtime.inputState(agentId).conversation?.threadId).toBe(threadId);
      host.settle();
      await withinSeconds(other.accepted, "its own turn");
      expect(host.prompts.map((item) => item.text)).toEqual(["work", "other"]);
      expect(runtime.inputState(agentId).conversation?.threadId).toBe(
        threadId === null ? "thread-a" : null
      );
      host.settle();
      await Promise.all([work.settled, same.settled, other.settled]);
    }
  );

  it("never combines queued sources from different threads, or drops answerIn", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, null));
    await work.accepted;
    const firstSource = { ...inThread(1, "a"), answerIn: "a" };
    const first = runtime.prompt(agentId, "a1", firstSource, {
      delivery: "queue",
    });
    const second = runtime.prompt(agentId, "a2", inThread(2, "a"), {
      delivery: "queue",
    });
    const third = runtime.prompt(agentId, "b", inThread(3, "b"), {
      delivery: "auto",
    });
    const fourth = runtime.prompt(agentId, "a3", inThread(4, "a"), {
      delivery: "queue",
    });
    host.settle();
    await withinSeconds(
      Promise.all([first.accepted, second.accepted]),
      "thread a batch"
    );
    expect(host.prompts[1]!.source).toMatchObject({
      ...firstSource,
      chatMessageIds: [
        (post(1) as { chatMessageId: string }).chatMessageId,
        (post(2) as { chatMessageId: string }).chatMessageId,
      ],
    });
    expect(host.prompts[1]!.text).not.toContain("a3");
    expect(host.steers).toEqual([]);
    host.settle();
    await withinSeconds(third.accepted, "thread b");
    expect(host.prompts[2]!.text).toBe("b");
    host.settle();
    await withinSeconds(fourth.accepted, "remaining thread a");
    host.settle();
    await Promise.all([
      work.settled,
      first.settled,
      second.settled,
      third.settled,
      fourth.settled,
    ]);
  });

  it("steers what the agent is waiting on into its turn, whatever conversation it is in", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, null, false));
    await work.accepted;
    // A review, or a finding settled: from an agent, in its own thread.
    const awaited = runtime.prompt(
      agentId,
      "finding fixed",
      {
        ...inThread(1, "finding-a", false),
        awaited: true,
        answerIn: "finding-a",
      },
      { delivery: "auto" }
    );
    await withinSeconds(awaited.accepted, "awaited steering");
    expect(host.steers).toEqual(["finding fixed"]);
    // Sending a queued awaited post now is allowed for the same reason.
    const later = runtime.prompt(
      agentId,
      "review posted",
      { ...inThread(2, "launch-b", false), awaited: true },
      { delivery: "queue" }
    );
    expect(
      runtime.controlQueuedPrompt(
        [agentId],
        (post(2) as { chatMessageId: string }).chatMessageId,
        "send-now"
      )
    ).toBe(true);
    await withinSeconds(later.accepted, "awaited send-now");
    expect(host.steers).toEqual(["finding fixed", "review posted"]);
    host.settle();
    await Promise.all([work.settled, awaited.settled, later.settled]);
  });

  it("scheduled messages steer without cancelling, while cancelled queued schedules never submit", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, null));
    await work.accepted;
    const scheduled = runtime.prompt(
      agentId,
      "timer",
      { source: "system", text: "timer", scheduleId: "schedule" },
      { delivery: "auto", beforeSubmit: async () => true }
    );
    await withinSeconds(scheduled.accepted, "scheduled steering");
    expect(host.steers).toEqual(["timer"]);
    const controller = new AbortController();
    const cancelled = runtime.prompt(
      agentId,
      "cancelled timer",
      { source: "system", text: "timer", scheduleId: "schedule2" },
      {
        delivery: "queue",
        signal: controller.signal,
        beforeSubmit: async () => false,
      }
    );
    controller.abort();
    await expect(cancelled.accepted).rejects.toThrow("cancelled");
    host.settle();
    await Promise.all([work.settled, scheduled.settled, cancelled.settled]);
    expect(host.prompts).toHaveLength(1);
  });

  it("does not requeue a scheduled message cancelled as steering is declined", async () => {
    const host = await heldTurnHost("promptRequired");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, null));
    await work.accepted;
    const controller = new AbortController();
    const scheduled = runtime.prompt(
      agentId,
      "timer",
      { source: "system", text: "timer", scheduleId: "schedule" },
      {
        delivery: "auto",
        signal: controller.signal,
        beforeSubmit: async () => true,
        onDeferred: async () => controller.abort(),
      }
    );
    await expect(scheduled.accepted).rejects.toThrow("cancelled");
    await scheduled.settled;
    host.settle();
    await work.settled;
    expect(host.prompts).toHaveLength(1);
  });

  it("steers another agent's post into the open turn, whatever conversation it is in", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, "thread-a"));
    await work.accepted;
    const { conversation: _none, ...agentPost } = inThread(1, null, false);
    const advice = runtime.prompt(agentId, "advice", agentPost, {
      delivery: "auto",
    });
    await withinSeconds(advice.accepted, "agent post steering");
    expect(host.steers).toEqual(["advice"]);
    host.settle();
    await Promise.all([work.settled, advice.settled]);
  });

  it("an agent's answer resuming a conversation steers only that conversation", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, "thread-a"));
    await work.accepted;
    const other = runtime.prompt(
      agentId,
      "answer elsewhere",
      inThread(1, "thread-b", false),
      { delivery: "auto" }
    );
    const same = runtime.prompt(
      agentId,
      "answer here",
      inThread(2, "thread-a", false),
      { delivery: "auto" }
    );
    await withinSeconds(same.accepted, "same-conversation answer");
    expect(host.steers).toEqual(["answer here"]);
    host.settle();
    await withinSeconds(other.accepted, "other conversation turn");
    expect(host.prompts.map((item) => item.text)).toEqual([
      "work",
      "answer elsewhere",
    ]);
    host.settle();
    await Promise.all([work.settled, same.settled, other.settled]);
  });

  it("an agent post sent with queue waits for the turn to finish", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, null));
    await work.accepted;
    const later = runtime.prompt(agentId, "later", inThread(1, null, false), {
      delivery: "queue",
    });
    const system = runtime.prompt(
      agentId,
      "nudge",
      { source: "system", text: "nudge" },
      { delivery: "auto" }
    );
    host.settle();
    await withinSeconds(later.accepted, "queued agent post");
    host.settle();
    await withinSeconds(system.accepted, "system prompt");
    expect(host.steers).toEqual([]);
    expect(host.prompts.map((item) => item.text)).toEqual([
      "work",
      "later",
      "nudge",
    ]);
    host.settle();
    await Promise.all([work.settled, later.settled, system.settled]);
  });

  it("delivers a person's post ahead of agent and system posts queued before it", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, "thread-a"));
    await work.accepted;
    const findingA = runtime.prompt(
      agentId,
      "finding a",
      inThread(1, "thread-b", false),
      { delivery: "auto" }
    );
    const system = runtime.prompt(agentId, "nudge", {
      source: "system",
      text: "nudge",
    });
    const user1 = runtime.prompt(agentId, "user one", inThread(2, null), {
      delivery: "auto",
    });
    const findingB = runtime.prompt(
      agentId,
      "finding b",
      inThread(3, "thread-c", false),
      { delivery: "auto" }
    );
    const user2 = runtime.prompt(agentId, "user two", inThread(4, "thread-d"), {
      delivery: "auto",
    });
    const all = [work, findingA, system, user1, findingB, user2];
    for (let i = 2; i <= all.length; i++) {
      host.settle();
      await untilPrompts(host.prompts, i);
    }
    expect(host.steers).toEqual([]);
    expect(host.prompts.map((item) => item.text)).toEqual([
      "work",
      "user one",
      "user two",
      "finding a",
      "nudge",
      "finding b",
    ]);
    host.settle();
    await Promise.all(all.map((item) => item.settled));
  });

  it("rechecks against the newly started turn when the previous turn settles", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "work", inThread(0, "a"));
    await work.accepted;
    const next = runtime.prompt(agentId, "b", inThread(1, "b"), {
      delivery: "queue",
    });
    const follow = runtime.prompt(agentId, "b follow-up", inThread(2, "b"), {
      delivery: "auto",
    });
    const old = runtime.prompt(agentId, "a later", inThread(3, "a"), {
      delivery: "queue",
    });
    host.settle();
    await withinSeconds(
      Promise.all([next.accepted, follow.accepted]),
      "new conversation"
    );
    expect(host.steers).toEqual([]);
    expect(host.prompts[1]!.source?.conversation?.threadId).toBe("b");
    host.settle();
    await withinSeconds(
      old.accepted,
      "previous conversation gets its own turn"
    );
    host.settle();
    await old.settled;
  });

  it("unknown legacy active sources queue user input safely", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    const work = runtime.prompt(agentId, "legacy");
    await work.accepted;
    const user = runtime.prompt(agentId, "root user", inThread(1, null), {
      delivery: "auto",
    });
    expect(host.steers).toEqual([]);
    host.settle();
    await withinSeconds(user.accepted, "legacy fallback");
    host.settle();
    await user.settled;
  });
});

describe("AcpRuntime explicit interruption", () => {
  it("retries migration after an in-flight file preparation discovers a legacy host", async () => {
    const host = await heldTurnHost();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let legacy = false;
    const prepare = vi.fn(
      async (_agentId: string, images: PromptImage[], text: string) => {
        await gate;
        return { images, text };
      }
    );
    const runtime = await attached(
      host.stateRoot,
      undefined,
      prepare,
      () => legacy
    );
    const migrate = vi.fn(async () => {});
    runtime.onLegacyMcpIdle?.(migrate);
    const delivery = runtime.prompt(agentId, "queued file", undefined, {
      images: [
        {
          path: "/tmp/fixture.txt",
          mimeType: "text/plain",
          runnerName: "fixture.txt",
        },
      ],
    });
    delivery.accepted.catch(() => {});
    try {
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
      legacy = true;
      host.disconnect();
      await vi.waitFor(() =>
        expect(runtime.runnerHosts?.("local")).toContainEqual(
          expect.objectContaining({
            legacyControllerMcp: true,
            attachedEpoch: expect.any(Number),
          })
        )
      );
      expect(migrate).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(migrate).toHaveBeenCalledWith(agentId));
      expect(host.prompts).toEqual([]);
    } finally {
      release();
    }
  });

  it("notifies legacy migration only after a turn's pending interrupt clears", async () => {
    const host = await heldTurnHost("injected", "deferred");
    const runtime = await attached(host.stateRoot, undefined, undefined, true);
    const migrate = vi.fn(async () => {});
    runtime.onLegacyMcpIdle?.(migrate);
    host.startEngine();
    await vi.waitFor(() => expect(runtime.hasOpenTurn?.(agentId)).toBe(true));
    const interrupted = runtime.interruptDelivery?.(
      [agentId],
      "unrelated-block"
    );
    await vi.waitFor(() => expect(host.cancels()).toBe(1));
    const settled = new Promise<void>((resolve) => {
      const off = runtime.onEvent((_id, event) => {
        if (event.type === "turn" && event.state === "settled") {
          off();
          resolve();
        }
      });
    });
    host.settle();
    await settled;
    expect(migrate).not.toHaveBeenCalled();
    host.finishInterrupt();
    await interrupted;
    expect(migrate).toHaveBeenCalledWith(agentId);
  });
  it("keeps interrupts ahead of declined steering without cancelling a later turn", async () => {
    const host = await heldTurnHost("promptRequired", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const fallback = runtime.prompt(agentId, "ordinary fallback", post(1), {
      delivery: "auto",
    });
    const urgent = runtime.prompt(agentId, "urgent", post(2), {
      delivery: "interrupt",
    });
    const second = runtime.prompt(agentId, "urgent two", post(3), {
      delivery: "interrupt",
    });
    await withinSeconds(urgent.accepted, "urgent before fallback");
    expect(host.steers).toEqual(["ordinary fallback"]);
    expect(host.prompts.map((p) => p.text)).toEqual(["active", "urgent"]);
    expect(host.interruptTargets).toEqual([]);
    host.settle();
    await withinSeconds(second.accepted, "second urgent before fallback");
    expect(host.interruptTargets).toEqual([]);
    host.settle();
    await withinSeconds(fallback.accepted, "ordinary fallback after urgent");
    expect(host.prompts.map((p) => p.text)).toEqual([
      "active",
      "urgent",
      "urgent two",
      "ordinary fallback",
    ]);
    expect(host.interruptTargets).toEqual([]);
    host.settle();
    await Promise.all([
      active.settled,
      urgent.settled,
      second.settled,
      fallback.settled,
    ]);
  });

  it("cancels once, waits for settlement, then opens urgent origin before old queue", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const old = runtime.prompt(agentId, "old", post(1), { delivery: "queue" });
    const origin = {
      ...post(2),
      conversation: { streamId: "other", threadId: "urgent-thread" },
    } as PromptSource;
    const image = { path: "/tmp/urgent.png", mimeType: "image/png" };
    const urgent = runtime.prompt(agentId, "urgent", origin, {
      delivery: "interrupt",
      images: [image],
    });
    await expect.poll(host.cancels).toBe(1);
    expect(host.prompts).toHaveLength(1);
    expect(host.steers).toEqual([]);
    expect(host.interruptTargets).toEqual([1]);
    expect(
      runtime.controlQueuedPrompt([agentId], post(2).chatMessageId!, "send-now")
    ).toBe(false);
    host.settle();
    await withinSeconds(urgent.accepted, "urgent accepted");
    expect(host.prompts[1]).toEqual({
      text: "urgent",
      source: origin,
      images: [image],
    });
    expect(host.prompts).toHaveLength(2);
    host.settle();
    await withinSeconds(old.accepted, "old accepted");
    host.settle();
    await Promise.all([active.settled, urgent.settled, old.settled]);
    expect(host.cancels()).toBe(1);
  });

  it("holds dispatch until a late cancel response and never cancels the following urgent turn", async () => {
    const host = await heldTurnHost("injected", "deferred");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const urgent = runtime.prompt(agentId, "urgent one", post(1), {
      delivery: "interrupt",
    });
    await expect.poll(host.cancels).toBe(1);
    const second = runtime.prompt(agentId, "urgent two", post(2), {
      delivery: "interrupt",
    });
    host.settle();
    await active.settled;
    // A new urgent post after settlement also must not target the next turn.
    const third = runtime.prompt(agentId, "urgent three", post(3), {
      delivery: "interrupt",
    });
    expect(host.prompts).toHaveLength(1);
    host.finishInterrupt();
    await withinSeconds(urgent.accepted, "first urgent");
    expect(host.cancels()).toBe(1);
    host.settle();
    await withinSeconds(second.accepted, "second urgent");
    host.settle();
    await withinSeconds(third.accepted, "third urgent");
    host.settle();
    await Promise.all([urgent.settled, second.settled, third.settled]);
    expect(host.prompts.map((p) => p.text)).toEqual([
      "active",
      "urgent one",
      "urgent two",
      "urgent three",
    ]);
    expect(host.cancels()).toBe(1);
  });

  it("fails cancellation visibly without sending urgent or disturbing old queued work", async () => {
    const host = await heldTurnHost("injected", "error");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const old = runtime.prompt(agentId, "old", post(1), { delivery: "queue" });
    const urgent = runtime.prompt(agentId, "urgent", post(2), {
      delivery: "interrupt",
    });
    await expect(urgent.accepted).rejects.toThrow("cancel rejected");
    await urgent.settled;
    expect(runtime.hasOpenTurn(agentId)).toBe(true);
    expect(host.prompts.map((p) => p.text)).toEqual(["active"]);
    expect(host.steers).toEqual([]);
    // Explicit retry makes a fresh cancel attempt on the same active turn.
    const retry = runtime.prompt(agentId, "urgent", post(2), {
      delivery: "interrupt",
    });
    await expect(retry.accepted).rejects.toThrow("cancel rejected");
    expect(host.cancels()).toBe(2);
    host.settle();
    await withinSeconds(old.accepted, "old queued work");
    host.settle();
    await Promise.all([active.settled, old.settled, retry.settled]);
  });

  it("fails a disconnected cancellation instead of retaining the submission lock", async () => {
    const host = await heldTurnHost("injected", "deferred");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const urgent = runtime.prompt(agentId, "urgent", post(1), {
      delivery: "interrupt",
    });
    await expect.poll(host.cancels).toBe(1);
    host.disconnect();
    await expect(
      withinSeconds(urgent.accepted, "disconnected cancel")
    ).rejects.toThrow("execution is unknown");
    await urgent.settled;
    expect(host.prompts).toHaveLength(1);
  });

  it("a late cancel rejection only fails posts targeting that turn", async () => {
    const host = await heldTurnHost("injected", "deferred");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const urgent = runtime.prompt(agentId, "urgent", post(1), {
      delivery: "interrupt",
    });
    await expect.poll(host.cancels).toBe(1);
    host.settle();
    await active.settled;
    const later = runtime.prompt(agentId, "idle urgent", post(2), {
      delivery: "interrupt",
    });
    host.rejectInterrupt();
    await expect(urgent.accepted).rejects.toThrow("cancel rejected");
    await withinSeconds(later.accepted, "idle urgent after cancel error");
    host.settle();
    await Promise.all([urgent.settled, later.settled]);
    expect(host.cancels()).toBe(1);
    expect(host.prompts.map((p) => p.text)).toEqual(["active", "idle urgent"]);
  });

  it("rejects unsupported active interruption and accepts interrupt when idle without cancellation", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot);
    expect(runtime.inputState?.(agentId).interruptSupported).toBe(false);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    const urgent = runtime.prompt(agentId, "urgent", post(1), {
      delivery: "interrupt",
    });
    await expect(urgent.accepted).rejects.toThrow("cannot safely interrupt");
    host.settle();
    await active.settled;
    const idle = runtime.prompt(agentId, "idle urgent", post(2), {
      delivery: "interrupt",
    });
    await withinSeconds(idle.accepted, "idle urgent");
    expect(host.cancels()).toBe(0);
    host.settle();
    await idle.settled;
  });

  it("does not cancel when active work settles before the interrupt pump resumes", async () => {
    const host = await heldTurnHost("injected", "supported");
    const runtime = await attached(host.stateRoot);
    const active = runtime.prompt(agentId, "active", post(0));
    await active.accepted;
    host.settle();
    await active.settled;
    const urgent = runtime.prompt(agentId, "urgent", post(1), {
      delivery: "interrupt",
    });
    await withinSeconds(urgent.accepted, "urgent after settlement");
    expect(host.cancels()).toBe(0);
    host.settle();
    await urgent.settled;
  });
});

describe("intent-aware steering", () => {
  const decision = (
    choice: "steer_current" | "queue_next" | "keep_existing_default"
  ) => ({ choice, valid: () => true, finish: vi.fn() });
  it("queues independent same-discussion work until the active turn settles", async () => {
    const host = await heldTurnHost("injected");
    const chosen = decision("queue_next");
    const classify = vi.fn(async () => chosen);
    const runtime = await attached(host.stateRoot, classify);
    await runtime.prompt(agentId, "work", post(0)).accepted;
    const later = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await vi.waitFor(() =>
      expect(chosen.finish).toHaveBeenCalledWith("queued")
    );
    expect(host.steers).toEqual([]);
    expect(host.prompts).toHaveLength(1);
    host.settle();
    await withinSeconds(later.accepted, "separate turn");
    expect(host.prompts).toHaveLength(2);
    host.settle();
  });
  it("steers relevant cross-discussion corrections without canceling or moving output", async () => {
    const host = await heldTurnHost("injected");
    const chosen = decision("steer_current");
    const runtime = await attached(host.stateRoot, async () => chosen);
    await runtime.prompt(agentId, "work", post(0)).accepted;
    const next = runtime.prompt(
      agentId,
      envelope(1),
      { ...post(1), conversation: { streamId: agentId, threadId: "other" } },
      { delivery: "auto" }
    );
    await withinSeconds(next.accepted, "classified steer");
    expect(host.steers).toEqual([envelope(1)]);
    expect(chosen.finish).toHaveBeenCalledWith("steered");
    expect(host.cancels()).toBe(0);
    expect(host.prompts).toHaveLength(1);
    host.settle();
  });
  it("expires a late classification when its target turn finishes", async () => {
    const host = await heldTurnHost("injected");
    let resolve!: (value: ReturnType<typeof decision>) => void;
    const classify = vi.fn(
      () =>
        new Promise<ReturnType<typeof decision>>((r) => {
          resolve = r;
        })
    );
    const runtime = await attached(host.stateRoot, classify);
    await runtime.prompt(agentId, "work", post(0)).accepted;
    const next = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce());
    host.settle();
    await withinSeconds(next.accepted, "queued turn starts");
    const chosen = decision("steer_current");
    resolve(chosen);
    await vi.waitFor(() =>
      expect(chosen.finish).toHaveBeenCalledWith("expired")
    );
    expect(host.steers).toEqual([]);
    expect(host.prompts).toHaveLength(2);
    host.settle();
  });
  it("lets Send now override a pending classification", async () => {
    const host = await heldTurnHost("injected");
    let resolve!: (value: ReturnType<typeof decision>) => void;
    const classify = vi.fn(
      () =>
        new Promise<ReturnType<typeof decision>>((r) => {
          resolve = r;
        })
    );
    const runtime = await attached(host.stateRoot, classify);
    await runtime.prompt(agentId, "work", post(0)).accepted;
    const source = post(1);
    const next = runtime.prompt(agentId, envelope(1), source, {
      delivery: "auto",
    });
    expect(
      runtime.controlQueuedPrompt(
        [agentId],
        (source as { chatMessageId: string }).chatMessageId,
        "send-now"
      )
    ).toBe(true);
    await withinSeconds(next.accepted, "manual override");
    const chosen = decision("queue_next");
    resolve(chosen);
    await vi.waitFor(() =>
      expect(chosen.finish).toHaveBeenCalledWith("overridden")
    );
    expect(host.steers).toEqual([envelope(1)]);
    host.settle();
  });
  it("falls back to current delivery rules when classification fails", async () => {
    const host = await heldTurnHost("injected");
    const runtime = await attached(host.stateRoot, async () => {
      throw new Error("unavailable");
    });
    await runtime.prompt(agentId, "work", post(0)).accepted;
    await withinSeconds(
      runtime.prompt(agentId, envelope(1), post(1), { delivery: "auto" })
        .accepted,
      "fallback"
    );
    expect(host.steers).toEqual([envelope(1)]);
    host.settle();
  });
  it("preserves user order when later classification finishes first", async () => {
    const host = await heldTurnHost("injected");
    const resolves: ((value: ReturnType<typeof decision>) => void)[] = [];
    const runtime = await attached(
      host.stateRoot,
      () => new Promise((resolve) => resolves.push(resolve))
    );
    await runtime.prompt(agentId, "work", post(0)).accepted;
    const first = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    const second = runtime.prompt(agentId, envelope(2), post(2), {
      delivery: "auto",
    });
    resolves[1]!(decision("steer_current"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.steers).toEqual([]);
    resolves[0]!(decision("steer_current"));
    await withinSeconds(
      Promise.all([first.accepted, second.accepted]),
      "ordered steering"
    );
    expect(host.steers).toEqual([envelope(1), envelope(2)]);
    host.settle();
  });
  it("bounds classification wait and ignores a result after the deadline", async () => {
    const host = await heldTurnHost("injected");
    let resolve!: (value: ReturnType<typeof decision>) => void;
    const runtime = await attached(
      host.stateRoot,
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    await runtime.prompt(agentId, "work", post(0)).accepted;
    const next = runtime.prompt(agentId, envelope(1), post(1), {
      delivery: "auto",
    });
    await withinSeconds(next.accepted, "deadline fallback", 4500);
    const late = decision("queue_next");
    resolve(late);
    await vi.waitFor(() => expect(late.finish).toHaveBeenCalledWith("expired"));
    expect(host.steers).toEqual([envelope(1)]);
    host.settle();
  });
  it("does not classify explicit queue, images, awaited inputs, commands, or idle prompts", async () => {
    const host = await heldTurnHost("injected");
    const classify = vi.fn(async () => decision("queue_next"));
    const runtime = await attached(host.stateRoot, classify);
    await runtime.prompt(agentId, "work", post(0)).accepted;
    runtime.prompt(agentId, "later", post(1), { delivery: "queue" });
    runtime.prompt(agentId, "image", post(2), {
      delivery: "auto",
      images: [{ path: "/tmp/image", mimeType: "image/png" }] as PromptImage[],
    });
    await runtime.prompt(
      agentId,
      "awaited",
      { ...post(3), awaited: true },
      { delivery: "auto" }
    ).accepted;
    await runtime.prompt(
      agentId,
      "command",
      { ...post(4), steeringExcluded: true },
      { delivery: "auto" }
    ).accepted;
    expect(classify).not.toHaveBeenCalled();
    host.settle();
  });
});

it("keeps retained hosts reconnecting while the server requires a runner update", () => {
  expect(
    hostReconnectDisposition(
      new RunnerCallError({
        code: "fenced",
        message: "This runner must update",
        details: { reason: "runner_update_required" },
      })
    )
  ).toBe("retry");
});

it("does not queue an unreachable-host stop across an update hold", async () => {
  const call = vi.fn();
  const wait = vi.fn();
  const runtime = createAcpRuntime({
    placement: async () => "test-runner",
    config: { agentRuntime: "acp", agentStateRoot: "/tmp" } as never,
    logger,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    remote: { available: () => true, call, openStream: vi.fn() },
    holds: {
      isHeld: () => true,
      wait,
      onRelease: () => () => {},
      current: () => undefined,
      countWith: () => () => {},
      isResuming: () => false,
    },
  });
  expect(await runtime.stopUnreachableHost!(agentId, "same-launch")).toBe(
    "deferred"
  );
  expect(wait).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
});

it("preserves a same-launch attachment that recovers while stop resolves placement", async () => {
  const fixture = await fastFailingHost();
  let pendingPlacement = false;
  let entered!: () => void;
  let release!: () => void;
  const enteredPlacement = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = createAcpRuntime({
    localRunner: scriptedSessionRunner(fixture.stateRoot, agentId),
    placement: async () => {
      if (pendingPlacement) {
        pendingPlacement = false;
        entered();
        await gate;
      }
      return null;
    },
    config: { agentRuntime: "acp", agentStateRoot: fixture.stateRoot } as never,
    logger,
    hostSeq: async () => ({ seq: 0, journalId: null }),
  });
  pendingPlacement = true;
  const stopping = runtime.stopUnreachableHost!(agentId, "same-launch");
  await enteredPlacement;
  expect(await runtime.attach(agentId)).toBe(true);
  release();
  expect(await stopping).toBe("recovered");
  expect(await runtime.attach(agentId)).toBe(true);
  runtime.disownRunnerHost?.(agentId);
});
