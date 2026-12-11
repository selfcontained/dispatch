import { afterEach, expect, it, vi } from "vitest";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import { fakeSessionHost } from "./helpers/fake-session-host.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
async function fixture() {
  const id = "agt_replay_input";
  const host = fakeSessionHost(id);
  let disconnect = () => {};
  host.controls.inbound = (message, drop) => {
    disconnect = drop;
    if (message.type === "replay_complete") return false;
  };
  const runtime = createAcpRuntime({
    config: { agentStateRoot: "/unused/in-process-fixture" },
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    localRunner: () => host.session,
    hostSeq: async () => ({ seq: 0, journalId: "journal" }),
    syncJournal: async () => {},
  });
  cleanups.push(async () => {
    await runtime.stop(id, true);
    host.close();
  });
  expect(await runtime.attach(id)).toBe(true);
  const text = "Keep this user's unsent prompt";
  const queued = runtime.prompt(id, text);
  // Keep the persisted caller-owned post even when acceptance rejects.
  const storedPost = { text, delivered: undefined as boolean | undefined };
  const accepted = queued.accepted.then(
    () => {
      storedPost.delivered = true;
    },
    (error: Error) => {
      storedPost.delivered = false;
      return error;
    }
  );
  return {
    id,
    host,
    runtime,
    queued,
    accepted,
    storedPost,
    disconnect: () => {
      disconnect();
      host.controls.offline = false;
    },
  };
}

it("fails the unsent queue visibly on terminal invalid replay and retains the post text", async () => {
  const f = await fixture();
  expect(f.host.prompts).toEqual([]);
  f.host.controls.inbound = (message) =>
    message.type === "event"
      ? ({ ...message, v: undefined } as never)
      : undefined;
  f.host.event({ type: "commands", commands: [] });
  expect(await f.accepted).toMatchObject({
    message: "Agent connection failed. Restart the agent and retry.",
  });
  await f.queued.settled;
  expect(f.storedPost).toEqual({
    text: "Keep this user's unsent prompt",
    delivered: false,
  });
  expect(f.host.received).toEqual([]);
});

it("fails an unsent queue after three no-progress replays, not an elapsed-time race", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = await fixture();
  for (let count = 1; count <= 3; count++) {
    f.disconnect();
    await flush();
    if (count < 3) expect(f.storedPost.delivered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    await flush();
  }
  expect(await f.accepted).toBeInstanceOf(Error);
  expect(f.storedPost.delivered).toBe(false);
  expect(f.host.received).toEqual([]);
});

it("delivers the queued text once when replay recovers before the budget", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = await fixture();
  f.disconnect();
  await flush();
  f.host.controls.inbound = undefined;
  await vi.advanceTimersByTimeAsync(500);
  await flush();
  await f.accepted;
  expect(f.storedPost.delivered).toBe(true);
  expect(f.host.received.map((prompt) => prompt.text)).toEqual([
    f.storedPost.text,
  ]);
});
