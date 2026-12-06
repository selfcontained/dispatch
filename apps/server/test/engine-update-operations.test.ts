import "./setup-runner-identity.js";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  engineOperationStore,
  EngineUpdateOperations,
  type EngineOperationStore,
  type Installation,
  type UpdateObserver,
} from "./helpers/engine-update-coordinator.js";
import type { RunCommandResult } from "../src/shared/lib/run-command.js";

function store(): EngineOperationStore {
  let data = {};
  let queue = Promise.resolve();
  return {
    exclusive(work) {
      const result = queue.then(async () => {
        const copy = structuredClone(data);
        const value = await work(copy);
        data = copy;
        return value;
      });
      queue = result.then(
        () => {},
        () => {}
      );
      return result;
    },
  };
}
const installation: Installation = {
  realPath: "/verified/bin/codex",
  source: "npm",
  canUpdate: true,
  reason: "Verified",
  command: "verified update",
  latestKey: "npm:codex",
  target: "/verified",
  run: { executable: "/verified/npm", args: ["update"] },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const done = { exitCode: 0, stdout: "updated", stderr: "" };
const readUntil = async (manager: EngineUpdateOperations, status: string) => {
  await vi.waitFor(async () =>
    expect((await manager.read()).codex?.status).toBe(status)
  );
  return (await manager.read()).codex!;
};

describe("durable engine update operations", () => {
  it.each(["claude", "codex", "antigravity"] as const)(
    "%s verifies the installed version and recovers from a failed download without restarting",
    async (id) => {
      const run = vi
        .fn()
        .mockResolvedValueOnce({
          exitCode: 1,
          stdout: "",
          stderr: "connection reset",
        })
        .mockResolvedValue(done);
      const verify = vi.fn(async (_bin: string, phase: "before" | "after") =>
        phase === "before" || run.mock.calls.length === 1 ? "1.0.0" : "1.2.3"
      );
      const manager = new EngineUpdateOperations(store(), {
        prepare: async () => installation,
        runner: () => run,
        verify,
      });
      await manager.start(id, {});
      await vi.waitFor(async () =>
        expect((await manager.read())[id]?.status).toBe("failed")
      );
      await manager.start(id, {});
      await vi.waitFor(async () =>
        expect((await manager.read())[id]).toMatchObject({
          status: "succeeded",
          retryBlocked: false,
          message: expect.stringContaining("Verified installed version 1.2.3"),
        })
      );
      expect(run).toHaveBeenCalledTimes(2);
    }
  );
  it.each(["claude", "codex", "antigravity"] as const)(
    "%s rejects a no-op command and a failed command even if the version advances",
    async (id) => {
      const verify = vi.fn(async (_bin?: string, _phase?: string) => "1.0.0");
      const run = vi.fn(async () => done);
      const manager = new EngineUpdateOperations(store(), {
        prepare: async () => ({
          ...installation,
          probePath: "/selected/bin/" + id,
        }),
        runner: () => run,
        verify,
      });
      await manager.start(id, {});
      await vi.waitFor(async () =>
        expect((await manager.read())[id]?.status).toBe("failed")
      );
      expect(verify).toHaveBeenCalledWith("/selected/bin/" + id, "after");
      verify.mockImplementation(async (_bin?: string, phase?: string) =>
        phase === "after" ? "2.0.0" : "1.0.0"
      );
      run.mockResolvedValue({ exitCode: 1, stdout: "", stderr: "timed out" });
      await manager.start(id, {});
      await vi.waitFor(async () =>
        expect((await manager.read())[id]?.status).toBe("failed")
      );
    }
  );
  it.each(["claude", "codex", "antigravity"] as const)(
    "%s cannot claim success without a verified installed version",
    async (id) => {
      const manager = new EngineUpdateOperations(store(), {
        prepare: async () => installation,
        runner: () => async () => done,
        verify: async () => null,
      });
      await manager.start(id, {});
      await vi.waitFor(async () =>
        expect((await manager.read())[id]).toMatchObject({
          status: "failed",
          retryBlocked: false,
          message: expect.stringContaining("could not be verified"),
        })
      );
    }
  );

  it("retries a failed terminal commit on a healthy read and restores admission", async () => {
    const storage = store();
    let failTerminal = true;
    const flaky: EngineOperationStore = {
      exclusive: (work) =>
        storage.exclusive(async (records) => {
          const result = await work(records);
          if (failTerminal && records.codex?.status === "succeeded") {
            failTerminal = false;
            throw new Error("transient commit failure");
          }
          return result;
        }),
    };
    const onError = vi.fn();
    const runner = vi.fn(async () => done);
    const manager = new EngineUpdateOperations(flaky, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      runner: () => runner,
      onError,
    });
    await manager.start("codex", {});
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const result = (await manager.read()).codex!;
    expect(result.status).toBe("succeeded");
    expect(result.output).toContain("updated");
    expect(result.retryBlocked).toBe(false);
    expect(runner).toHaveBeenCalledOnce();
    expect((await new EngineUpdateOperations(storage).read()).codex).toEqual(
      result
    );
    await expect(manager.start("claude", {})).resolves.toMatchObject({
      status: "running",
    });
    await vi.waitFor(async () =>
      expect((await manager.read()).claude?.status).toBe("succeeded")
    );
  });

  it("acknowledges before completion, streams bounded output, excludes duplicate starts and preserves result across reload", async () => {
    const storage = store();
    const completion = deferred<RunCommandResult>();
    let observer!: UpdateObserver;
    const run = vi.fn(async () => {
      await observer.spawned?.(12345);
      return completion.promise;
    });
    const manager = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      runner: (hooks) => {
        observer = hooks;
        return run;
      },
    });
    const started = await manager.start("codex", {});
    expect(started.status).toBe("running");
    expect(started.retryBlocked).toBe(true);
    expect(started).not.toHaveProperty("childPid");
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    observer.output?.("x".repeat(100_000) + "live progress");
    await vi.waitFor(async () =>
      expect((await manager.read()).codex?.output).toContain("live progress")
    );
    expect((await manager.read()).codex?.output.length).toBe(64_000);
    await expect(manager.start("codex", {})).rejects.toThrow("running");
    await expect(manager.start("claude", {})).rejects.toThrow("running");
    completion.resolve(done);
    const final = await readUntil(manager, "succeeded");
    expect(final.id).toBe(started.id);
    expect(final.finishedAt).toBeTruthy();
    expect(final.retryBlocked).toBe(false);
    expect(final.output).toContain("updated");
    const reloaded = new EngineUpdateOperations(storage);
    expect((await reloaded.read()).codex).toEqual(final);
  });

  it("atomically admits only one concurrent start", async () => {
    const storage = store();
    const completion = deferred<RunCommandResult>();
    const options = {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      runner: () => vi.fn(() => completion.promise),
      mayExist: () => true,
    };
    const first = new EngineUpdateOperations(storage, options);
    const results = await Promise.allSettled([
      first.start("codex", {}),
      first.start("opencode", {}),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled")
    ).toHaveLength(1);
    completion.resolve(done);
  });

  it.each(["exit", "timeout"])(
    "persists %s failure and permits a later retry",
    async (failure) => {
      const storage = store();
      const runner = vi.fn(async () => {
        if (failure === "timeout")
          throw new Error("Command timed out after 120 seconds.");
        return { exitCode: 1, stdout: "", stderr: "upgrade failed" };
      });
      const manager = new EngineUpdateOperations(storage, {
        verify: async () => "1.0.0",
        prepare: async () => installation,
        runner: () => runner,
      });
      await manager.start("codex", {});
      const result = await readUntil(manager, "failed");
      expect(result.output).toContain(
        failure === "timeout" ? "timed out" : "upgrade failed"
      );
      expect(result.retryBlocked).toBe(false);
      expect((await new EngineUpdateOperations(storage).read()).codex).toEqual(
        result
      );
      await expect(manager.start("codex", {})).resolves.toMatchObject({
        status: "running",
      });
      await readUntil(manager, "failed");
    }
  );

  it("runs refresh first with separate bounds and never upgrades after refresh failure", async () => {
    const runner = vi.fn(async () => ({
      exitCode: 1,
      stdout: "refresh output",
      stderr: "metadata failed",
    }));
    const manager = new EngineUpdateOperations(store(), {
      verify: async () => "1.0.0",
      prepare: async () => ({
        ...installation,
        run: {
          ...installation.run!,
          refresh: { executable: "/verified/brew", args: ["update"] },
        },
      }),
      runner: () => runner,
    });
    await manager.start("codex", {});
    expect((await readUntil(manager, "failed")).output).toContain(
      "metadata failed"
    );
    expect(runner).toHaveBeenCalledExactlyOnceWith(
      "/verified/brew",
      ["update"],
      { env: undefined, timeoutMs: 60_000 }
    );
  });

  it("reports restart interruption and blocks conservatively until old owner and group are absent", async () => {
    const storage = store();
    const completion = deferred<RunCommandResult>();
    const first = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      runner: (observer) => async () => {
        await observer.spawned?.(12345);
        return completion.promise;
      },
    });
    await first.start("codex", {});
    await vi.waitFor(async () => {
      await storage.exclusive(async (records) =>
        expect(records.codex?.childPid).toBe(12345)
      );
    });
    const exists = vi.fn(() => true);
    const restarted = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      mayExist: exists,
      runner: () => async () => done,
    });
    expect((await restarted.read()).codex).toMatchObject({
      status: "interrupted",
      retryBlocked: true,
    });
    await expect(restarted.start("codex", {})).rejects.toThrow("uncertain");
    exists.mockImplementation((pid: number) => pid === process.pid);
    expect((await restarted.read()).codex).toMatchObject({
      status: "interrupted",
      retryBlocked: false,
    });
    expect(exists).toHaveBeenCalledWith(-12345);
    // The old mocked process must not outlive the test.
    completion.resolve(done);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await restarted.start("codex", {});
    await readUntil(restarted, "succeeded");
  });

  it("safely releases an unrecorded gated launch once its owner is absent", async () => {
    const storage = store();
    const completion = deferred<RunCommandResult>();
    const first = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      runner: () => () => completion.promise,
    });
    await first.start("codex", {});
    const restarted = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      mayExist: () => true,
    });
    expect((await restarted.read()).codex).toMatchObject({
      status: "interrupted",
      retryBlocked: false,
    });
    completion.resolve(done);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("fences a superseded executor before its next command, including updates of another engine", async () => {
    const storage = store();
    const refresh = deferred<RunCommandResult>();
    const oldRun = vi.fn(async () => refresh.promise);
    const errors = vi.fn();
    const old = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => ({
        ...installation,
        run: {
          ...installation.run!,
          refresh: { executable: "/verified/brew", args: ["update"] },
        },
      }),
      runner: (observer) => async () => {
        await observer.spawned?.(12345);
        return oldRun();
      },
      onError: errors,
    });
    await old.start("codex", {});
    await vi.waitFor(() => expect(oldRun).toHaveBeenCalledOnce());
    const restarted = new EngineUpdateOperations(storage, {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => installation,
      runner: () => async () => done,
      mayExist: (pid) => pid === process.pid,
    });
    expect((await restarted.read()).codex).toMatchObject({
      status: "interrupted",
      retryBlocked: false,
    });
    await restarted.start("opencode", {});
    refresh.resolve(done);
    await vi.waitFor(() => expect(errors).toHaveBeenCalled());
    expect(oldRun).toHaveBeenCalledOnce();
    expect((await restarted.read()).codex?.status).toBe("interrupted");
  });

  it("rejects unverified installs without reserving or executing an operation", async () => {
    const runner = vi.fn();
    const manager = new EngineUpdateOperations(store(), {
      verify: async (_bin, phase) => (phase === "before" ? "1.0.0" : "1.2.3"),
      prepare: async () => ({
        ...installation,
        canUpdate: false,
        reason: "Manual update required",
      }),
      runner,
    });
    await expect(manager.start("codex", {})).rejects.toThrow(
      "Manual update required"
    );
    expect(await manager.read()).toEqual({});
    expect(runner).not.toHaveBeenCalled();
  });
});

