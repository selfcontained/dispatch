import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeEngineUpdates } from "./helpers/fake-engine-updates.js";
const fixtures: ReturnType<typeof fakeEngineUpdates>[] = [];
const fixture = () => {
  const f = fakeEngineUpdates();
  fixtures.push(f);
  return f;
};
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
  vi.useRealTimers();
});
describe("runner-owned update lifecycle", () => {
  it("durably claims and records identity before releasing the command, deduplicates, and excludes other engines", async () => {
    const f = fixture(),
      host = f.create(),
      request = { engine: "claude", requestId: "one" };
    const started = await host.start(request, "update");
    await f.spawned;
    expect(f.records[0]?.child?.identity).toBe("birth-101");
    expect(await host.start(request, "update")).toEqual(started);
    await expect(
      host.start({ ...request, engine: "codex" }, "update")
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      host.start({ engine: "codex", requestId: "two" }, "update")
    ).rejects.toMatchObject({ code: "busy" });
    expect(f.commands).toHaveLength(1);
    f.output.set(started.operationId, "x".repeat(70_000));
    f.finish();
    await f.done;
    expect(await host.operation(started)).toMatchObject({
      status: "succeeded",
      retryBlocked: false,
      phase: "complete",
      message: "Update completed. Verified installed version 2.0.0.",
    });
    expect((await host.operation(started)).output).toHaveLength(64_000);
    expect(f.output.has(started.operationId)).toBe(false);
  });
  it.each(["within deadline", "after deadline", "gone during outage"])(
    "reconciles restart: %s",
    async (mode) => {
      const f = fixture(),
        first = f.create();
      const started = await first.start(
        { engine: "claude", requestId: "restart" },
        "update"
      );
      await f.spawned;
      first.close();
      if (mode === "after deadline") f.advance(120_001);
      if (mode === "gone during outage") {
        f.children.clear();
        f.setVersion("2.0.0");
      }
      const replacement = f.create();
      await replacement.initialize();
      if (mode === "within deadline") {
        expect(await replacement.operation(started)).toMatchObject({
          status: "running",
        });
        f.children.clear();
        f.setVersion("2.0.0");
      }
      expect(await replacement.operation(started)).toMatchObject({
        status: mode === "after deadline" ? "failed" : "succeeded",
        retryBlocked: false,
      });
      expect(f.commands).toHaveLength(1);
      expect(
        await replacement.start(
          { engine: "claude", requestId: "restart" },
          "update"
        )
      ).toEqual(started);
    }
  );
  it.each(["unchanged", "command failed"])(
    "never reports false success: %s",
    async (mode) => {
      const f = fixture(),
        host = f.create();
      const started = await host.start(
        { engine: "codex", requestId: mode },
        "update"
      );
      await f.spawned;
      f.finish(
        mode === "command failed" ? 1 : 0,
        mode === "unchanged" ? "1.0.0" : "2.0.0"
      );
      await f.done;
      expect(await host.operation(started)).toMatchObject({
        status: "failed",
        retryBlocked: false,
      });
    }
  );
  it("blocks unsafe retry when the PID belongs to another process", async () => {
    const f = fixture(),
      first = f.create();
    const started = await first.start(
      { engine: "claude", requestId: "identity" },
      "update"
    );
    await f.spawned;
    first.close();
    f.children.set(101, "different-birth");
    const replacement = f.create();
    await replacement.initialize();
    expect(await replacement.operation(started)).toMatchObject({
      status: "interrupted",
      retryBlocked: true,
    });
    expect(f.children.get(101)).toBe("different-birth");
  });
  it("does not spawn when durable intent fails", async () => {
    const f = fixture();
    vi.spyOn(f.journal, "save").mockRejectedValueOnce(new Error("disk full"));
    await expect(
      f.create().start({ engine: "claude", requestId: "disk" }, "update")
    ).rejects.toThrow("disk full");
    expect(f.commands).toHaveLength(0);
  });
});
it("restores an expired request as a tombstone instead of replaying", async () => {
  const f = fixture(),
    host = f.create();
  const request = { engine: "claude", requestId: "expired" };
  const start = await host.start(request, "update");
  await f.spawned;
  f.finish();
  await f.done;
  f.advance(600_001);
  await expect(host.operation(start)).rejects.toMatchObject({
    code: "unknown_outcome",
  });
  await expect(f.create().start(request, "update")).rejects.toMatchObject({
    code: "unknown_outcome",
  });
  expect(f.commands).toHaveLength(1);
});
it("refresh failure prevents the update command", async () => {
  const f = fixture();
  f.setInstallation({
    realPath: "/fixture",
    probePath: "/fixture",
    source: "npm",
    canUpdate: true,
    reason: "",
    command: "fixture",
    latestKey: "fixture",
    target: "fixture",
    run: {
      executable: "update",
      args: [],
      refresh: { executable: "refresh", args: [] },
    },
  });
  const host = f.create(),
    start = await host.start(
      { engine: "claude", requestId: "refresh" },
      "update"
    );
  await f.spawned;
  expect(f.commands[0]?.command.executable).toBe("refresh");
  f.finish(1, "1.0.0");
  await f.done;
  expect(await host.operation(start)).toMatchObject({ status: "failed" });
  expect(f.commands).toHaveLength(1);
});
it("times out a live updater at the persisted deadline", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    host = f.create(),
    start = await host.start(
      { engine: "claude", requestId: "timeout" },
      "update"
    );
  await f.spawned;
  f.advance(120_000);
  await vi.advanceTimersByTimeAsync(120_000);
  await f.done;
  expect(await host.operation(start)).toMatchObject({
    status: "failed",
    message: "Update timed out. Review the output before retrying.",
  });
});
it.each([false, true])(
  "restarts with no released child (prior step launched=%s) and allows retry",
  async (launched) => {
    const f = fixture(),
      now = new Date(f.runtime.now()).toISOString();
    await f.journal.save([
      {
        requestId: "gap",
        before: "1.0.0",
        probePath: "fixture",
        launched,
        snapshot: {
          operationId: "gap-op",
          engineId: "claude",
          action: "update",
          status: "running",
          phase: launched ? "updating" : "starting",
          message: "",
          output: "",
          startedAt: now,
          updatedAt: now,
          finishedAt: null,
          retryBlocked: true,
        },
      },
    ]);
    const host = f.create();
    await host.initialize();
    expect(await host.operation({ operationId: "gap-op" })).toMatchObject({
      status: "failed",
      retryBlocked: false,
    });
    f.resetSignals();
    await host.start({ engine: "codex", requestId: "retry-gap" }, "update");
    await f.spawned;
    expect(f.commands).toHaveLength(1);
  }
);
it("contains a failed intent write and accepts a later attempt", async () => {
  const f = fixture(),
    host = f.create();
  vi.spyOn(f.journal, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(
    host.start({ engine: "claude", requestId: "failed-write" }, "update")
  ).rejects.toThrow("disk full");
  await host.start({ engine: "codex", requestId: "good-write" }, "update");
  await f.spawned;
  expect(f.commands).toHaveLength(1);
});
it("reports a refresh interruption accurately and allows a fresh request", async () => {
  const f = fixture();
  f.setInstallation({
    realPath: "fixture",
    probePath: "fixture",
    source: "npm",
    canUpdate: true,
    reason: "",
    command: "fixture",
    latestKey: "fixture",
    target: "fixture",
    run: {
      executable: "update",
      args: [],
      refresh: { executable: "refresh", args: [] },
    },
  });
  const first = f.create(),
    start = await first.start(
      { engine: "claude", requestId: "refresh-restart" },
      "update"
    );
  await f.spawned;
  first.close();
  f.children.clear();
  const replacement = f.create();
  await replacement.initialize();
  expect(await replacement.operation(start)).toMatchObject({
    status: "failed",
    retryBlocked: false,
    message: "Update was interrupted during refresh. Try again.",
  });
  expect(f.commands).toHaveLength(1);
});
