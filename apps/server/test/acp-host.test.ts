/** App host policy over the typed in-process runner. Native ownership: acp-host.native.test.ts. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import { fakeSessionHost } from "./helpers/fake-session-host.js";
import {
  controllerPlacement,
  createTestRunnerHolds,
  runnerDirectory,
} from "./helpers/runner-host-public.js";
import {
  parseClientMessage,
  type DriverEvent,
} from "@dispatch/runner-protocol/host";
import { operations, type Req } from "@dispatch/runner-protocol/contract";
import type { RuntimeLaunch } from "../src/agents/runtime.js";
const logger = { info() {}, warn() {}, debug() {}, error() {} } as never;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const launchFor = (agentId: string): RuntimeLaunch => ({
  agentId,
  cwd: "/fixture/checkout",
  engine: "claude",
  model: null,
  bins: { claudeBin: "unused", codexBin: null },
  systemPrompt: "Be brief.",
  mcp: {
    name: "dispatch",
    ...runnerDirectory({}).mcpUrl(controllerPlacement(), agentId),
    token: "tok",
  },
  env: {},
  pathPrefix: [],
  resumeSessionId: null,
});
function fixture(
  id = "agt_host",
  host = fakeSessionHost(id, () => Date.now()),
  cursor = 0,
  journalId: string | null = null
) {
  const seen: Array<{ event: DriverEvent; seq: number }> = [];
  const synced: Array<{ journalId: string | null; reset: boolean }> = [];
  const runtime = createAcpRuntime({
    config: { agentStateRoot: "/fixture/state", acpAdapter: { bin: "unused" } },
    logger,
    localRunner: () => host.session,
    hostSeq: async () => ({ seq: cursor, journalId }),
    syncJournal: async (_id, next, reset) => {
      synced.push({ journalId: next, reset });
    },
  });
  runtime.onEvent((_id, event, seq) => {
    seen.push({ event, seq });
    host.notify();
  });
  cleanups.push(() => host.close());
  cleanups.push(() => runtime.stop(id, true));
  const event = (check: (event: DriverEvent) => boolean) =>
    new Promise<void>((resolve) => {
      const off = runtime.onEvent((_id, event) => {
        if (check(event)) {
          off();
          resolve();
        }
      });
    });
  const echo = async (text: string) => {
    const settled = event((e) => e.type === "turn" && e.state === "settled");
    const output = event(
      (e) =>
        e.type === "message_chunk" &&
        e.part.type === "text" &&
        e.part.text === text
    );
    const delivery = runtime.prompt(id, text);
    await delivery.accepted;
    await delivery.settled;
    await output;
    await settled;
  };
  return { id, host, runtime, seen, synced, event, echo };
}
describe("agent host policy", () => {
  it("stops an idle orphan without replay and resumes the same session for the next prompt", async () => {
    const first = fixture();
    const session = await first.runtime.launch(launchFor(first.id));
    await first.echo("before update");
    const next = fixture(first.id, first.host);
    expect(await next.runtime.stopIdleHostForRecovery!(first.id)).toBe(true);
    expect(await next.runtime.listHosted()).not.toContain(first.id);
    expect(next.seen).toEqual([]);
    expect(
      await next.runtime.launch({
        ...launchFor(first.id),
        resumeSessionId: session.sessionId,
      })
    ).toMatchObject({ sessionId: session.sessionId, resumed: true });
    await next.echo("after update");
  });
  it("leaves an orphan host with an unsettled turn running", async () => {
    const first = fixture();
    first.host.controls.autoSettle = false;
    await first.runtime.launch(launchFor(first.id));
    const started = first.event(
      (e) => e.type === "turn" && e.state === "started"
    );
    const active = first.runtime.prompt(first.id, "active");
    await active.accepted;
    await started;
    const next = fixture(first.id, first.host);
    expect(await next.runtime.stopIdleHostForRecovery!(first.id)).toBe(false);
    expect(await next.runtime.listHosted()).toContain(first.id);
    expect(next.seen).toEqual([]);
    first.host.settle();
    await active.settled;
  });
  it("never falls back to a plain stop when a turn opens after probation's welcome", async () => {
    const f = fixture();
    f.host.controls.autoSettle = false;
    const runners = runnerDirectory({ child: () => f.host.session });
    const sessions = runners.sessions({ timeoutMs: 5000, pollMs: 50 });
    const original = sessions.client.bind(sessions);
    const runtime = createAcpRuntime({
      config: { agentStateRoot: "/fixture/state" },
      logger,
      hostSeq: async () => ({ seq: 0, journalId: null }),
      syncJournal: async () => {},
      runners: {
        ...runners,
        sessions: () => ({
          ...sessions,
          client: (options) => {
            const client = original(options),
              connect = client.connect.bind(client);
            client.connect = async (...args) => {
              const welcome = { ...(await connect(...args)) };
              await client.prompt("race", "active");
              return welcome;
            };
            return client;
          },
        }),
      },
    });
    cleanups.push(() => runtime.stop(f.id, true));
    expect(await runtime.stopIdleHostForRecovery!(f.id)).toBe(false);
    expect(f.host.calls.filter((c) => c.op === "session.stop")).toMatchObject([
      { input: { force: false, idleOnly: true } },
    ]);
    expect(await runtime.listHosted()).toContain(f.id);
  });
  it.each([
    [{ type: "shutdown", force: false, idleOnly: true }, true],
    [{ type: "shutdown", quiesceId: "lease" }, true],
    [{ type: "shutdown", idleOnly: "yes" }, false],
  ] as const)("parses shutdown %j", (message, valid) => {
    expect(parseClientMessage(message)).toEqual(valid ? message : null);
  });
  it.each(["stale", "gone"] as const)(
    "does not claim a %s session",
    async (state) => {
      const f = fixture();
      if (state === "stale") f.host.stale();
      else await f.runtime.stop(f.id, true);
      expect(await f.runtime.listHosted()).not.toContain(f.id);
      expect(await f.runtime.isAlive(f.id)).toBe(false);
    }
  );
  it("reports enumeration failures without claiming another session", async () => {
    const f = fixture();
    f.host.on("session.list", async () => {
      throw new Error("Unable to enumerate owned processes");
    });
    await expect(f.runtime.listHosted()).rejects.toThrow(
      "Unable to enumerate owned processes"
    );
  });
  it.each(["claude", "codex", "opencode"] as const)(
    "forwards complete oversized %s launch context on initial and resumed launches",
    async (engine) => {
      const f = fixture();
      const context = "Persona rule\n".repeat(6000) + "FINAL BRIEFING RULE";
      const session = await f.runtime.launch({
        ...launchFor(f.id),
        engine,
        firstText: context,
      });
      await f.runtime.stop(f.id, true);
      await f.runtime.launch({
        ...launchFor(f.id),
        engine,
        firstText: context,
        resumeSessionId: session.sessionId,
      });
      const requests = f.host.calls
        .filter((c) => c.op === "session.launch")
        .map((c) => c.input);
      expect(requests).toHaveLength(2);
      expect(requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            engine,
            firstText: context,
            resume: session.sessionId,
            systemText: "Be brief.",
          }),
        ])
      );
    }
  );
  it("launches, replays contiguous events after the watermark, and stops", async () => {
    const first = fixture();
    await first.runtime.launch(launchFor(first.id));
    await first.echo("first");
    const cursor = first.seen.at(-1)!.seq;
    const next = fixture(first.id, first.host, cursor, "journal");
    expect(await next.runtime.attach(first.id)).toBe(true);
    expect(next.seen).toEqual([]);
    await next.echo("next");
    expect(next.seen[0]!.seq).toBe(cursor + 1);
    const all = fixture(first.id, first.host, 0, "journal");
    const replayed = all.event(
      (e) => e.type === "turn" && e.state === "settled"
    );
    await all.runtime.attach(first.id);
    await replayed;
    await all.host.observe(() => all.seen.length === all.host.entries.length);
    expect(all.seen.map((e) => e.seq)).toEqual(all.seen.map((_, i) => i + 1));
    await all.runtime.stop(first.id, true);
    expect(await all.runtime.isAlive(first.id)).toBe(false);
  });
  it.each([
    [1, "other"],
    [22974, "old"],
  ] as const)(
    "resets a replaced journal from cursor %i",
    async (cursor, journal) => {
      const first = fixture();
      await first.runtime.launch(launchFor(first.id));
      await first.echo("current");
      const next = fixture(first.id, first.host, cursor, journal);
      const replayed = next.event(
        (e) => e.type === "turn" && e.state === "settled"
      );
      await next.runtime.attach(first.id);
      await replayed;
      expect(next.seen.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(next.synced).toContainEqual({ journalId: "journal", reset: true });
    }
  );
  it("preserves an intact journal identity across app replacement", async () => {
    const first = fixture();
    await first.runtime.launch(launchFor(first.id));
    await first.echo("before restart");
    const next = fixture(first.id, first.host, 3, "journal");
    await next.runtime.attach(first.id);
    expect(next.synced.some((item) => item.reset)).toBe(false);
    expect(next.seen).toEqual([]);
    await next.echo("after restart");
  });
  it.each([
    "Could not find the codex CLI",
    "Host log: adapter is not executable",
  ])("surfaces runner launch failure: %s", async (message) => {
    const f = fixture();
    f.host.on("session.launch", async () => {
      throw new Error(message);
    });
    f.host.on("session.alive", async () => ({ state: "gone" }));
    await expect(f.runtime.launch(launchFor(f.id))).rejects.toThrow(message);
    expect(await f.runtime.isAlive(f.id)).toBe(false);
  });
});

const uncertain =
  "Runner connection dropped before acknowledgement; execution is unknown.";
const attempt = "11111111-1111-4111-8111-111111111111";
async function updateFixture() {
  const id = "agt_update_ack",
    host = fakeSessionHost(id, () => Date.now());
  const holds = createTestRunnerHolds({
    store: { read: async () => [], write: async () => {} },
    logger,
  });
  const seen: Array<{ event: DriverEvent; seq: number }> = [];
  const replies: unknown[] = [];
  let seq = 0,
    journal: string | null = null;
  const runtime = createAcpRuntime({
    config: { agentStateRoot: "/fixture/state" },
    logger,
    holds,
    placement: async () => "update-runner",
    hostSeq: async () => ({ seq, journalId: journal }),
    syncJournal: async (_id, next, reset) => {
      journal = next;
      if (reset) seq = 0;
    },
    remote: {
      available: () => true,
      call: async (_id, op, input) => host.runner.call(op, input),
      openStream: async (_id, op, input) => host.session.openStream(op, input),
    } as never,
  });
  runtime.onEvent((_id, event, next) => {
    seen.push({ event, seq: next });
    if (next > 0) seq = next;
    host.notify();
  });
  const original = host.controls.inbound;
  host.controls.inbound = (message, drop) => {
    replies.push(message);
    return original?.(message, drop);
  };
  await runtime.attach(id);
  cleanups.push(() => host.close());
  cleanups.push(() => holds.close());
  cleanups.push(async () => {
    host.controls.outbound = undefined;
    host.controls.inbound = undefined;
    host.controls.offline = false;
    await holds.release("update-runner", attempt, "cancelled");
    await runtime.stop(id, true);
  });
  return { id, host, runtime, holds, seen, replies, observe: host.observe };
}
describe("host acknowledgement recovery", () => {
  it.each([
    "unclaimed",
    "claimed",
    "claimed-without-receipt",
    "accepted",
    "rotated",
    "old-host",
    "interrupted-replay",
    "expired",
    "unheld",
    "wrong-receipt-journal",
    "silent-receipt",
    "receipt-channel-lost",
    "aborted",
  ] as const)("reconciles lost prompt acknowledgement (%s)", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = await updateFixture();
    const host = f.host;
    const replies: (typeof host.snapshot)[] = [];
    const claimed = mode === "claimed" || mode === "claimed-without-receipt";
    const unclaimed = [
      "unclaimed",
      "unheld",
      "expired",
      "wrong-receipt-journal",
      "silent-receipt",
      "receipt-channel-lost",
      "aborted",
    ].includes(mode);
    let dropped = false,
      replayInterrupted = false;
    const abort = new AbortController();
    const begin = () => {
      if (mode !== "unheld")
        void f.holds.begin("update-runner", attempt, {
          ...(mode === "expired" ? { boundMs: 1000 } : {}),
        });
    };
    host.controls.outbound = (message, drop) => {
      if (
        message.type === "prompt" &&
        host.commands.filter((m) => m.type === "prompt").length === 1
      ) {
        begin();
        if (unclaimed) {
          drop();
          return false;
        }
      }
    };
    if (claimed) {
      host.controls.autoSettle = false;
      host.controls.onPrompt = (message) => {
        host.receipts.set(message.id, "claimed");
        host.start(message);
      };
    }
    host.controls.inbound = (message, drop) => {
      f.replies.push(message);
      if (message.type === "welcome") replies.push(message);
      if (
        mode === "interrupted-replay" &&
        dropped &&
        !replayInterrupted &&
        message.type === "replay_complete"
      ) {
        replayInterrupted = true;
        drop();
        queueMicrotask(() => {
          host.controls.offline = false;
        });
        return false;
      }
      if (message.type === "prompt_receipt_result") {
        if (mode === "silent-receipt") return false;
        if (mode === "receipt-channel-lost") queueMicrotask(drop);
        if (
          mode === "wrong-receipt-journal" ||
          mode === "claimed-without-receipt"
        )
          return { ...message, journalId: "wrong" };
      }
      if (
        message.type === "welcome" &&
        dropped &&
        (mode === "aborted" || mode === "rotated")
      )
        return {
          ...message,
          turn: { seq: 0, startedAt: new Date(0).toISOString() },
        };
      if (message.type === "welcome" && mode === "old-host")
        return { ...message, promptReceiptSupported: undefined };
      if (
        !dropped &&
        ((claimed &&
          message.type === "event" &&
          message.event.type === "turn" &&
          message.event.state === "started") ||
          message.type === "prompt_accepted")
      ) {
        dropped = true;
        drop();
        return false;
      }
    };
    const delivery = f.runtime.prompt(f.id, "proof-count", undefined, {
      signal: abort.signal,
    });
    let outcome: string | undefined;
    const result = delivery.accepted
      .then(
        () => "accepted",
        (error: Error) => error.message
      )
      .then((value) => (outcome = value));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.controls.offline).toBe(true);
    expect(f.runtime.getPermissions(f.id).connected).toBe(false);
    expect(outcome).toBe(mode === "unheld" ? uncertain : undefined);
    if (mode === "expired") {
      await vi.advanceTimersByTimeAsync(999);
      expect(outcome).toBeUndefined();
    }
    if (mode === "rotated") host.rotate();
    if (unclaimed) dropped = true;
    if (mode === "aborted") abort.abort();
    if (mode !== "expired") host.controls.offline = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe(
      ["unclaimed", "accepted", "interrupted-replay"].includes(mode)
        ? "accepted"
        : uncertain
    );
    await delivery.settled;
    const prompts = host.commands.filter((m) => m.type === "prompt"),
      queries = host.commands.filter((m) => m.type === "prompt_receipt");
    expect(prompts).toHaveLength(mode === "unclaimed" ? 2 : 1);
    if (mode === "unclaimed") expect(prompts[1]).toEqual(prompts[0]);
    if (!["unheld", "old-host", "rotated", "expired"].includes(mode))
      expect(queries).toEqual([
        {
          type: "prompt_receipt",
          id: prompts[0]!.id,
          journalId: prompts[0]!.journalId,
        },
      ]);
    else expect(queries).toEqual([]);
    expect(host.prompts).toHaveLength(
      unclaimed && mode !== "unclaimed" ? 0 : 1
    );
    if (claimed) {
      const next = f.runtime.prompt(f.id, "next prompt", undefined, {
        delivery: "queue",
      });
      let accepted = false;
      void next.accepted.then(() => {
        accepted = true;
      });
      await f.holds.release("update-runner", attempt, "committed");
      expect(f.runtime.hasOpenTurn(f.id)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(accepted).toBe(false);
      expect(
        host.commands.some(
          (m) => m.type === "prompt" && m.text === "next prompt"
        )
      ).toBe(false);
      host.controls.onPrompt = undefined;
      host.controls.autoSettle = true;
      host.settle();
      await vi.advanceTimersByTimeAsync(0);
      await next.accepted;
      await next.settled;
      expect(f.runtime.isBusy(f.id)).toBe(false);
    }
    if (["aborted", "rotated", "silent-receipt"].includes(mode)) {
      // A known open turn gates the next queued prompt until its explicit settlement.
      if (mode === "aborted" || mode === "rotated")
        host.event({ type: "turn", state: "settled", stopReason: "end_turn" });
      await f.holds.release("update-runner", attempt, "committed");
      host.controls.outbound = undefined;
      host.controls.inbound = undefined;
      host.controls.offline = false;
      const next = f.runtime.prompt(f.id, "next prompt", undefined, {
        delivery: "queue",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await next.accepted;
      await next.settled;
      expect(f.runtime.isBusy(f.id)).toBe(false);
    }
  });
});
const permission = {
  id: "permission",
  toolCallId: "tool",
  title: "Write protected file",
  details: "protected operation",
  createdAt: new Date(0).toISOString(),
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" as const },
    { optionId: "no", name: "Deny", kind: "reject_once" as const },
  ],
};
function requirePermission(host: ReturnType<typeof fakeSessionHost>) {
  host.controls.autoSettle = false;
  host.controls.onPrompt = (message) => {
    host.receipts.set(message.id, "accepted");
    host.send({ type: "prompt_accepted", id: message.id });
    host.start(message);
    host.event({ type: "permissions", requests: [permission] });
  };
}
describe("permissions and input coordination", () => {
  it.each([
    "matches",
    "changed",
    "already-answered",
    "different-session",
    "different-journal",
    "unlisted-option",
  ] as const)(
    "validates pending permission answer after reconnect (%s)",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const f = await updateFixture();
      requirePermission(f.host);
      const active = f.runtime.prompt(f.id, "protected work");
      await active.accepted;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.runtime.getPermissions(f.id).requests).toEqual([permission]);
      await f.holds.begin("update-runner", attempt);
      f.host.controls.outbound = (message, drop) => {
        if (
          message.type === "answer_permission" &&
          f.host.commands.filter((m) => m.type === "answer_permission")
            .length === 1 &&
          mode !== "already-answered"
        ) {
          drop();
          return false;
        }
      };
      f.host.controls.inbound = (message, drop) => {
        if (
          mode === "already-answered" &&
          message.type === "permission_answered"
        ) {
          drop();
          return false;
        }
        if (message.type === "welcome") {
          if (mode === "different-session")
            return { ...message, sessionId: "different" };
          if (mode === "different-journal")
            return { ...message, journalId: "different" };
          if (mode === "changed")
            return {
              ...message,
              permissions: message.permissions?.map((p) => ({
                ...p,
                details: "changed operation",
              })),
            };
        }
      };
      const result = f.runtime
        .answerPermission(
          f.id,
          permission.id,
          mode === "unlisted-option" ? "absent" : "allow"
        )
        .then(
          () => "answered",
          (error: Error) => error.message
        );
      await vi.advanceTimersByTimeAsync(0);
      expect(f.host.controls.offline).toBe(true);
      f.host.controls.offline = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toBe(mode === "matches" ? "answered" : uncertain);
      expect(
        f.host.commands.filter((m) => m.type === "answer_permission")
      ).toHaveLength(mode === "matches" ? 2 : 1);
      if (mode === "matches" || mode === "already-answered") {
        await active.settled;
        expect(f.host.snapshot.permissions).toEqual([]);
      }
    }
  );
  it.each(["allow", "no", "cancel"] as const)(
    "keeps approval pending until %s",
    async (choice) => {
      const f = fixture();
      requirePermission(f.host);
      await f.runtime.launch({ ...launchFor(f.id), fullAccess: false });
      const pending = f.event(
        (e) => e.type === "permissions" && e.requests.length === 1
      );
      const turn = f.runtime.prompt(f.id, "protected");
      await turn.accepted;
      await pending;
      expect(f.runtime.hasOpenTurn(f.id)).toBe(true);
      await expect(
        f.runtime.answerPermission(f.id, permission.id, "invented")
      ).rejects.toThrow(/did not offer/);
      expect(f.runtime.getPermissions(f.id).requests).toEqual([permission]);
      const settled = f.event(
        (e) => e.type === "turn" && e.state === "settled"
      );
      if (choice === "cancel") await f.runtime.cancel(f.id);
      else await f.runtime.answerPermission(f.id, permission.id, choice);
      await turn.settled;
      await settled;
      expect(f.runtime.getPermissions(f.id).requests).toEqual([]);
      await expect(
        f.runtime.answerPermission(f.id, permission.id, "allow")
      ).rejects.toThrow(/no longer pending/);
    }
  );
  it("steers a follow-up once into its discussion and keeps the other discussion queued", async () => {
    const f = fixture();
    f.host.controls.autoSettle = false;
    await f.runtime.launch({
      ...launchFor(f.id),
      engine: "antigravity",
      fullAccess: false,
    });
    const post = (n: number, threadId: string) => ({
      source: "chat" as const,
      chatMessageId: `message-${n}`,
      userMessage: true,
      conversation: { streamId: f.id, threadId },
    });
    const started = f.event((e) => e.type === "turn" && e.state === "started");
    const first = f.runtime.prompt(f.id, "root work", post(1, "a"));
    await first.accepted;
    await started;
    let firstSettled = false;
    void first.settled.then(() => {
      firstSettled = true;
    });
    const same = f.runtime.prompt(f.id, "same discussion", post(2, "a"), {
      delivery: "auto",
    });
    const other = f.runtime.prompt(f.id, "other discussion", post(3, "b"), {
      delivery: "auto",
    });
    await same.accepted;
    expect(firstSettled).toBe(false);
    expect(f.host.commands.filter((m) => m.type === "steer")).toHaveLength(1);
    expect(f.host.prompts).toHaveLength(1);
    const completed = f.host.observe(
      () => f.seen.filter(({ event }) => event.type === "turn").length === 4
    );
    f.host.controls.autoSettle = true;
    f.host.settle();
    await first.settled;
    await same.settled;
    await other.settled;
    await completed;
    expect(
      f.seen
        .filter(({ event }) => event.type === "turn")
        .map(({ event }) => event)
    ).toMatchObject([
      { state: "started", source: post(1, "a") },
      { state: "settled" },
      { state: "started", source: post(3, "b") },
      { state: "settled" },
    ]);
    expect(f.seen.filter(({ event }) => event.type === "steered")).toHaveLength(
      1
    );
  });
  it("interrupts active work before starting urgent input in a separate turn", async () => {
    const f = fixture();
    f.host.controls.autoSettle = false;
    await f.runtime.launch(launchFor(f.id));
    const started = f.event((e) => e.type === "turn" && e.state === "started");
    const active = f.runtime.prompt(f.id, "active work");
    await active.accepted;
    await started;
    f.host.controls.autoSettle = true;
    const completed = f.host.observe(
      () => f.seen.filter(({ event }) => event.type === "turn").length === 4
    );
    const urgent = f.runtime.prompt(
      f.id,
      "urgent",
      {
        source: "chat",
        chatMessageId: "urgent",
        userMessage: true,
        conversation: { streamId: f.id, threadId: "other" },
      },
      { delivery: "interrupt" }
    );
    await urgent.settled;
    await active.settled;
    await completed;
    expect(
      f.seen
        .filter(({ event }) => event.type === "turn")
        .map(({ event }) => event.type === "turn" && event.state)
    ).toEqual(["started", "settled", "started", "settled"]);
    expect(f.host.commands.filter((m) => m.type === "interrupt")).toHaveLength(
      1
    );
  });
  it("keeps steering queued during update and never resends an in-flight steer", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = await updateFixture();
    requirePermission(f.host);
    const active = f.runtime.prompt(f.id, "protected");
    await active.accepted;
    await vi.advanceTimersByTimeAsync(0);
    f.host.controls.outbound = (message) => {
      if (message.type === "steer")
        void f.holds.begin("update-runner", attempt);
    };
    f.host.controls.inbound = (message, drop) => {
      if (message.type === "steer_result") {
        drop();
        return false;
      }
    };
    const steer = f.runtime.prompt(
      f.id,
      "in flight",
      { source: "chat", chatMessageId: "one" },
      { delivery: "auto" }
    );
    const result = steer.accepted.catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(uncertain);
    const queued = f.runtime.prompt(
      f.id,
      "queue this",
      { source: "chat", chatMessageId: "two" },
      { delivery: "auto", alone: true }
    );
    const promoted = f.runtime.prompt(
      f.id,
      "send this",
      { source: "chat", chatMessageId: "three" },
      { alone: true }
    );
    expect(f.runtime.controlQueuedPrompt([f.id], "three", "send-now")).toBe(
      true
    );
    f.host.controls.offline = false;
    f.host.controls.inbound = undefined;
    f.host.controls.outbound = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    await f.holds.release("update-runner", attempt, "committed");
    f.host.controls.onPrompt = undefined;
    f.host.controls.autoSettle = true;
    await f.runtime.answerPermission(f.id, permission.id, "allow");
    await active.settled;
    await queued.settled;
    await promoted.settled;
    expect(f.host.commands.filter((m) => m.type === "steer")).toHaveLength(1);
    expect(f.host.commands.filter((m) => m.type === "prompt")).toHaveLength(3);
  });
  it("defers steering when the update hold begins during submission preparation", async () => {
    const f = await updateFixture();
    requirePermission(f.host);
    const active = f.runtime.prompt(f.id, "protected");
    await active.accepted;
    await f.observe(() => f.runtime.getPermissions(f.id).requests.length === 1);
    const preparing = Promise.withResolvers<void>(),
      submit = Promise.withResolvers<boolean>(),
      deferred = Promise.withResolvers<void>();
    const queued = f.runtime.prompt(
      f.id,
      "queued",
      { source: "chat", chatMessageId: "preparing" },
      {
        delivery: "auto",
        onDeferred() {
          deferred.resolve();
        },
        async beforeSubmit() {
          preparing.resolve();
          return submit.promise;
        },
      }
    );
    await preparing.promise;
    await f.holds.begin("update-runner", attempt);
    submit.resolve(true);
    await deferred.promise;
    await f.holds.release("update-runner", attempt, "committed");
    f.host.controls.onPrompt = undefined;
    f.host.controls.autoSettle = true;
    await f.runtime.answerPermission(f.id, permission.id, "allow");
    await active.settled;
    await queued.settled;
    expect(f.host.commands.filter((m) => m.type === "steer")).toEqual([]);
    expect(f.host.commands.filter((m) => m.type === "prompt")).toHaveLength(2);
  });
});

describe("host metadata and launch boundary", () => {
  it("reads structured inventory without journalling a turn", async () => {
    const f = fixture();
    expect((await f.runtime.getMcpInventory(f.id)).status).toBe("offline");
    await f.runtime.launch(launchFor(f.id));
    expect(await f.runtime.getMcpInventory(f.id)).toEqual({
      agentId: f.id,
      status: "ok",
      inventory: { version: 1, servers: [] },
    });
    expect(f.seen.some(({ event }) => event.type === "turn")).toBe(false);
    expect((await f.runtime.getMcpInventory("other")).status).toBe("offline");
    await f.runtime.stop(f.id, true);
    expect((await f.runtime.getMcpInventory(f.id)).status).toBe("offline");
  });
  it("sets a live config option and learns it again on reattach", async () => {
    const f = fixture();
    f.host.snapshot.settings = [
      {
        id: "model",
        name: "Model",
        role: "model",
        kind: "select",
        current: "default-model",
        choices: [
          { value: "default-model", name: "Default" },
          { value: "other-model", name: "Other" },
        ],
      },
    ];
    await f.runtime.launch(launchFor(f.id));
    expect(f.runtime.getConfigOptions(f.id)?.[0]?.current).toBe(
      "default-model"
    );
    const changed = f.event(
      (e) => e.type === "settings" && e.settings[0]?.current === "other-model"
    );
    expect(
      (await f.runtime.setConfigOption(f.id, "model", "other-model"))[0]
        ?.current
    ).toBe("other-model");
    await changed;
    const next = fixture(f.id, f.host);
    await next.runtime.attach(f.id);
    expect(next.runtime.getConfigOptions(f.id)?.[0]?.current).toBe(
      "other-model"
    );
  });
  it("uses the resumed engine's advertised model and effort when saved choices disappeared", async () => {
    const f = fixture();
    f.host.snapshot.settings = [
      {
        id: "model",
        name: "Model",
        role: "model",
        kind: "select",
        current: "fixture-default",
        choices: [{ value: "fixture-default", name: "Default" }],
      },
      {
        id: "thought_level",
        name: "Effort",
        role: "effort",
        kind: "select",
        current: "high",
        choices: [{ value: "high", name: "High" }],
      },
    ];
    const first = await f.runtime.launch({
      ...launchFor(f.id),
      engine: "antigravity",
    });
    await f.runtime.stop(f.id, true);
    expect(
      await f.runtime.launch({
        ...launchFor(f.id),
        engine: "antigravity",
        resumeSessionId: first.sessionId,
        model: "retired",
        effort: "max",
      })
    ).toMatchObject({ sessionId: first.sessionId, resumed: true });
    expect(f.runtime.getConfigOptions(f.id)).toMatchObject([
      { id: "model", current: "fixture-default" },
      { id: "thought_level", current: "high" },
    ]);
    await f.echo("after settings changed");
  });
  it("forwards the full Codex launch guidance without creating a turn", async () => {
    const { buildSystemPrompt } =
      await import("../src/agents/acp/system-prompt.js");
    const f = fixture();
    const guidance = buildSystemPrompt({
      agent: {
        id: f.id,
        type: "codex",
        persona: "reviewer",
        agentArgs: [
          "--append-system-prompt",
          "Review only the parent's diff and report findings.",
        ],
      },
      personalityPrompt: null,
      suggestSessionRename: false,
    });
    await f.runtime.launch({
      ...launchFor(f.id),
      engine: "codex",
      systemPrompt: guidance,
    });
    expect(
      f.host.calls.find((c) => c.op === "session.launch")?.input
    ).toMatchObject({ systemText: guidance });
    expect(guidance).toContain("Your replies stream live in chat turns");
    expect(guidance).toContain(
      "In background, ordinary replies are hidden by default"
    );
    expect(guidance).toContain("DISPATCH_FILES_DIR");
    expect(f.seen.some(({ event }) => event.type === "turn")).toBe(false);
    await f.echo("Begin the review.");
    expect(f.host.prompts).toHaveLength(1);
  });
  it("keeps the configured adapter separate from the checkout's environment override", async () => {
    const f = fixture();
    await f.runtime.launch({
      ...launchFor(f.id),
      engine: "opencode",
      bins: { claudeBin: "", codexBin: null, opencodeBin: "opencode" },
      env: { DISPATCH_ACP_ADAPTER_COMMAND: '["checkout-override"]' },
    });
    expect(
      f.host.calls.find((c) => c.op === "session.launch")?.input
    ).toMatchObject({
      engine: "opencode",
      programs: { adapter: { path: "unused" } },
    });
  });
});

describe("startup adapter capture", () => {
  it.each(["server startup", "direct config import"])(
    "ignores a later dotenv adapter during %s",
    async (mode) => {
      vi.resetModules();
      vi.stubEnv("DISPATCH_ACP_ADAPTER_COMMAND", undefined);
      const startup = await import("../src/startup/acp-adapter.js");
      if (mode === "server startup") startup.captureStartupAcpAdapter();
      // dotenv mutates process.env after capture; config reads only the startup snapshot.
      vi.stubEnv("DISPATCH_ACP_ADAPTER_COMMAND", '["dotenv-override"]');
      vi.stubEnv("DATABASE_URL", "postgres://unused");
      vi.stubEnv("DISPATCH_PORT", "0");
      vi.stubEnv("DISPATCH_LOCAL_TLS", "0");
      vi.stubEnv("TLS_CERT", undefined);
      vi.stubEnv("TLS_KEY", undefined);
      const { loadConfig } = await import("../src/config.js");
      expect(loadConfig().acpAdapter).toBeUndefined();
    }
  );
  it("uses the adapter exported before server startup", async () => {
    vi.resetModules();
    vi.stubEnv("DISPATCH_ACP_ADAPTER_COMMAND", '["exported-adapter","--flag"]');
    const startup = await import("../src/startup/acp-adapter.js");
    startup.captureStartupAcpAdapter();
    vi.stubEnv("DISPATCH_ACP_ADAPTER_COMMAND", '["dotenv-override"]');
    expect(startup.startupAcpAdapter).toEqual({
      bin: "exported-adapter",
      args: ["--flag"],
    });
  });
});

describe("runner stop delegation", () => {
  it.each([false, true])(
    "delegates owned cleanup to the runner (force=%s)",
    async (force) => {
      const f = fixture();
      await f.runtime.launch(launchFor(f.id));
      await f.runtime.stop(f.id, force);
      expect(f.host.calls.filter((c) => c.op === "session.stop")).toMatchObject(
        [{ input: { session: f.id, force } }]
      );
      expect(await f.runtime.listHosted()).not.toContain(f.id);
    }
  );
});

// Exercise the real directory selection and runtime request builder together:
// scripted carriers intentionally do not run the wire validator themselves.
it.each(["new", "resumed", "job", "reviewer", "child"])(
  "built-in %s launch from product composition satisfies the current wire contract",
  async (kind) => {
    const f = fixture(`agt_contract_${kind}`);
    const jobRunId =
      kind === "job" ? "11111111-1111-4111-8111-111111111111" : undefined;
    const selected = runnerDirectory({}).mcpUrl(
      controllerPlacement(),
      f.id,
      jobRunId
    );
    await f.runtime.launch({
      ...launchFor(f.id),
      launchId: `contract-${kind}`,
      resumeSessionId: kind === "resumed" ? "saved-session" : null,
      mcp: { name: "dispatch", ...selected, token: "fixture-token" },
    });
    const request = f.host.calls.find((c) => c.op === "session.launch")!
      .input as Req<"session.launch">;
    expect(operations["session.launch"].request.check(request)).toBe(true);
    expect(request.mcp).toEqual([
      {
        name: "dispatch",
        local: {
          path: jobRunId ? `/mcp/jobs/${jobRunId}/${f.id}` : `/mcp/${f.id}`,
        },
        token: "fixture-token",
      },
    ]);
    expect(request.resume).toBe(kind === "resumed" ? "saved-session" : null);
    const legacyRequest = {
      ...request,
      mcp: [
        { name: "dispatch", url: "http://127.0.0.1:1/mcp/agt_1", token: "tok" },
      ],
    };
    expect(operations["session.launch"].request.check(legacyRequest)).toBe(
      false
    );
  }
);
