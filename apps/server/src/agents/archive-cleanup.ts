import {
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import { checkoutRunners, type CheckoutDirectory } from "../runners/host.js";
import type { HistoryArchiveCleanup } from "../routes/activity/history-wire.js";
import { AgentError } from "./errors.js";
import { runLifecycleHook } from "./lifecycle-hooks.js";
import type { AgentRecord, ArchivePhase } from "./types.js";

export const ARCHIVE_CLEANUP_MAX_ATTEMPTS = 6;

/**
 * Exponential backoff delays (ms) between automatic archive-hook retries.
 * Attempt 1 runs during archive; attempts 2..6 follow these 5 intervals.
 */
export const ARCHIVE_CLEANUP_BACKOFF_MS = [
  30_000,
  60_000,
  120_000,
  300_000,
  900_000,
] as const;

const MAX_TIMER_MS = 2_147_483_647;

export type ArchiveCleanupStatus = "pending" | "failed";

export type PendingArchiveCleanupRecord = {
  agentId: string;
  hook: string;
  command: string[] | null;
  cwd: string;
  runnerId: string;
  checkoutPhase: "archive-launch-complete" | null;
  status: ArchiveCleanupStatus;
  attempts: number;
  lastError: string | null;
  nextRetryAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type CleanupRow = {
  agent_id: string;
  hook: string;
  command: unknown;
  cwd: string;
  runner_id: string;
  checkout_phase: string | null;
  status: ArchiveCleanupStatus;
  attempts: number;
  last_error: string | null;
  next_retry_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export type ArchiveCleanupClock = {
  now: () => Date;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
};

const defaultClock: ArchiveCleanupClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer),
};

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function asCommand(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === "string") ? value : null;
}

function asCheckoutPhase(
  value: string | null
): "archive-launch-complete" | null {
  return value === "archive-launch-complete" ? value : null;
}

function rowToRecord(row: CleanupRow): PendingArchiveCleanupRecord {
  return {
    agentId: row.agent_id,
    hook: row.hook,
    command: asCommand(row.command),
    cwd: row.cwd,
    runnerId: row.runner_id,
    checkoutPhase: asCheckoutPhase(row.checkout_phase),
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    nextRetryAt: row.next_retry_at ? asDate(row.next_retry_at) : null,
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
  };
}

export function toHistoryArchiveCleanup(
  row: Pick<
    CleanupRow,
    | "status"
    | "hook"
    | "command"
    | "cwd"
    | "attempts"
    | "last_error"
    | "next_retry_at"
    | "updated_at"
  >
): HistoryArchiveCleanup {
  return {
    status: row.status,
    hook: row.hook,
    command: asCommand(row.command),
    cwd: row.cwd,
    attempts: row.attempts,
    maxAttempts: ARCHIVE_CLEANUP_MAX_ATTEMPTS,
    lastError: row.last_error,
    nextRetryAt: row.next_retry_at
      ? asDate(row.next_retry_at).toISOString()
      : null,
    updatedAt: asDate(row.updated_at).toISOString(),
  };
}

/**
 * Compute the next retry timestamp after `attempts` failed execution attempts,
 * or `null` once the retry bound has been reached.
 */
export function nextArchiveCleanupRetryAt(
  attempts: number,
  now: Date
): Date | null {
  if (attempts >= ARCHIVE_CLEANUP_MAX_ATTEMPTS) return null;
  const idx = Math.max(
    0,
    Math.min(attempts - 1, ARCHIVE_CLEANUP_BACKOFF_MS.length - 1)
  );
  return new Date(now.getTime() + ARCHIVE_CLEANUP_BACKOFF_MS[idx]!);
}

export type RecordArchiveCleanupFailureInput = {
  agentId: string;
  hook: "archive";
  command: string[] | null;
  cwd: string;
  runnerId: string;
  checkoutPhase: "archive-launch-complete" | null;
  error: string;
  unavailable?: boolean;
  unknownOutcome?: boolean;
  now?: () => Date;
};