// Parity pin: origin/main 6ab845b2 engine-updates.ts. The local row and
// transaction remain readable by main across upgrade and downgrade.
describe("main update persistence parity", () => {
  it("recovers the existing local row without renaming its key or changing recovery copy", async () => {
    const records = {
      codex: {
        id: "fixture-operation",
        engineId: "codex",
        status: "running",
        phase: "updating",
        message: "Updating the selected installation…",
        output: "download progress",
        startedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
        retryBlocked: true,
        owner: "previous-server-instance",
        ownerPid: process.pid,
        childPid: null,
        spawnGated: true,
        target: "/fixture/prefix",
      },
    };
    const query = vi.fn(async (sql: string) => ({
      rows: sql.startsWith("SELECT value")
        ? [{ value: JSON.stringify(records) }]
        : [],
    }));
    const release = vi.fn();
    const pool = {
      connect: async () => ({ query, release }),
    } as unknown as Pool;
    const manager = new EngineUpdateOperations(engineOperationStore(pool), {
      mayExist: () => {
        throw new Error(
          "No host probe is needed for this gated same-PID fixture."
        );
      },
    });
    const result = await manager.read();
    expect(result.codex).toEqual({
      id: "fixture-operation",
      engineId: "codex",
      status: "interrupted",
      phase: "updating",
      message:
        "Server continuity was lost. The update outcome is unknown; verify the installed version before retrying.",
      output: "download progress",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: expect.any(String),
      finishedAt: expect.any(String),
      retryBlocked: false,
    });
    expect(
      query.mock.calls.map(([sql]) =>
        sql.trim().split(/\s+/).slice(0, 3).join(" ")
      )
    ).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock(1852271177, 1)",
      "SELECT value FROM",
      "INSERT INTO settings",
      "COMMIT",
    ]);
    expect(query).toHaveBeenNthCalledWith(
      3,
      "SELECT value FROM settings WHERE key = $1",
      ["engine_update_operations"]
    );
    expect(query).toHaveBeenNthCalledWith(4, expect.any(String), [
      "engine_update_operations",
      expect.any(String),
    ]);
    expect(release).toHaveBeenCalledOnce();
  });
});
