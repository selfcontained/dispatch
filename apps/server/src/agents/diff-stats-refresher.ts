import type { DiffStats } from "@dispatch/shared";
import type { DiffStatsComputation } from "./checkout-result.js";
import type { SubsystemTracker } from "../observability/subsystem-tracker.js";
import {
  agentComparisonBase,
  type ComparisonBaseAgent,
} from "./effective-base.js";
import { sessionFolderLocation } from "../runners/host.js";
import { recordedDiffDirectory } from "./workspace-target.js";

export type DiffStatsAgent = ComparisonBaseAgent;

export type DiffStatsChangedEvent =
  | {
      type: "agent.diff_state_changed";
      agentId: string;
      diffStats: DiffStats | null;
    }
  | { type: "agent.checkout_changed"; agentId: string };

type ComputeDiffStats = (
  worktreePath: string,
  baseRef: string | null
) => Promise<DiffStats | null>;

type WarnLogger = {
  warn: (...args: unknown[]) => void;
};

type ComputeAgentStats = (
  id: string,
  agent: DiffStatsAgent,
  comparisonBase: string | null
) => Promise<DiffStatsComputation>;

export type DiffStatsRefresherOptions = {
  getAgent: (id: string) => Promise<DiffStatsAgent | null>;
  publishEvent: (event: DiffStatsChangedEvent) => void;
  /** The service's effective base; defaults to the agent's local rule. */
  comparisonBase?: (
    id: string,
    agent: DiffStatsAgent
  ) => Promise<string | null>;
  freshnessMs?: number;
  logger?: WarnLogger;
  tracker?: SubsystemTracker;
} & (
  | {
      computeAgentStats: ComputeAgentStats;
      computeDiffStats?: ComputeDiffStats;
    }
  | {
      computeAgentStats?: ComputeAgentStats;
      computeDiffStats: ComputeDiffStats;
    }
);

const DEFAULT_FRESHNESS_MS = 3_000;

/**
 * In-memory cache + signal funnel for per-agent diff stats. Three callers
 * share the same throttle: ACP updates, the GET diff-stats
 * route, and tap-to-refresh. The freshness window collapses bursts and the
 * in-flight map dedupes simultaneous signals so we don't fan out git
 * subprocesses across tabs.
 *
 * It is also how the app learns a checkout changed: each read carries the
 * runner's checkout revision, and a new one publishes
 * `agent.checkout_changed`. Nothing watches the filesystem; the reads the
 * app already makes are the only cost.
 *
 * `signal` returns a promise that resolves once the (possibly shared)
 * compute settles, so callers can await if they care. ACP callers
 * just fire-and-forget.
 */