/**
 * Persist a failed or deferred archive hook so archive finishes immediately
 * and background retries can complete cleanup later.
 */
export async function recordPendingArchiveCleanup(
  pool: Pool,
  input: RecordArchiveCleanupFailureInput
): Promise<void> {
  const now = (input.now ?? (() => new Date()))();
  let status: ArchiveCleanupStatus;
  let attempts: number;
  let nextRetryAt: Date | null;

  if (input.unknownOutcome) {
    // An unacknowledged command must not be replayed automatically.
    status = "failed";
    attempts = 1;
    nextRetryAt = null;
  } else if (input.unavailable) {
    // Runner offline: wait for reconnect without burning an execution attempt.
    status = "pending";
    attempts = 0;
    nextRetryAt = null;
  } else {
    attempts = 1;
    nextRetryAt = nextArchiveCleanupRetryAt(attempts, now);
    status = nextRetryAt ? "pending" : "failed";
  }

  await pool.query(
    `INSERT INTO pending_archive_cleanups (
       agent_id, hook, command, cwd, runner_id, checkout_phase,
       status, attempts, last_error, next_retry_at, created_at, updated_at
     )
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     ON CONFLICT (agent_id) DO UPDATE SET
       hook = EXCLUDED.hook,
       command = COALESCE(EXCLUDED.command, pending_archive_cleanups.command),
       cwd = EXCLUDED.cwd,
       runner_id = EXCLUDED.runner_id,
       checkout_phase = EXCLUDED.checkout_phase,
       status = EXCLUDED.status,
       attempts = EXCLUDED.attempts,
       last_error = EXCLUDED.last_error,
       next_retry_at = EXCLUDED.next_retry_at,
       updated_at = EXCLUDED.updated_at`,
    [
      input.agentId,
      input.hook,
      input.command ? JSON.stringify(input.command) : null,
      input.cwd,
      input.runnerId,
      input.checkoutPhase,
      status,
      attempts,
      input.error,
      nextRetryAt,
      now,
    ]
  );
}

export type ArchiveCleanupRunnerDeps = {
  pool: Pool;
  logger: FastifyBaseLogger;
  runners: () => CheckoutDirectory;
  getArchivedAgent: (id: string) => Promise<AgentRecord | null>;
  finishArchivedCheckout: (id: string) => Promise<void>;
  isRunnerRevoked?: (runnerId: string) => Promise<boolean>;
  onChanged: (agentId: string) => void;
  onCleared?: (agentId: string) => void;
  clock?: ArchiveCleanupClock;
  /** Override for tests; defaults to `runLifecycleHook`. */
  runHook?: typeof runLifecycleHook;
};

export class ArchiveCleanupRunner {
  private readonly pool: Pool;
  private readonly logger: FastifyBaseLogger;
  private readonly runners: () => CheckoutDirectory;
  private readonly getArchivedAgent: (id: string) => Promise<AgentRecord | null>;
  private readonly finishArchivedCheckout: (id: string) => Promise<void>;
  private readonly isRunnerRevoked?: (runnerId: string) => Promise<boolean>;
  private readonly onChanged: (agentId: string) => void;
  private readonly onCleared?: (agentId: string) => void;
  private readonly clock: ArchiveCleanupClock;
  private readonly runHook: typeof runLifecycleHook;

  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly activePasses = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(deps: ArchiveCleanupRunnerDeps) {
    this.pool = deps.pool;
    this.logger = deps.logger;
    this.runners = deps.runners;
    this.getArchivedAgent = deps.getArchivedAgent;
    this.finishArchivedCheckout = deps.finishArchivedCheckout;
    this.isRunnerRevoked = deps.isRunnerRevoked;
    this.onChanged = deps.onChanged;
    this.onCleared = deps.onCleared;
    this.clock = deps.clock ?? defaultClock;
    this.runHook = deps.runHook ?? runLifecycleHook;
  }

