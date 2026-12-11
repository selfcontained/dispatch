import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { HostClient } from "../src/host-client.js";
import {
  encodeMessage,
  ndjsonDecoder,
  type ClientMessage,
} from "../src/host-framing.js";

const clients: HostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

/** Every current host has the same strict behavior; only old binaries differ. */
const hosts = [
  {
    name: "built-in host",
    advertised: 2,
    journal: true,
    gaps: false,
    connectedInput: false,
    recovery: true,
  },
  {
    name: "supervised enrolled host",
    advertised: 2,
    journal: true,
    gaps: false,
    connectedInput: false,
    recovery: true,
  },
];

async function fixture(
  protocolVersion: number | undefined,
  validSource: (value: unknown) => boolean = () => true
) {
  const events: import("../src/host-framing.js").JournalEntry[] = [];
  const commands: ClientMessage[] = [];
  let acceptPrompts = true;
  const deadline = vi.fn(() => Date.now() + 100);
  const decode = ndjsonDecoder<ClientMessage>();
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      for (const command of decode(chunk)) {
        commands.push(command);
        if (command.type === "hello")
          queueMicrotask(() => {
            socket.push(
              encodeMessage({
                session: {
                  eventsVersion: 1,
                  adapter: null,
                  engineProtocol: null,
                },
                settings: [],
                type: "welcome",
                agentId: "session",
                engine: "claude",
                sessionId: "engine-session",
                resumed: false,
                running: true,
                journalId: "journal",
                journalSeq: 0,
                turn: null,
                commands: [],
                ...(protocolVersion && {
                  sessionProtocolVersion: protocolVersion as 2,
                }),
              })
            );
          });
        if (command.type === "prompt" && acceptPrompts)
          queueMicrotask(() =>
            socket.push(
              encodeMessage({ type: "prompt_accepted", id: command.id })
            )
          );
      }
      callback();
    },
  });
  const client = new HostClient({
    agentId: "session",
    validSource,
    openSocket: async () => socket,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fromSeq: () => 0,
    journalId: () => null,
    onEvent(entry) {
      events.push(entry);
    },
    onWelcome() {},
    onGone() {},
    updateDeadline: deadline,
  });
  clients.push(client);
  await client.connect(1000);
  return {
    client,
    socket,
    events,
    commands,
    deadline,
    holdPrompts() {
      acceptPrompts = false;
    },
  };
}

for (const host of hosts)
  describe(host.name, () => {
    it("preserves prompt journal requirements and sequence-gap policy", async () => {
      const { client, commands } = await fixture(host.advertised);
      await expect(client.prompt("prompt", "hello")).resolves.toBe("accepted");
      const prompt = commands.find((command) => command.type === "prompt")!;
      expect("journalId" in prompt).toBe(host.journal);
      if (host.journal) expect(prompt).toMatchObject({ journalId: "journal" });
      expect(client.acceptsJournalSequence(4, 5)).toBe(true);
      expect(client.acceptsJournalSequence(4, 8)).toBe(host.gaps);
    });
    it("preserves connected versus replay-ready input and attachment semantics", async () => {
      const { client } = await fixture(host.advertised);
      vi.spyOn(client, "isReady").mockReturnValue(false);
      expect(client.canDeliverInput()).toBe(host.connectedInput);
      expect(client.canReuseAttachment()).toBe(host.connectedInput);
      expect(Boolean(client.attachedWelcome())).toBe(host.connectedInput);
    });
    it("preserves acknowledgement-loss handling on disconnect", async () => {
      const { client, socket, deadline, holdPrompts } = await fixture(
        host.advertised
      );
      holdPrompts();
      const result = client.prompt("pending", "hello").catch((error) => error);
      socket.destroy();
      const error = await result;
      expect(error.message).toBe(
        host.recovery
          ? "Runner connection dropped before acknowledgement; execution is unknown."
          : "the agent host connection closed"
      );
      expect(deadline).toHaveBeenCalledTimes(host.recovery ? 1 : 0);
    });
  });

