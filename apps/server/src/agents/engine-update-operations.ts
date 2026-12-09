import type { EngineActionEvent } from "@dispatch/shared";
import {
  applied,
  mutationOutcome,
  RunnerCallError,
  type Req,
  type Res,
  type CallResult,
} from "@dispatch/runner-protocol/contract";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  defaultRunnerSettings,
  namespaced,
  type RunnerSettings,
} from "../runners/host.js";
import type { AcpEngineId } from "@dispatch/runner-protocol/host";
import type {
  EngineHostCallName,
  EngineUpdateOperation,
} from "@dispatch/runner-protocol/engine-management";
export type { EngineUpdateOperation } from "@dispatch/runner-protocol/engine-management";
type EngineCalls = {
  call<K extends EngineHostCallName>(
    op: K,
    input: Req<K>,
    options?: { signal?: AbortSignal }
  ): Promise<CallResult<K>>;
};
type StoredOperation = EngineUpdateOperation & {
  requestId?: string;
  operationId?: string;
  legacyVerified?: boolean;
  legacyExpiresAt?: number;
};
type OperationRecords = Partial<Record<AcpEngineId, StoredOperation>>;
export interface EngineOperationStore {
  exclusive<T>(work: (records: OperationRecords) => Promise<T>): Promise<T>;
}
const OPERATION_KEY = "engine_update_operations";
/** One transaction lock covers all engines, including shared brew/npm prefixes. */
export function engineOperationStore(
  pool: Pool,
  settings: RunnerSettings = defaultRunnerSettings()
): EngineOperationStore {
  const operationKey = namespaced(settings, OPERATION_KEY);
  return {
    async exclusive(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(settings.updateLock.sql, settings.updateLock.values);
        const result = await client.query<{ value: string }>(
          "SELECT value FROM settings WHERE key = $1",
          [operationKey]
        );
        const records: OperationRecords = result.rows[0]
          ? JSON.parse(result.rows[0].value)
          : {};
        const value = await work(records);
        await client.query(
          `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
           ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
          [operationKey, JSON.stringify(records)]
        );
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

const publicOperation = (row: StoredOperation): EngineUpdateOperation => ({
  id: row.id,
  engineId: row.engineId,
  action: row.action,
  status: row.status,
  phase: row.phase,
  message: row.message,
  output: row.output,
  startedAt: row.startedAt,
  updatedAt: row.updatedAt,
  finishedAt: row.finishedAt,
  retryBlocked: row.retryBlocked,
});
export const RUNNER_ENGINE_UPDATE_REQUIRED =
  "Update this runner in its Software section.";
function compatibility(error: unknown): never {
  if (
    error instanceof RunnerCallError &&
    error.code === "unsupported" &&
    /unsupported operation|unknown operation|not implemented/i.test(
      error.message
    )
  )
    throw new RunnerCallError({
      code: "unsupported",
      message: RUNNER_ENGINE_UPDATE_REQUIRED,
    });
  throw error;
}
export function engineUpdatePort(engines: EngineCalls) {
  return {
    engines: {
      async call(
        op: EngineHostCallName,
        input: never,
        options?: { signal?: AbortSignal }
      ) {
        try {
          return await engines.call(op, input, options);
        } catch (error) {
          return compatibility(error);
        }
      },
    } as EngineCalls,
  };
}
/** Persists UI intent and snapshots; execution and recovery belong to the runner. */
export class EngineUpdateOperations {
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
  private observe() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.read().catch((error) => {
        this.options.onError?.(error);
        this.observe();
      });
    }, 500);
    this.timer.unref();
  }
  constructor(
    private readonly store: EngineOperationStore,
    private readonly options: {
      engines: EngineCalls;
      onError?: (error: unknown) => void;
    }
  ) {}
  private async sync(row: StoredOperation) {
    if (!row.requestId) {
      if (
        (row.status === "running" || row.retryBlocked) &&
        !row.legacyVerified
      ) {
        const status = (
          await this.options.engines.call("engine.status", {})
        ).engines.find((e) => e.id === row.engineId);
        row.status = "running";
        row.retryBlocked = true;
        row.updatedAt = new Date().toISOString();
        row.finishedAt = null;
        row.message = `Prior update may still be running.${status?.version ? ` Installed version ${status.version} verified.` : " Installed version could not be verified."}`;
        const started = Date.parse(row.startedAt);
        const migrated = {
          ...publicOperation(row),
          legacyVerified: true,
          legacyExpiresAt:
            (Number.isFinite(started) ? started : Date.now()) + 15 * 60_000,
        };
        for (const key of Object.keys(row))
          delete (row as unknown as Record<string, unknown>)[key];
        Object.assign(row, migrated);
      }
      return;
    }
    if (row.status !== "running" && !row.retryBlocked) return;
    if (!row.operationId) {
      const op = row.action === "install" ? "engine.install" : "engine.update";
      row.operationId = applied(
        await mutationOutcome(
          this.options.engines.call(op, {
            engine: row.engineId,
            requestId: row.requestId,
          }),
          (signal) =>
            this.options.engines.call(
              op,
              { engine: row.engineId, requestId: row.requestId! },
              { signal }
            )
        )
      ).operationId;
    }
    const snapshot = await this.options.engines.call("engine.operation", {
      operationId: row.operationId,
    });
    Object.assign(row, snapshot, { id: snapshot.operationId });
  }
  async read(): Promise<Partial<Record<AcpEngineId, EngineUpdateOperation>>> {
    let pending = false;
    const result = await this.store.exclusive(async (records) => {
      for (const [engine, row] of Object.entries(records)) {
        try {
          await this.sync(row);
          if (
            !row.requestId &&
            row.legacyVerified &&
            row.legacyExpiresAt! <= Date.now()
          )
            delete records[engine as AcpEngineId];
        } catch (error) {
          if (
            error instanceof RunnerCallError &&
            error.message === RUNNER_ENGINE_UPDATE_REQUIRED
          )
            throw error;
          if (
            error instanceof RunnerCallError &&
            ["unavailable"].includes(error.code)
          ) {
            row.message =
              "Runner unavailable. The update will be checked when it reconnects.";
          } else if (
            error instanceof RunnerCallError &&
            ["unknown_outcome", "not_found"].includes(error.code)
          ) {
            row.status = "interrupted";
            const status = await this.options.engines.call("engine.status", {});
            row.retryBlocked = status.updateBlocked !== false;
            row.message = row.retryBlocked
              ? "Update outcome is uncertain. Verify the installed version before retrying."
              : "Prior update outcome is unavailable. Check the installed version before retrying.";
            row.finishedAt = row.updatedAt = new Date().toISOString();
          } else if (
            error instanceof RunnerCallError &&
            ["unsupported", "busy"].includes(error.code)
          ) {
            row.status = "failed";
            row.phase = "complete";
            row.retryBlocked = false;
            row.message = error.message;
            row.finishedAt = row.updatedAt = new Date().toISOString();
          } else throw error;
        }
      }
      pending = Object.values(records).some(
        (row) =>
          row.status === "running" || Boolean(row.requestId && row.retryBlocked)
      );
      return Object.fromEntries(
        Object.entries(records).map(([id, row]) => [id, publicOperation(row)])
      );
    });
    if (pending) this.observe();
    else {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    return result;
  }
  async start(
    engineId: AcpEngineId,
    _overrides: Partial<Record<AcpEngineId, string>>,
    action: "install" | "update" = "update"
  ) {
    // This semantic status read also detects pre-v6 runners before recording intent.
    await this.options.engines.call("engine.status", {});
    await this.read();
    await this.store.exclusive(async (records) => {
      if (
        Object.values(records).some(
          (row) => row.status === "running" || row.retryBlocked
        )
      )
        throw new Error(
          "An engine update is running or its prior outcome is uncertain. Review the previous operation before retrying."
        );
      const now = new Date().toISOString();
      records[engineId] = {
        id: randomUUID(),
        requestId: randomUUID(),
        engineId,
        action,
        status: "running",
        phase: "starting",
        message: "Starting verified installation update.",
        output: "",
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
        retryBlocked: true,
      };
    });
    const result = (await this.read())[engineId]!;
    if (result.status === "failed")
      throw new RunnerCallError({
        code: "unsupported",
        message: result.message,
      });
    return result;
  }
}
export async function runnerEngineStatuses(engines: EngineCalls) {
  try {
    return (await engines.call("engine.status", {})).engines;
  } catch (error) {
    return compatibility(error);
  }
}
export async function engineStatusPresentation(
  engines: EngineCalls,
  updates: Pick<EngineUpdateOperations, "read">
) {
  const operations = await updates.read();
  return (await runnerEngineStatuses(engines)).map((engine) => ({
    ...engine,
    update: { ...engine.update, operation: operations[engine.id] ?? null },
  }));
}
const ENGINE_PHASE_PROGRESS: Record<
  EngineUpdateOperation["phase"],
  {
    phase: EngineActionEvent["phase"];
    step: number;
    label: string;
  }
> = {
  starting: { phase: "starting", step: 0, label: "Starting…" },
  refreshing: { phase: "running", step: 1, label: "Checking the release…" },
  updating: { phase: "running", step: 2, label: "Running the installer…" },
  complete: { phase: "verifying", step: 3, label: "Verifying…" },
};

export function engineActionEventFromOperation(
  runnerId: string,
  operation: EngineUpdateOperation
): EngineActionEvent {
  const action = operation.action === "install" ? "install" : "update";
  if (operation.status === "succeeded") {
    return {
      type: "engine_action.changed",
      runnerId,
      engine: operation.engineId,
      action,
      phase: "done",
      label: action === "install" ? "Installed" : "Updated",
      step: 4,
      totalSteps: 4,
    };
  }
  if (operation.status === "failed" || operation.status === "interrupted") {
    return {
      type: "engine_action.changed",
      runnerId,
      engine: operation.engineId,
      action,
      phase: "failed",
      label:
        operation.message ||
        (action === "install" ? "Install failed" : "Update failed"),
      error: operation.message || undefined,
    };
  }
  const step = ENGINE_PHASE_PROGRESS[operation.phase];
  return {
    type: "engine_action.changed",
    runnerId,
    engine: operation.engineId,
    action,
    phase: step.phase,
    label: step.label,
    step: step.step,
    totalSteps: 4,
  };
}

/** Observe transitions only after the operation store has durably committed. */
export function observeModelUpdates(
  store: EngineOperationStore,
  succeeded: (engine: AcpEngineId) => void,
  changed?: () => void,
  onOperationChanged?: (operation: EngineUpdateOperation) => void
): EngineOperationStore {
  return {
    async exclusive(work) {
      const completed: AcpEngineId[] = [];
      const transitioned: EngineUpdateOperation[] = [];
      let didChange = false;
      const result = await store.exclusive(async (records) => {
        const before = new Set(
          Object.entries(records)
            .filter(([, row]) => row?.status === "succeeded")
            .map(([engine, row]) => `${engine}:${row!.id}`)
        );
        const priorRows = new Map(
          Object.entries(records).map(([engine, row]) => [
            engine,
            row ? JSON.stringify(publicOperation(row)) : "",
          ])
        );
        const prior = JSON.stringify(records);
        const value = await work(records);
        didChange = prior !== JSON.stringify(records);
        for (const [engine, row] of Object.entries(records)) {
          if (!row) continue;
          const next = publicOperation(row);
          if (priorRows.get(engine) !== JSON.stringify(next)) {
            transitioned.push(next);
          }
          if (row.status === "succeeded" && !before.has(`${engine}:${row.id}`))
            completed.push(engine as AcpEngineId);
        }
        return value;
      });
      for (const engine of completed) succeeded(engine);
      if (onOperationChanged) {
        for (const operation of transitioned) onOperationChanged(operation);
      }
      if (didChange) changed?.();
      return result;
    },
  };
}
