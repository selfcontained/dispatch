import { runnerIdForPlacement } from "../runners/host.js";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import type { DiagnosticsRecorder } from "../diagnostics.js";

import { sessionToWire } from "@dispatch/runner-protocol/contract";
import { placementFromRow } from "../runners/host.js";
import { RunnerRevoked } from "../runners/host.js";
import type { AgentRuntime } from "./runtime.js";
import type { AgentRecord, AgentStatus } from "./types.js";

/**
 * How long an agent can sit in `stopping` before the reconciler
 * concludes the stop request didn't take and reverts the row to
 * `running` (so the user can try again, e.g. with force).
 */
const STUCK_STOPPING_TIMEOUT_S = 60;

/**
 * How long an agent can sit in `archiving` before the reconciler
 * surfaces it as needing attention. The archive flow is fire-and-forget
 * so we want to nudge it back into the SSE stream when it's stuck.
 */
const STUCK_ARCHIVING_TIMEOUT_S = 30;

/**
 * How long an agent can sit in `creating` with no host before it is
 * treated as a failed launch. Creating covers the worktree and dependency
 * install, which can legitimately take minutes.
 */
const CREATING_GRACE_S = 15 * 60;
export const HOST_RECONNECT_GRACE_MS = 5 * 60_000;
export const RECONNECT_WARNING =
  "Agent host is alive, but Dispatch cannot reconnect yet. Retrying automatically.";

export type ReconcilerDeps = {
  now?: () => number;
  pool: Pool;
  logger: FastifyBaseLogger;
  runtime: AgentRuntime;
  diagnostics: DiagnosticsRecorder;
  getAgent: (id: string) => Promise<AgentRecord | null>;
  setAgentStatus: (
    id: string,
    status: AgentStatus,
    lastError: string | null
  ) => Promise<void>;
  notifyBlocked: (id: string, message: string) => Promise<void>;
  setReconnectProgress: (
    id: string,
    phase: "trying" | "waiting" | null
  ) => Promise<void>;
  /** Settle stream rows a dead host left open. */
  settleStream: (id: string, reason: string) => Promise<number>;
  /** A launch held for a runner update: not a launch that failed. */
  launchHeld?: (id: string) => boolean;
  /** Recover a replaced host through the same guarded owner used at boot. */
  recoverReplacedHost?: (id: string, updateStamp: string) => Promise<boolean>;
  withCurrentHostObservation?: (
    id: string,
    stamp: string,
    action: () => Promise<void>
  ) => Promise<void>;
  updateResumePending?: (id: string, updateStamp: string) => boolean;
};

export type Reconciler = {
  /**
   * Status pass: flip agents whose host vanished out from under them to
   * `stopped`/`error`, and rescue agents stuck in `stopping`. Returns the
   * agents whose status the reconciler changed so the caller can
   * re-broadcast them.
   */
  reconcileAgentStatuses(): Promise<AgentRecord[]>;
  /**
   * Stop hosts whose DB records say the agent is in a terminal state.
   * No-op when the runtime has no processes.
   */
  cleanupOrphanedHosts(runnerIds?: readonly string[]): Promise<void>;
};

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const unreachable = new Map<string, { identity: string; since: number }>();
  return {
    reconcileAgentStatuses: () => reconcileAgentStatuses(deps, unreachable),
    cleanupOrphanedHosts: (runnerIds) => cleanupOrphanedHosts(deps, runnerIds),
  };
}