export class DiffStatsRefresher {
  private readonly cache = new Map<string, DiffStats | null>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly lastSignaledAt = new Map<string, number>();
  private readonly revisions = new Map<string, string>();
  /** Agents owed one more refresh once the current window allows it. */
  private readonly deferred = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout> }
  >();
  /** Bumped by clear(); a refresh started under an older one is discarded. */
  private readonly generation = new Map<string, number>();

  private readonly getAgent: (id: string) => Promise<DiffStatsAgent | null>;
  private readonly publishEvent: (event: DiffStatsChangedEvent) => void;
  private readonly computeDiffStats?: (
    worktreePath: string,
    baseRef: string | null
  ) => Promise<DiffStatsComputation>;
  private readonly freshnessMs: number;
  private readonly computeAgentStats: DiffStatsRefresherOptions["computeAgentStats"];
  private readonly comparisonBase: DiffStatsRefresherOptions["comparisonBase"];
  private readonly logger: WarnLogger | null;
  private readonly tracker: SubsystemTracker | null;
  private signals = 0;
  private dedupedSignals = 0;

  constructor(options: DiffStatsRefresherOptions) {
    this.computeAgentStats = options.computeAgentStats;
    this.comparisonBase = options.comparisonBase;
    this.getAgent = options.getAgent;
    this.publishEvent = options.publishEvent;
    const customComputeDiffStats = options.computeDiffStats;
    this.computeDiffStats = customComputeDiffStats
      ? async (worktreePath, baseRef) => {
          const stats = await customComputeDiffStats(worktreePath, baseRef);
          return stats
            ? { kind: "success", stats }
            : { kind: "no-data", stats: null };
        }
      : undefined;
    this.freshnessMs = options.freshnessMs ?? DEFAULT_FRESHNESS_MS;
    this.logger = options.logger ?? null;
    this.tracker = options.tracker ?? null;
  }

  /**
   * Schedule a refresh for the given agent. No-op when a recent compute is
   * still warm; shares the in-flight promise when one is running.
   *
   * `trailing` is for signals that report a write, such as agent activity:
   * one that cannot refresh now is followed by a single refresh when the
   * window allows, so the last write of a burst is never left unread.
   */
  signal(agentId: string, options: { trailing?: boolean } = {}): Promise<void> {
    this.signals += 1;
    const existing = this.inFlight.get(agentId);
    if (existing) {
      this.dedupedSignals += 1;
      if (options.trailing) this.defer(agentId);
      return existing;
    }

    const last = this.lastSignaledAt.get(agentId) ?? 0;
    const now = Date.now();
    if (now - last < this.freshnessMs) {
      if (options.trailing) this.defer(agentId);
      return Promise.resolve();
    }
    this.lastSignaledAt.set(agentId, now);

    const promise: Promise<void> = this.refresh(agentId).finally(() => {
      // A clear() mid-flight may have let a newer refresh take the slot.
      if (this.inFlight.get(agentId) === promise) this.inFlight.delete(agentId);
    });
    this.inFlight.set(agentId, promise);
    return promise;
  }

  private defer(agentId: string): void {
    if (this.deferred.has(agentId)) return;
    const entry: { timer?: ReturnType<typeof setTimeout> } = {};
    this.deferred.set(agentId, entry);
    const run = () => {
      if (this.deferred.get(agentId) !== entry) return;
      // A refresh that began before this write may not have seen it.
      const running = this.inFlight.get(agentId);
      if (running) {
        void running.then(run, run);
        return;
      }
      const wait =
        (this.lastSignaledAt.get(agentId) ?? 0) + this.freshnessMs - Date.now();
      if (wait > 0) {
        entry.timer = setTimeout(run, wait);
        entry.timer.unref?.();
        return;
      }
      this.deferred.delete(agentId);
      void this.signal(agentId);
    };
    run();
  }

  /**
   * Read the cached value without triggering a refresh. Returns `null`
   * both when nothing is cached and when the cached value itself is null
   * (no worktree). Callers that need to distinguish should check via the
   * route + signal flow.
   */
  getStats(agentId: string): DiffStats | null {
    return this.cache.get(agentId) ?? null;
  }

  getMetrics(): {
    cacheEntries: number;
    inFlight: number;
    signals: number;
    dedupedSignals: number;
  } {
    return {
      cacheEntries: this.cache.size,
      inFlight: this.inFlight.size,
      signals: this.signals,
      dedupedSignals: this.dedupedSignals,
    };
  }

  /**
   * Drop any cached state for an agent (archive/delete cleanup).
   */
  clear(agentId: string): void {
    this.generation.set(agentId, (this.generation.get(agentId) ?? 0) + 1);
    this.cache.delete(agentId);
    this.revisions.delete(agentId);
    this.lastSignaledAt.delete(agentId);
    this.inFlight.delete(agentId);
    clearTimeout(this.deferred.get(agentId)?.timer);
    this.deferred.delete(agentId);
  }

  private async refresh(agentId: string): Promise<void> {
    const trackedRun = this.tracker?.start();
    const generation = this.generation.get(agentId) ?? 0;
    let nextStats: DiffStats | null = null;
    let computation: DiffStatsComputation = { kind: "no-data", stats: null };
    try {
      const agent = await this.getAgent(agentId);
      // `getDiffStats` returns null when the path isn't inside a repo.
      const recorded =
        agent && !this.computeAgentStats ? recordedDiffDirectory(agent) : null;
      const location =
        agent && recorded ? sessionFolderLocation(agent, recorded) : null;
      const target = location && "path" in location ? location.path : null;
      if (agent && (this.computeAgentStats || target)) {
        const base = this.comparisonBase
          ? await this.comparisonBase(agentId, agent)
          : await agentComparisonBase(agent, "changes");
        computation = this.computeAgentStats
          ? await this.computeAgentStats(agentId, agent, base)
          : await this.computeDiffStats!(target!, base);
        if (computation.kind === "failure") throw computation.error;
        nextStats = computation.stats;
      }
    } catch (err) {
      trackedRun?.fail(err);
      this.logger?.warn(
        { err, agentId },
        "Diff stats refresh failed; leaving cache unchanged"
      );
      return;
    }

    if (computation.kind === "partial") {
      trackedRun?.fail(computation.error);
      this.logger?.warn(
        { err: computation.error, agentId },
        "Diff stats refreshed with a best-effort Git probe failure"
      );
    } else {
      trackedRun?.succeed({ files: nextStats?.files ?? 0 });
    }

    // Cleared mid-flight (the workspace moved): these stats describe the old
    // directory, and the refresh started after clear() owns the cache.
    if ((this.generation.get(agentId) ?? 0) !== generation) return;

    const previous = this.cache.has(agentId)
      ? this.cache.get(agentId)
      : undefined;
    const previousRevision = this.revisions.get(agentId);
    const revision =
      "revision" in computation ? computation.revision : undefined;
    this.cache.set(agentId, nextStats);
    if (revision === undefined) this.revisions.delete(agentId);
    else this.revisions.set(agentId, revision);

    const statsChanged = !statsEqual(previous, nextStats);
    if (statsChanged)
      this.publishEvent({
        type: "agent.diff_state_changed",
        agentId,
        diffStats: nextStats,
      });
    // The first read has nothing to be stale against, unless it follows a
    // clear(): then the agent's views are of the directory it left. A runner
    // that reports no revision is compared by its totals.
    const checkoutChanged =
      previous === undefined
        ? generation > 0
        : revision !== undefined && previousRevision !== undefined
          ? revision !== previousRevision
          : statsChanged;
    if (checkoutChanged)
      this.publishEvent({ type: "agent.checkout_changed", agentId });
  }
}

function statsEqual(
  a: DiffStats | null | undefined,
  b: DiffStats | null | undefined
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (a === null || b === null) return a === b;
  return (
    a.added === b.added &&
    a.deleted === b.deleted &&
    a.files === b.files &&
    a.excludingTests.added === b.excludingTests.added &&
    a.excludingTests.deleted === b.excludingTests.deleted &&
    a.excludingTests.files === b.excludingTests.files
  );
}