it.each([2] as const)(
  "reconnects without cursor advance after a pre-welcome event (protocol %s)",
  async (protocolVersion) => {
    let cursor = 10;
    const applied: number[] = [];
    const hellos: number[] = [];
    let connection = 0;
    const client = new HostClient({
      agentId: "session",
      validSource: () => true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      fromSeq: () => cursor,
      journalId: () => "journal",
      onEvent(entry) {
        expect(entry.seq).toBe(cursor + 1);
        expect(entry.event.agentId).toBe("session");
        cursor = entry.seq;
        applied.push(entry.seq);
      },
      onWelcome() {},
      onGone() {},
      openSocket: async () => {
        const attempt = ++connection;
        const decode = ndjsonDecoder<ClientMessage>();
        const socket = new Duplex({
          read() {},
          write(chunk, _encoding, callback) {
            for (const command of decode(chunk)) {
              if (command.type !== "hello") continue;
              hellos.push(command.fromSeq);
              queueMicrotask(() => {
                if (attempt === 1) {
                  socket.push(
                    encodeMessage({
                      v: 1,
                      type: "event",
                      seq: 50,
                      at: new Date().toISOString(),
                      journalId: "foreign",
                      event: {
                        type: "settings",
                        agentId: "foreign",
                        settings: [],
                        source: "engine",
                      },
                    })
                  );
                  return;
                }
                socket.push(
                  encodeMessage({
                    session: {
                      eventsVersion: 1,
                      adapter: null,
                      engineProtocol: null,
                    },
                    settings: [],
                    type: "welcome",
                    sessionProtocolVersion: protocolVersion,
                    agentId: "session",
                    engine: "claude",
                    sessionId: "engine",
                    resumed: true,
                    running: true,
                    journalId: "journal",
                    journalSeq: 50,
                    turn: null,
                    commands: [],
                    replayCompleteSupported: true,
                  })
                );
                for (let seq = 11; seq <= 50; seq++)
                  socket.push(
                    encodeMessage({
                      v: 1,
                      type: "event",
                      seq,
                      at: new Date().toISOString(),
                      journalId: "journal",
                      event: {
                        type: "settings",
                        agentId: "session",
                        settings: [],
                        source: "engine",
                      },
                    })
                  );
                socket.push(
                  encodeMessage({
                    type: "replay_complete",
                    journalId: "journal",
                    seq: 50,
                  })
                );
              });
            }
            callback();
          },
        });
        return socket;
      },
    });
    clients.push(client);
    await client.connect(2000, () => false, true);
    expect(hellos.slice(0, 2)).toEqual([10, 10]);
    expect(applied).toEqual(Array.from({ length: 40 }, (_, i) => i + 11));
    expect(cursor).toBe(50);
    expect(client.isReady()).toBe(true);
  }
);

it.each([undefined, 1] as const)(
  "rejects outdated host session protocol %s",
  async (version) => {
    await expect(fixture(version)).rejects.toThrow();
  }
);

it("keeps settings provenance outside the caller-source validator", async () => {
  const { socket, events } = await fixture(2, () => false);
  socket.push(
    encodeMessage({
      v: 1,
      type: "event",
      seq: 1,
      at: "2026-12-04T00:00:00Z",
      journalId: "journal",
      event: {
        type: "settings",
        agentId: "session",
        settings: [],
        source: "engine",
      },
    })
  );
  expect(events).toHaveLength(1);
  expect(events[0].event).toMatchObject({ type: "settings", source: "engine" });
});

it("preserves a terminal replacement outcome for recovery without retrying the old session", async () => {
  const replaced = new RunnerCallError({
    code: "host_replaced",
    message: "host_replaced",
  });
  const openSocket = vi.fn(async () => {
    throw replaced;
  });
  const client = new HostClient({
    agentId: "session",
    validSource: () => true,
    openSocket,
    reconnectError: (error) => (error === replaced ? "gone" : undefined),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fromSeq: () => 0,
    journalId: () => null,
    onEvent() {},
    onWelcome() {},
    onGone() {},
  });
  clients.push(client);
  await expect(client.connect(1000)).rejects.toBe(replaced);
  expect(openSocket).toHaveBeenCalledTimes(1);
});
