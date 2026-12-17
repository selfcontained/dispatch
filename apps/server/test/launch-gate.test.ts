import { describe, expect, it, vi } from "vitest";

import {
  LAUNCH_CONCURRENCY,
  LaunchGate,
  type LaunchLane,
} from "../src/agents/launch-gate.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const lane = (agentId: string, over: Partial<LaunchLane> = {}): LaunchLane => ({
  runner: "local",
  engine: "codex",
  agentId,
  ...over,
});

/** Start a launch that runs until its `finish` is called. */
function start(gate: LaunchGate, at: LaunchLane, started: string[]) {
  const done = deferred();
  const onWait = vi.fn();
  const result = gate.run(
    at,
    async () => {
      started.push(at.agentId);
      await done.promise;
      return at.agentId;
    },
    onWait
  );
  return { result, finish: done.resolve, fail: done.reject, onWait };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("LaunchGate", () => {
  it("applies one limit of two to every engine by default", async () => {
    expect(LAUNCH_CONCURRENCY).toBe(2);
    const gate = new LaunchGate();
    const started: string[] = [];
    const launches = ["codex", "claude", "opencode"].flatMap((engine) =>
      [1, 2, 3].map((n) =>
        start(gate, lane(`${engine}-${n}`, { engine }), started)
      )
    );
    await settle();
    expect(started.sort()).toEqual([
      "claude-1",
      "claude-2",
      "codex-1",
      "codex-2",
      "opencode-1",
      "opencode-2",
    ]);
    for (const launch of launches) launch.finish();
    await Promise.all(launches.map((launch) => launch.result));
  });

  it("runs up to the limit at once and admits the rest in arrival order", async () => {
    const gate = new LaunchGate(2);
    const started: string[] = [];
    const a = start(gate, lane("a"), started);
    const b = start(gate, lane("b"), started);
    const c = start(gate, lane("c"), started);
    const d = start(gate, lane("d"), started);
    await settle();
    expect(started).toEqual(["a", "b"]);
    expect(gate.load("local", "codex")).toEqual({ active: 2, waiting: 2 });
    expect(a.onWait).not.toHaveBeenCalled();
    expect(c.onWait).toHaveBeenCalledWith(0);
    expect(d.onWait).toHaveBeenCalledWith(1);

    b.finish();
    await expect(b.result).resolves.toBe("b");
    await settle();
    expect(started).toEqual(["a", "b", "c"]);

    a.finish();
    c.finish();
    await settle();
    expect(started).toEqual(["a", "b", "c", "d"]);
    d.finish();
    await Promise.all([a.result, c.result, d.result]);
    expect(gate.load("local", "codex")).toEqual({ active: 0, waiting: 0 });
  });

  it("keeps runners and engines independent", async () => {
    const gate = new LaunchGate(1);
    const started: string[] = [];
    const a = start(gate, lane("a"), started);
    const b = start(gate, lane("b", { engine: "claude" }), started);
    const c = start(gate, lane("c", { runner: "remote" }), started);
    const d = start(gate, lane("d"), started);
    await settle();
    expect(started).toEqual(["a", "b", "c"]);
    for (const launch of [a, b, c]) launch.finish();
    await settle();
    expect(started).toEqual(["a", "b", "c", "d"]);
    d.finish();
    await d.result;
  });

  it("frees the slot when a startup fails", async () => {
    const gate = new LaunchGate(1);
    const started: string[] = [];
    const a = start(gate, lane("a"), started);
    const b = start(gate, lane("b"), started);
    await settle();
    a.fail(new Error("handshake timed out"));
    await expect(a.result).rejects.toThrow("handshake timed out");
    await settle();
    expect(started).toEqual(["a", "b"]);
    b.finish();
    await b.result;
    expect(gate.load("local", "codex")).toEqual({ active: 0, waiting: 0 });
  });

  it("drops a cancelled agent's waiting launch without touching running ones", async () => {
    const gate = new LaunchGate(1);
    const started: string[] = [];
    const a = start(gate, lane("a"), started);
    const b = start(gate, lane("b"), started);
    const c = start(gate, lane("c"), started);
    await settle();

    gate.cancel("b", () => new Error("cancelled"));
    gate.cancel("a", () => new Error("cancelled"));
    await expect(b.result).rejects.toThrow("cancelled");
    expect(gate.load("local", "codex")).toEqual({ active: 1, waiting: 1 });

    a.finish();
    await expect(a.result).resolves.toBe("a");
    await settle();
    expect(started).toEqual(["a", "c"]);
    c.finish();
    await c.result;
  });
});
