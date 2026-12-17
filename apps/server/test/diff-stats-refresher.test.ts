import "./setup-runner-identity.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DiffStatsRefresher,
  type DiffStatsAgent,
  type DiffStatsChangedEvent,
} from "../src/agents/diff-stats-refresher.js";
import { type DiffStats } from "@dispatch/runner-protocol/diff-types";
import type { RunCommandResult } from "../src/shared/lib/run-command.js";
import { SubsystemTracker } from "../src/observability/subsystem-tracker.js";

type AgentMap = Map<string, DiffStatsAgent>;

function gitResult(
  exitCode: number,
  stdout = "",
  stderr = ""
): RunCommandResult {
  return { exitCode, stdout, stderr };
}

function setupAgents(entries: Array<[string, DiffStatsAgent]>): AgentMap {
  return new Map(entries);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-05-02T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DiffStatsRefresher", () => {
  it("publishes a change event when stats first arrive", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 5,
        deleted: 1,
        files: 2,
        excludingTests: { added: 5, deleted: 1, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
      freshnessMs: 3_000,
    });

    await refresher.signal("a1");

    expect(compute).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      expect.objectContaining({
        type: "agent.diff_state_changed",
        agentId: "a1",
        diffStats: expect.objectContaining({ added: 5, deleted: 1, files: 2 }),
      }),
    ]);
    expect(refresher.getStats("a1")).toMatchObject({
      added: 5,
      deleted: 1,
      files: 2,
    });
  });

  it("treats a second signal within the freshness window as a no-op", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 5,
        deleted: 1,
        files: 2,
        excludingTests: { added: 5, deleted: 1, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
      freshnessMs: 3_000,
    });

    await refresher.signal("a1");
    vi.setSystemTime(new Date("2026-05-02T00:00:01Z")); // 1s later
    await refresher.signal("a1");

    expect(compute).toHaveBeenCalledTimes(1);
  });

  it("recomputes after the freshness window has passed", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 5,
        deleted: 1,
        files: 2,
        excludingTests: { added: 5, deleted: 1, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
      freshnessMs: 3_000,
    });

    await refresher.signal("a1");
    vi.setSystemTime(new Date("2026-05-02T00:00:04Z")); // 4s later
    await refresher.signal("a1");

    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("does not republish when stats are unchanged", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 5,
        deleted: 1,
        files: 2,
        excludingTests: { added: 5, deleted: 1, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
      freshnessMs: 1_000,
    });

    await refresher.signal("a1");
    vi.setSystemTime(new Date("2026-05-02T00:00:02Z"));
    await refresher.signal("a1");

    expect(events).toHaveLength(1);
  });

  it("publishes again when stats actually change", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    let call = 0;
    const compute = vi.fn(async (): Promise<DiffStats> => {
      call += 1;
      return {
        added: call === 1 ? 5 : 12,
        deleted: 1,
        files: 2,
        excludingTests: { added: call === 1 ? 5 : 12, deleted: 1, files: 2 },
        computedAt: Date.now(),
      };
    });
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
      freshnessMs: 1_000,
    });

    await refresher.signal("a1");
    vi.setSystemTime(new Date("2026-05-02T00:00:02Z"));
    await refresher.signal("a1");

    // Changed totals are a checkout change too, so open views reread.
    expect(events).toEqual([
      expect.objectContaining({ type: "agent.diff_state_changed" }),
      expect.objectContaining({
        type: "agent.diff_state_changed",
        diffStats: expect.objectContaining({ added: 12 }),
      }),
      { type: "agent.checkout_changed", agentId: "a1" },
    ]);
  });

  it("dedupes simultaneous signals via the in-flight promise", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    let resolveCompute: ((value: DiffStats) => void) | null = null;
    const compute = vi.fn(
      () =>
        new Promise<DiffStats>((resolve) => {
          resolveCompute = resolve;
        })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
      freshnessMs: 3_000,
    });

    const a = refresher.signal("a1");
    const b = refresher.signal("a1");
    const c = refresher.signal("a1");

    // Let getAgent resolve so refresh() reaches the compute call.
    await Promise.resolve();
    await Promise.resolve();

    expect(compute).toHaveBeenCalledTimes(1);
    resolveCompute?.({
      added: 1,
      deleted: 0,
      files: 1,
      excludingTests: { added: 1, deleted: 0, files: 1 },
      computedAt: Date.now(),
    });
    await Promise.all([a, b, c]);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it("publishes null and clears state when worktreePath is missing", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 5,
        deleted: 1,
        files: 2,
        excludingTests: { added: 5, deleted: 1, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
      freshnessMs: 1_000,
    });

    await refresher.signal("a1");
    expect(events).toHaveLength(1);

    agents.set("a1", { worktreePath: null, cwd: null, baseBranch: null });
    vi.setSystemTime(new Date("2026-05-02T00:00:02Z"));
    await refresher.signal("a1");

    expect(events).toEqual([
      expect.objectContaining({ type: "agent.diff_state_changed" }),
      { type: "agent.diff_state_changed", agentId: "a1", diffStats: null },
      { type: "agent.checkout_changed", agentId: "a1" },
    ]);
    expect(refresher.getStats("a1")).toBeNull();
  });

  it("clear() drops the cached value and re-allows immediate signals", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 5,
        deleted: 1,
        files: 2,
        excludingTests: { added: 5, deleted: 1, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
      freshnessMs: 3_000,
    });

    await refresher.signal("a1");
    expect(refresher.getStats("a1")).not.toBeNull();
    refresher.clear("a1");
    expect(refresher.getStats("a1")).toBeNull();
    // freshness gate is keyed off lastSignaledAt, which clear() resets,
    // so the next signal recomputes immediately.
    await refresher.signal("a1");
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("falls back to agent.cwd when worktreePath is null", async () => {
    // Agents created with useWorktree=false have no dispatch-managed
    // worktreePath, but their cwd may still be inside a git repo —
    // compute against that path so any git working tree gets stats.
    const agents = setupAgents([
      ["a1", { worktreePath: null, cwd: "/some/repo", baseBranch: "main" }],
    ]);
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 7,
        deleted: 0,
        files: 1,
        excludingTests: { added: 7, deleted: 0, files: 1 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
    });

    await refresher.signal("a1");
    expect(compute).toHaveBeenCalledWith("/some/repo", "main");
  });

  it("prefers gitContext.worktreePath over cwd for legacy worktree rows", async () => {
    const agents = setupAgents([
      [
        "a1",
        {
          worktreePath: null,
          cwd: "/shared/repo",
          baseBranch: null,
          gitContext: {
            worktreePath: "/actual/worktree",
            isWorktree: true,
          },
        },
      ],
    ]);
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 7,
        deleted: 3,
        files: 2,
        excludingTests: { added: 7, deleted: 3, files: 2 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
    });

    await refresher.signal("a1");
    expect(compute).toHaveBeenCalledWith("/actual/worktree", null);
  });

  it("publishes null when both worktreePath and cwd are missing", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: null, cwd: null, baseBranch: null }],
    ]);
    const compute = vi.fn();
    const events: DiffStatsChangedEvent[] = [];
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
    });

    await refresher.signal("a1");
    expect(compute).not.toHaveBeenCalled();
    // Cache primes to null on the first signal but no event fires for the
    // null→null transition; verify state directly.
    expect(refresher.getStats("a1")).toBeNull();
  });

  it("leaves an unresolved worktree base for the runner to determine", async () => {
    const agents = setupAgents([
      [
        "with-base",
        { worktreePath: "/tmp/wt", cwd: null, baseBranch: "trunk" },
      ],
      ["no-base", { worktreePath: "/tmp/wt", cwd: null, baseBranch: null }],
      [
        "repo-no-base",
        { worktreePath: null, cwd: "/tmp/repo", baseBranch: null },
      ],
    ]);
    const compute = vi.fn(
      async (): Promise<DiffStats> => ({
        added: 0,
        deleted: 0,
        files: 0,
        excludingTests: { added: 0, deleted: 0, files: 0 },
        computedAt: Date.now(),
      })
    );
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
    });

    await refresher.signal("with-base");
    expect(compute).toHaveBeenCalledWith("/tmp/wt", "trunk");

    await refresher.signal("no-base");
    expect(compute).toHaveBeenCalledWith("/tmp/wt", null);

    await refresher.signal("repo-no-base");
    expect(compute).toHaveBeenCalledWith("/tmp/repo", null);
  });

  it("swallows compute errors and leaves the cache unchanged", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    const initial: DiffStats = {
      added: 5,
      deleted: 1,
      files: 2,
      excludingTests: { added: 5, deleted: 1, files: 2 },
      computedAt: Date.now(),
    };
    let call = 0;
    const compute = vi.fn(async () => {
      call += 1;
      if (call === 1) return initial;
      throw new Error("git exploded");
    });
    const warn = vi.fn();
    const tracker = new SubsystemTracker({
      id: "git",
      label: "Git",
      description: "Refreshes diffs",
    });
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
      freshnessMs: 1_000,
      logger: { warn },
      tracker,
    });

    await refresher.signal("a1");
    expect(refresher.getStats("a1")).toMatchObject({ added: 5 });

    vi.setSystemTime(new Date("2026-05-02T00:00:02Z"));
    await refresher.signal("a1");

    expect(refresher.getStats("a1")).toMatchObject({ added: 5 });
    expect(events).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    expect(tracker.snapshot()).toMatchObject({
      state: "degraded",
      failures: 1,
      lastError: "Operation failed",
    });
  });

  it("marks merge-base exit 128 as a default-adapter failure", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    const tracker = new SubsystemTracker({
      id: "git",
      label: "Git",
      description: "Refreshes diffs",
    });
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeAgentStats: async () => ({
        kind: "failure" as const,
        stats: null,
        error: new Error("Git merge-base failed"),
      }),
      tracker,
    });

    await refresher.signal("a1");

    expect(events).toHaveLength(0);
    expect(tracker.snapshot()).toMatchObject({
      state: "degraded",
      failures: 1,
      lastError: "Operation failed",
    });
  });

  it("publishes usable default-adapter stats after check-ignore fails", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/wt", cwd: null, baseBranch: "main" }],
    ]);
    const events: DiffStatsChangedEvent[] = [];
    const warn = vi.fn();
    const tracker = new SubsystemTracker({
      id: "git",
      label: "Git",
      description: "Refreshes diffs",
    });
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeAgentStats: async () => ({
        kind: "partial" as const,
        stats: {
          added: 3,
          deleted: 1,
          files: 1,
          excludingTests: { added: 3, deleted: 1, files: 1 },
          computedAt: Date.now(),
        },
        error: new Error("check-ignore unavailable"),
      }),
      logger: { warn },
      tracker,
    });

    await refresher.signal("a1");

    expect(refresher.getStats("a1")).toMatchObject({
      added: 3,
      deleted: 1,
      files: 1,
    });
    expect(events).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    expect(tracker.snapshot()).toMatchObject({
      state: "degraded",
      failures: 1,
      lastError: "Operation failed",
    });
  });

  it("diffs a moved workspace against its recorded base", async () => {
    const agents = setupAgents([
      [
        "a1",
        {
          worktreePath: "/tmp/wt",
          cwd: "/tmp/wt",
          baseBranch: "main",
          workspacePath: "/repos/other",
          workspaceBaseBranch: "develop",
        },
      ],
    ]);
    const compute = vi.fn(async () => null);
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: () => {},
      computeDiffStats: compute,
    });

    await refresher.signal("a1");

    expect(compute).toHaveBeenCalledWith("/repos/other", "develop");
  });

  it("discards a refresh the workspace moved out from under", async () => {
    const agents = setupAgents([
      ["a1", { worktreePath: "/tmp/a", cwd: null, baseBranch: "main" }],
    ]);
    const stats = (added: number): DiffStats => ({
      added,
      deleted: 0,
      files: 1,
      excludingTests: { added, deleted: 0, files: 1 },
      computedAt: Date.now(),
    });
    const pending = new Map<string, (value: DiffStats) => void>();
    const compute = vi.fn(
      (path: string) =>
        new Promise<DiffStats>((resolve) => pending.set(path, resolve))
    );
    const events: DiffStatsChangedEvent[] = [];
    const refresher = new DiffStatsRefresher({
      getAgent: async (id) => agents.get(id) ?? null,
      publishEvent: (event) => events.push(event),
      computeDiffStats: compute,
    });

    const first = refresher.signal("a1");
    await vi.waitFor(() => expect(pending.has("/tmp/a")).toBe(true));
    // The workspace moves while the old directory is still being diffed.
    agents.set("a1", {
      worktreePath: "/tmp/a",
      cwd: null,
      baseBranch: "main",
      workspacePath: "/tmp/b",
      workspaceBaseBranch: "main",
    });
    refresher.clear("a1");
    const second = refresher.signal("a1");
    await vi.waitFor(() => expect(pending.has("/tmp/b")).toBe(true));

    // The new directory finishes first; the old one lands late.
    pending.get("/tmp/b")!(stats(2));
    await second;
    pending.get("/tmp/a")!(stats(99));
    await first;

    expect(refresher.getStats("a1")?.added).toBe(2);
    // The views were of the directory the agent left, so they are told too.
    expect(events).toEqual([
      expect.objectContaining({
        type: "agent.diff_state_changed",
        diffStats: expect.objectContaining({ added: 2 }),
      }),
      { type: "agent.checkout_changed", agentId: "a1" },
    ]);
    expect(refresher.getMetrics().inFlight).toBe(0);
  });

  describe("checkout changes", () => {
    const totals = { added: 1, deleted: 0, files: 1 };
    const stats = (): DiffStats => ({
      ...totals,
      excludingTests: totals,
      computedAt: Date.now(),
    });
    /** A refresher whose reads return whatever `next` currently holds. */
    function reading(next: { stats?: DiffStats; revision?: string }) {
      const events: DiffStatsChangedEvent[] = [];
      const compute = vi.fn(async () => ({
        kind: "success" as const,
        stats: next.stats ?? stats(),
        revision: next.revision,
      }));
      const refresher = new DiffStatsRefresher({
        getAgent: async () => ({
          worktreePath: "/tmp/wt",
          cwd: null,
          baseBranch: "main",
        }),
        comparisonBase: async () => "main",
        publishEvent: (event) => events.push(event),
        computeAgentStats: compute,
        freshnessMs: 3_000,
      });
      const changes = () =>
        events.filter((event) => event.type === "agent.checkout_changed");
      const read = async () => {
        await vi.advanceTimersByTimeAsync(3_000);
        await refresher.signal("a1");
      };
      return { refresher, compute, events, changes, read };
    }

    it("stays quiet on the first read and while the revision holds", async () => {
      const { changes, read } = reading({ revision: "r1" });
      await read();
      await read();
      expect(changes()).toEqual([]);
    });

    it("publishes when the revision moves under unchanged totals", async () => {
      const next = { revision: "r1" };
      const { events, changes, read } = reading(next);
      await read();
      next.revision = "r2";
      await read();
      expect(changes()).toEqual([
        { type: "agent.checkout_changed", agentId: "a1" },
      ]);
      // The totals did not move, so the badge is not republished.
      expect(
        events.filter((event) => event.type === "agent.diff_state_changed")
      ).toHaveLength(1);
    });

    it("compares totals for a runner that reports no revision", async () => {
      const next: { stats?: DiffStats } = {};
      const { changes, read } = reading(next);
      await read();
      await read();
      expect(changes()).toEqual([]);
      next.stats = { ...stats(), added: 2 };
      await read();
      expect(changes()).toHaveLength(1);
    });

    it("follows writes inside the window with exactly one refresh", async () => {
      const { refresher, compute } = reading({ revision: "r1" });
      await refresher.signal("a1", { trailing: true });
      for (let i = 0; i < 5; i++)
        await refresher.signal("a1", { trailing: true });
      expect(compute).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(compute).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(compute).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(compute).toHaveBeenCalledTimes(2);
    });

    it("rereads after a refresh that was running when the write landed", async () => {
      const { refresher, compute } = reading({ revision: "r1" });
      let finish = () => {};
      compute.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () =>
              resolve({ kind: "success", stats: stats(), revision: "r1" });
          })
      );
      const running = refresher.signal("a1", { trailing: true });
      await vi.waitFor(() => expect(compute).toHaveBeenCalledTimes(1));
      void refresher.signal("a1", { trailing: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(compute).toHaveBeenCalledTimes(1);
      finish();
      await running;
      await vi.advanceTimersByTimeAsync(0);
      expect(compute).toHaveBeenCalledTimes(2);
    });

    it("schedules nothing for a read that reports no write", async () => {
      const { refresher, compute } = reading({ revision: "r1" });
      await refresher.signal("a1");
      await refresher.signal("a1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(compute).toHaveBeenCalledTimes(1);
    });

    it("drops a pending refresh when the agent is cleared", async () => {
      const { refresher, compute } = reading({ revision: "r1" });
      await refresher.signal("a1", { trailing: true });
      await refresher.signal("a1", { trailing: true });
      refresher.clear("a1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(compute).toHaveBeenCalledTimes(1);
    });
  });
});