async function reconcileAgentStatuses(
  deps: ReconcilerDeps,
  unreachable: Map<string, { identity: string; since: number }>
): Promise<AgentRecord[]> {
  const { pool, logger, runtime, diagnostics } = deps;
  const now = deps.now ?? Date.now;

  await diagnostics.maybeMaintenanceLogs();

  const result = await pool.query<{
    id: string;
    status: string;
    updatedAt: string;
    updateStamp: string;
    lastError: string | null;
    hostLaunchId: string | null;
    runnerId: string | null;
  }>(
    `SELECT id, status, host_launch_id AS "hostLaunchId", runner_id AS "runnerId", updated_at AS "updatedAt", EXTRACT(EPOCH FROM updated_at)::text AS "updateStamp", last_error AS "lastError" FROM agents
      WHERE deleted_at IS NULL
        AND status IN ('running', 'stopping', 'creating', 'archiving')
        AND NOT (status = 'stopping' AND EXISTS (
          SELECT 1 FROM pending_agent_stops WHERE agent_id = agents.id
        ))`
  );

  for (const id of unreachable.keys()) {
    if (!result.rows.some((row) => row.id === id)) unreachable.delete(id);
  }
  const reconciled: AgentRecord[] = [];
  const heldRows = new Set(
    result.rows
      .filter(
        (row) =>
          row.status === "running" &&
          deps.updateResumePending?.(row.id, row.updateStamp)
      )
      .map((row) => row.id)
  );
  const probeLiveness =
    runtime.inventoryLiveness?.() ?? runtime.isAlive.bind(runtime);

  const isAlive = async (id: string) => {
    try {
      return await probeLiveness(id);
    } catch (error) {
      if (error instanceof RunnerRevoked) return "revoked" as const;
      throw error;
    }
  };

  // Reattach attempts can each wait for a hello timeout. Probe eligible
  // hosts together so several busy hosts do not stall the whole pass in
  // sequence (including cleanup of genuinely orphaned hosts afterward).
  const attachResults = new Map(
    await Promise.all(
      result.rows
        .filter(
          (row) =>
            runtime.tracksProcesses() &&
            !deps.launchHeld?.(row.id) &&
            !heldRows.has(row.id) &&
            (row.status === "running" || row.status === "creating") &&
            !(
              row.status === "creating" &&
              (now() - new Date(row.updatedAt).getTime()) / 1000 <
                CREATING_GRACE_S
            )
        )
        .map(async (row) => {
          if (row.status === "running" && row.lastError === RECONNECT_WARNING) {
            await deps.setReconnectProgress(row.id, "trying");
          }
          const attached = await runtime.attach(row.id);
          return [
            row.id,
            {
              attached,
              alive: attached || (await isAlive(row.id)),
            },
          ] as const;
        })
    )
  );

  for (const row of result.rows) {
    if (heldRows.has(row.id)) continue;
    const observedAlive = attachResults.get(row.id)?.alive;
    if (
      observedAlive === false &&
      row.status === "running" &&
      (await deps.recoverReplacedHost?.(row.id, row.updateStamp))
    )
      continue;
    const apply = async () => {
      const stuckSeconds = (now() - new Date(row.updatedAt).getTime()) / 1000;

      if (row.status === "archiving") {
        if (stuckSeconds > STUCK_ARCHIVING_TIMEOUT_S) {
          logger.info(
            { id: row.id, stuckSeconds },
            "Found agent stuck in archiving state — will be resumed"
          );
          const agent = await deps.getAgent(row.id);
          if (agent) reconciled.push(agent);
        }
        return;
      }

      // Missing-host reconciliation only makes sense when the runtime has
      // real processes. Inert mode has nothing to lose.
      if (!runtime.tracksProcesses()) return;

      // The host is spawned at the end of `creating`; before that there is
      // legitimately nothing to find. A held launch has not been tried yet.
      if (
        row.status === "creating" &&
        (stuckSeconds < CREATING_GRACE_S || deps.launchHeld?.(row.id))
      ) {
        return;
      }

      // A running/creating row gets a reconnect attempt, not just a pid
      // check: a host that is alive but didn't answer `hello` in time (busy
      // journal replay, boot contention) must not read as gone. Falling back
      // to isAlive keeps a merely-unreachable host "running" so the next
      // reconcile pass can retry attach — it never mistakes "not attached
      // yet" for "not there".
      let probe = attachResults.get(row.id);
      let alive =
        row.status === "running" || row.status === "creating"
          ? (probe?.alive ?? false)
          : await isAlive(row.id);
      // Give replay/boot contention a bounded recovery window. Scope it to
      // the durable runner + launch, so a replacement never inherits a timeout.
      if (probe && !probe.attached && alive === true && row.hostLaunchId) {
        const identity = JSON.stringify([row.runnerId, row.hostLaunchId]);
        let failure = unreachable.get(row.id);
        if (failure?.identity !== identity) {
          failure = { identity, since: now() };
          unreachable.set(row.id, failure);
        }
        if (now() - failure.since >= HOST_RECONNECT_GRACE_MS) {
          try {
            // The runner checks the launch under its session lock. An offline
            // runner or failed stop must remain busy: never hide a live writer.
            // Other probes and the lifecycle fence may have waited since
            // this host's failed attach. Revalidate inside the fence.
            if (await runtime.attach(row.id)) {
              unreachable.delete(row.id);
              probe = { ...probe, attached: true };
            } else {
              const outcome = await runtime.stopUnreachableHost?.(
                row.id,
                row.hostLaunchId
              );
              if (outcome === "recovered") {
                unreachable.delete(row.id);
                probe = { ...probe, attached: true };
              } else if (outcome === "stopped") {
                alive = await runtime.isAlive(row.id);
              }
            }
          } catch (err) {
            logger.warn(
              { err, id: row.id },
              "Could not stop unreachable agent host; retrying"
            );
          }
        }
      } else {
        unreachable.delete(row.id);
      }
      if (!alive || alive === "revoked") {
        const revoked = alive === "revoked";
        const logTail = revoked
          ? RunnerRevoked.reason
          : await runtime.readLogTail(row.id);
        const launchFailed = row.status === "creating";
        const nextStatus: AgentStatus =
          revoked || launchFailed ? "error" : "stopped";
        const baseMessage = launchFailed
          ? "Launch failed before the agent became ready."
          : "The agent is no longer running.";
        await deps.settleStream(row.id, "the agent stopped");
        await deps.setAgentStatus(
          row.id,
          nextStatus,
          revoked
            ? logTail
            : logTail
              ? `${baseMessage}\n${logTail}`
              : baseMessage
        );
        await deps.setReconnectProgress(row.id, null);
        if (revoked) {
          await deps.notifyBlocked(row.id, RunnerRevoked.reason);
        } else if (launchFailed) {
          await deps.notifyBlocked(
            row.id,
            logTail ? `${baseMessage}\n${logTail}` : baseMessage
          );
        }
        const agent = await deps.getAgent(row.id);
        if (agent) reconciled.push(agent);
      } else if (row.status === "running" && probe) {
        // Keep a reconnect warning visible without treating a live host as
        // stopped. Only write when it changes, so periodic probes stay quiet.
        if (!probe.attached && row.lastError !== RECONNECT_WARNING) {
          await deps.setAgentStatus(row.id, "running", RECONNECT_WARNING);
        } else if (probe.attached && row.lastError === RECONNECT_WARNING) {
          await deps.setAgentStatus(row.id, "running", null);
        }
        await deps.setReconnectProgress(
          row.id,
          probe.attached ? null : "waiting"
        );
      } else if (
        row.status === "stopping" &&
        stuckSeconds > STUCK_STOPPING_TIMEOUT_S
      ) {
        logger.warn(
          { id: row.id, stuckSeconds },
          "Agent stuck in stopping state, reverting to running"
        );
        await deps.setAgentStatus(row.id, "running", null);
        const agent = await deps.getAgent(row.id);
        if (agent) reconciled.push(agent);
      }
    };
    if (deps.withCurrentHostObservation)
      await deps.withCurrentHostObservation(row.id, row.updateStamp, apply);
    else await apply();
  }

  return reconciled;
}