  /** Run due/reconnect-ready cleanups on startup and arm the next backoff timer. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.runPending({ includeNotYetDue: false, includeReconnectWaiting: true });
    await this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Wait for any active background retries or scheduled passes (for clean shutdown / tests). */
  async drain(): Promise<void> {
    while (this.activePasses.size > 0 || this.inFlight.size > 0) {
      await Promise.allSettled([
        ...this.activePasses.values(),
        ...this.inFlight.values(),
      ]);
    }
  }

  /** Trigger pending cleanups when a runner connects or becomes ready. */
  async onRunnerReady(runnerId?: string): Promise<void> {
    if (this.stopped) return;
    await this.runPending({
      runnerId,
      includeNotYetDue: true,
      includeReconnectWaiting: true,
    });
    await this.scheduleNext();
  }

  /** Arm a single timer for the earliest pending retry timestamp. */
  async scheduleNext(): Promise<void> {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return;
    const { rows } = await this.pool.query<{ next_at: Date | string | null }>(
      `SELECT MIN(next_retry_at) AS next_at
       FROM pending_archive_cleanups
       WHERE status = 'pending' AND next_retry_at IS NOT NULL`
    );
    const nextAt = rows[0]?.next_at;
    if (!nextAt || this.stopped) return;
    const delayMs = Math.min(
      MAX_TIMER_MS,
      Math.max(0, asDate(nextAt).getTime() - this.clock.now().getTime())
    );
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      const pass = this.runDue()
        .catch((err) =>
          this.logger.warn({ err }, "Scheduled archive cleanup pass failed")
        )
        .finally(() => {
          this.activePasses.delete(pass);
        });
      this.activePasses.add(pass);
    }, delayMs);
  }

  /** Run all pending cleanups whose `next_retry_at <= now`. */
  async runDue(): Promise<void> {
    if (this.stopped) return;
    await this.runPending({
      includeNotYetDue: false,
      includeReconnectWaiting: false,
    });
    await this.scheduleNext();
  }

  /** Manual Retry from History UI: resets bound and kicks off an immediate attempt. */
  async retryNow(agentId: string): Promise<HistoryArchiveCleanup> {
    const existing = await this.readRow(agentId);
    if (!existing) {
      throw new AgentError("No pending archive cleanup found for this agent.", 404);
    }
    const now = this.clock.now();
    const { rows } = await this.pool.query<CleanupRow>(
      `UPDATE pending_archive_cleanups
       SET status = 'pending', attempts = 0, next_retry_at = NULL, updated_at = $2
       WHERE agent_id = $1
       RETURNING *`,
      [agentId, now]
    );
    const updated = rows[0];
    if (!updated) {
      throw new AgentError("No pending archive cleanup found for this agent.", 404);
    }
    this.onChanged(agentId);
    void this.attemptOne(agentId).catch((err) =>
      this.logger.warn({ err, agentId }, "Manual archive cleanup retry failed")
    );
    return toHistoryArchiveCleanup(updated);
  }

  /**
   * Manual Discard from History UI: drop the failed cleanup record and release
   * the held worktree (honoring the agent's archive_cleanup_mode).
   */
  async discard(agentId: string): Promise<void> {
    if (this.inFlight.has(agentId)) {
      throw new AgentError(
        "Archive cleanup retry is currently running for this agent.",
        409
      );
    }
    const deleted = await this.pool.query<{ agent_id: string }>(
      `DELETE FROM pending_archive_cleanups WHERE agent_id = $1 RETURNING agent_id`,
      [agentId]
    );
    if (deleted.rowCount === 0) {
      throw new AgentError("No pending archive cleanup found for this agent.", 404);
    }
    try {
      await this.finishArchivedCheckout(agentId);
    } catch (err) {
      this.logger.warn(
        { err, agentId },
        "Worktree release after cleanup discard remains pending"
      );
    }
    this.onChanged(agentId);
    this.onCleared?.(agentId);
    await this.scheduleNext();
  }

  /** Run one specific agent's pending cleanup (awaited; deduplicated per agent). */
  async attemptOne(agentId: string): Promise<void> {
    const active = this.inFlight.get(agentId);
    if (active) return active;
    const promise = this.executeAttempt(agentId).finally(() => {
      if (this.inFlight.get(agentId) === promise) {
        this.inFlight.delete(agentId);
      }
      if (!this.stopped) {
        void this.scheduleNext().catch((err) =>
          this.logger.warn({ err }, "Could not schedule next archive cleanup")
        );
      }
    });
    this.inFlight.set(agentId, promise);
    return promise;
  }

  private async runPending(opts: {
    runnerId?: string;
    includeNotYetDue: boolean;
    includeReconnectWaiting: boolean;
  }): Promise<void> {
    const now = this.clock.now();
    const conditions = ["status = 'pending'"];
    const params: unknown[] = [];
    if (opts.runnerId) {
      params.push(opts.runnerId);
      conditions.push(`runner_id = $${params.length}`);
    }
    if (!opts.includeNotYetDue) {
      params.push(now);
      if (opts.includeReconnectWaiting) {
        conditions.push(
          `(next_retry_at IS NULL OR next_retry_at <= $${params.length})`
        );
      } else {
        conditions.push(
          `(next_retry_at IS NOT NULL AND next_retry_at <= $${params.length})`
        );
      }
    }
    const { rows } = await this.pool.query<{ agent_id: string }>(
      `SELECT agent_id FROM pending_archive_cleanups
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at ASC, agent_id ASC`,
      params
    );
    for (const { agent_id: agentId } of rows) {
      if (this.stopped) break;
      await this.attemptOne(agentId);
    }
  }

  private async readRow(
    agentId: string
  ): Promise<PendingArchiveCleanupRecord | null> {
    const { rows } = await this.pool.query<CleanupRow>(
      `SELECT * FROM pending_archive_cleanups WHERE agent_id = $1`,
      [agentId]
    );
    return rows[0] ? rowToRecord(rows[0]) : null;
  }

  private async executeAttempt(agentId: string): Promise<void> {
    const row = await this.readRow(agentId);
    if (!row || row.status !== "pending") return;

    const agent = await this.getArchivedAgent(agentId);
    if (!agent) {
      await this.pool.query(
        `DELETE FROM pending_archive_cleanups WHERE agent_id = $1`,
        [agentId]
      );
      this.onChanged(agentId);
      return;
    }

    if (await this.isRunnerRevoked?.(row.runnerId)) {
      await this.pool.query(
        `UPDATE pending_archive_cleanups
         SET status = 'failed', next_retry_at = NULL,
             last_error = $2, updated_at = $3
         WHERE agent_id = $1`,
        [
          agentId,
          "Runner was revoked before cleanup completed.",
          this.clock.now(),
        ]
      );
      this.onChanged(agentId);
      return;
    }

    const directory = this.runners();
    const { directory: runnerDir, placement } = checkoutRunners(directory, agent);
    const runner = runnerDir.for(placement);
    if (runner.connection.state !== "ready") {
      if (row.nextRetryAt !== null) {
        await this.pool.query(
          `UPDATE pending_archive_cleanups
           SET next_retry_at = NULL, updated_at = $2
           WHERE agent_id = $1`,
          [agentId, this.clock.now()]
        );
        this.onChanged(agentId);
      }
      return;
    }

    let checkoutPhase: "archive-launch-complete" | null = row.checkoutPhase;
    let lastCommand: string[] | null = row.command;
    let lastCwd = row.cwd;
    let hooksAttempted = 0;

    try {
      const retryAgent: AgentRecord = {
        ...agent,
        archivePhase: checkoutPhase,
      };
      await this.runHook("archive", retryAgent, this.logger, {
        ...directory,
        recordArchivePhase: async (phase: ArchivePhase) => {
          if (phase === "archive-launch-complete") {
            checkoutPhase = "archive-launch-complete";
            await this.pool.query(
              `UPDATE pending_archive_cleanups
               SET checkout_phase = 'archive-launch-complete', updated_at = $2
               WHERE agent_id = $1`,
              [agentId, this.clock.now()]
            );
          }
        },
        onArchiveHookAttempt: ({ command, cwd }) => {
          hooksAttempted += 1;
          lastCommand = command;
          lastCwd = cwd;
        },
      });

      // If we previously recorded a hook command and zero hooks ran on retry,
      // check whether the worktree vanished before cleanup could execute.
      if (hooksAttempted === 0 && row.command !== null) {
        const obs = await runner.call("workspace.observe", {
          session: sessionFromWire(agent.id),
        });
        if (
          obs.ownership === "none" ||
          (obs.ownership === "owned" && obs.checkout === null)
        ) {
          throw new Error("Worktree was removed before archive cleanup ran.");
        }
      }

      // Hook succeeded: drop the cleanup row and release the deferred worktree.
      await this.pool.query(
        `DELETE FROM pending_archive_cleanups WHERE agent_id = $1`,
        [agentId]
      );
      try {
        await this.finishArchivedCheckout(agentId);
      } catch (err) {
        this.logger.warn(
          { err, agentId },
          "Worktree release after archive hook retry remains pending"
        );
      }
      this.onChanged(agentId);
      this.onCleared?.(agentId);
    } catch (err) {
      const now = this.clock.now();
      const message =
        err instanceof Error ? err.message : "Archive hook failed";

      if (err instanceof RunnerCallError && err.code === "unavailable") {
        // Runner dropped mid-retry: wait for reconnect without burning an attempt.
        await this.pool.query(
          `UPDATE pending_archive_cleanups
           SET status = 'pending', next_retry_at = NULL,
               command = COALESCE($2::jsonb, command),
               cwd = $3, checkout_phase = $4,
               last_error = $5, updated_at = $6
           WHERE agent_id = $1`,
          [
            agentId,
            lastCommand ? JSON.stringify(lastCommand) : null,
            lastCwd,
            checkoutPhase,
            message,
            now,
          ]
        );
        this.onChanged(agentId);
        return;
      }

      if (err instanceof RunnerCallError && err.code === "unknown_outcome") {
        await this.pool.query(
          `UPDATE pending_archive_cleanups
           SET status = 'failed', next_retry_at = NULL,
               command = COALESCE($2::jsonb, command),
               cwd = $3, checkout_phase = $4,
               last_error = $5, updated_at = $6
           WHERE agent_id = $1`,
          [
            agentId,
            lastCommand ? JSON.stringify(lastCommand) : null,
            lastCwd,
            checkoutPhase,
            message,
            now,
          ]
        );
        this.onChanged(agentId);
        return;
      }

      const nextAttempts = row.attempts + 1;
      const nextRetry = nextArchiveCleanupRetryAt(nextAttempts, now);
      const nextStatus: ArchiveCleanupStatus = nextRetry ? "pending" : "failed";
      await this.pool.query(
        `UPDATE pending_archive_cleanups
         SET status = $2, attempts = $3, next_retry_at = $4,
             command = COALESCE($5::jsonb, command),
             cwd = $6, checkout_phase = $7,
             last_error = $8, updated_at = $9
         WHERE agent_id = $1`,
        [
          agentId,
          nextStatus,
          nextAttempts,
          nextRetry,
          lastCommand ? JSON.stringify(lastCommand) : null,
          lastCwd,
          checkoutPhase,
          message,
          now,
        ]
      );
      this.logger.warn(
        {
          err,
          agentId,
          attempts: nextAttempts,
          status: nextStatus,
          nextRetryAt: nextRetry?.toISOString() ?? null,
        },
        nextStatus === "failed"
          ? "Archive cleanup reached retry limit and remains failed"
          : "Archive cleanup retry failed; scheduled next attempt"
      );
      this.onChanged(agentId);
    }
  }
}
