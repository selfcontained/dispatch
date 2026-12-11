import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import { type CheckoutObservation } from "@dispatch/runner-protocol";
import {
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import {
  archiveObservation,
  authorizesArchiveRelease,
  type ArchiveCheckoutAgent,
} from "./archive-checkout.js";
import type { WorktreeCleanupMode } from "./types.js";

/**
 * What archiving did with an agent's checkout. `pending` is the only outcome
 * the archive retries: the executor could not act yet (runner offline, host
 * still running, release failed on the runner) or another live session still
 * borrows the checkout.
 */
export type ArchiveOutcome =
  | { kind: "released" }
  | {
      kind: "kept";
      reason: "notManaged" | "notAuthorized" | "changed" | "coOwner" | "failed";
    }
  | { kind: "pending"; reason: "unavailable" | "borrowed" };

/** A parent's archive authorizes cleanup of all of its children's checkouts. */
export function cascadeMode(): WorktreeCleanupMode {
  return "force";
}

/** Placement-specific steps of the one archive sequence. */
export type ArchiveExecutor = {
  /** False while the executor cannot act; the release stays pending. */
  ready: boolean;
  observe(
    mode: Exclude<WorktreeCleanupMode, "keep">
  ): Promise<CheckoutObservation>;
  /** Carry out the authorized removal of the bound checkout. */
  releaseBound(): Promise<boolean>;
  observedCoOwner?: (
    observation: CheckoutObservation
  ) => Promise<string | null>;
  /** What an error anywhere in the sequence means. */
  onError: { outcome: ArchiveOutcome; message: string };
};

export type ArchiveCheckoutHooks = {
  durations?: Record<string, number>;
  /** Runs once removal is authorized, before the executor releases. */
  onCleanupStart?: () => Promise<void>;
};

/**
 * Observe ownership, decide by mode, then release or keep.
 * Both placements run this sequence; only the executor differs.
 */
export async function finishArchiveCheckout(
  pool: Pool,
  logger: FastifyBaseLogger,
  agent: ArchiveCheckoutAgent,
  mode: WorktreeCleanupMode,
  executor: ArchiveExecutor,
  hooks: ArchiveCheckoutHooks = {},
  budget?: AbortSignal
): Promise<ArchiveOutcome> {
  if (!executor.ready) return { kind: "pending", reason: "unavailable" };
  try {
    const started = Date.now();
    let observation: CheckoutObservation | null = null;
    if (mode !== "keep") {
      observation = await executor.observe(mode);
    }
    if (budget?.aborted) return { kind: "pending", reason: "unavailable" };
    if (hooks.durations && observation)
      hooks.durations.outstandingChangesCheck = Date.now() - started;
    if (
      observation?.ownership === "owned" &&
      (observation.borrowers.length > 0 ||
        (await executor.observedCoOwner?.(observation)))
    )
      return { kind: "pending", reason: "borrowed" };
    if (
      !observation ||
      !(
        observation.ownership === "none" ||
        (observation.ownership === "owned" &&
          authorizesArchiveRelease(mode, observation.checkout))
      )
    ) {
      if (observation?.ownership === "owned")
        await pool.query(
          "UPDATE agents SET archive_cleanup_mode = 'keep' WHERE id = $1",
          [agent.id]
        );
      return { kind: "kept", reason: "notAuthorized" };
    }
    await hooks.onCleanupStart?.();
    const releaseStarted = Date.now();
    if (budget?.aborted) return { kind: "pending", reason: "unavailable" };
    const removed = await executor.releaseBound();
    if (hooks.durations)
      hooks.durations.worktreeCleanup = Date.now() - releaseStarted;
    return removed
      ? { kind: "released" }
      : { kind: "pending", reason: "borrowed" };
  } catch (err) {
    if (budget?.aborted) return { kind: "pending", reason: "unavailable" };
    logger.warn(
      { err, agentId: agent.id, worktreePath: agent.worktreePath },
      executor.onError.message
    );
    return executor.onError.outcome;
  }
}

/** N35's co-owner rule: the runner's borrowers, or a row on the same runner checkout. */
export async function observedCoOwner(
  pool: Pool,
  agent: ArchiveCheckoutAgent,
  observation: CheckoutObservation
) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM agents WHERE (
        deleted_at IS NULL
        OR EXISTS (
          SELECT 1 FROM pending_archive_cleanups pac WHERE pac.agent_id = agents.id
        )
      ) AND id <> $1
      AND runner_id = (SELECT runner_id FROM agents WHERE id = $1)
      AND (id = ANY($2::text[]) OR runner_worktree_owner = $1
        OR workspace_path = ANY($3::text[]) OR cwd = ANY($3::text[])
        OR worktree_path = ANY($3::text[]) OR launch_cwd = ANY($3::text[])
        OR ($4::text IS NOT NULL AND worktree_branch = $4))
      LIMIT 1`,
    [
      agent.id,
      observation.borrowers,
      [
        ...new Set(
          [agent.worktreePath, observation.checkout?.path].filter(
            (p): p is string => Boolean(p)
          )
        ),
      ],
      agent.worktreeBranch,
    ]
  );
  return rows[0]?.id ?? null;
}

/** Cleanup failures stay pending for retry. */
export function archiveFailure(): ArchiveExecutor["onError"] {
  return {
    outcome: { kind: "pending", reason: "unavailable" },
    message: "Runner checkout release remains pending.",
  };
}

/** Observe and release on the agent's runner after its host stops. */
export function archiveExecutor(
  pool: Pool,
  agent: ArchiveCheckoutAgent,
  runner: Runner,
  /** The agent's host stopped. */
  stopped: boolean
): ArchiveExecutor {
  const session = sessionFromWire(agent.id);
  const decision = {
    deleteBranch: Boolean(
      (agent.worktreeBranch && agent.worktreeBranch !== agent.baseBranch) ||
      (!agent.worktreeBranch &&
        agent.repositorySource &&
        agent.repositoryBranchCreated)
    ),
    originalBranch: agent.worktreeBranch,
  };
  return {
    ready: stopped && runner.connection.state === "ready",
    async observe(mode) {
      // A forced removal needs only ownership: no checkout state is read
      // (no Git status or fetch on the runner).
      return archiveObservation(
        await runner.call("workspace.observe", {
          session,
          ...(mode === "force" && { policy: "ownership" as const }),
        })
      );
    },
    onError: archiveFailure(),
    releaseBound: async () =>
      (await runner.call("workspace.release", { session, ...decision }))
        .removed,
    observedCoOwner: (observation) => observedCoOwner(pool, agent, observation),
  };
}