async function cleanupOrphanedHosts(
  deps: ReconcilerDeps,
  runnerIds?: readonly string[]
): Promise<void> {
  const { pool, logger, runtime } = deps;
  const listSessions = runtime.listSessions?.bind(runtime);
  const stop = runtime.retryStop?.bind(runtime);
  if (!listSessions || !stop) return;
  const { rows } = await pool.query<{
    id: string;
    cwd: string;
    runner_id: string;
    host_launch_id: string;
    updateStamp: string;
  }>(
    `SELECT id, cwd, runner_id, host_launch_id, EXTRACT(EPOCH FROM updated_at)::text AS "updateStamp" FROM agents
       WHERE deleted_at IS NULL AND status IN ('stopped', 'error')
         AND host_launch_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pending_agent_stops WHERE agent_id = agents.id)`
  );

  const stamps = new Map(rows.map((row) => [row.id, row.updateStamp]));
  const groups = new Map<
    string,
    { placement: string | null; ended: Map<string, string> }
  >();
  for (const row of rows) {
    const owner = placementFromRow(row);
    const placement = runnerIdForPlacement(owner);
    if (runnerIds && !runnerIds.includes(runnerIdForPlacement(owner))) continue;
    const key = JSON.stringify(placement);
    let group = groups.get(key);
    if (!group) {
      group = { placement, ended: new Map() };
      groups.set(key, group);
    }
    group.ended.set(row.id, row.host_launch_id);
  }

  await Promise.all(
    [...groups.values()].map(async ({ placement, ended }) => {
      let inventory;
      try {
        inventory = await listSessions(placement, true);
      } catch (err) {
        logger.warn(
          { err, placement },
          "Could not list agent hosts; skipping orphan cleanup"
        );
        return;
      }
      for (const session of inventory?.sessions ?? []) {
        const agentId = sessionToWire(session.session);
        const launchId = ended.get(agentId);
        if (
          session.state !== "live" ||
          !launchId ||
          session.launchId !== launchId
        )
          continue;
        logger.info(
          { agentId, launchId },
          "Stopping orphaned agent host (agent in terminal state)"
        );
        // The runner checks the launch again under its session lock.
        const apply = async () => {
          await stop(agentId, true, placement, launchId, true).catch(() => {});
        };
        if (deps.withCurrentHostObservation)
          await deps.withCurrentHostObservation(
            agentId,
            stamps.get(agentId)!,
            apply
          );
        else await apply();
      }
    })
  );
}
