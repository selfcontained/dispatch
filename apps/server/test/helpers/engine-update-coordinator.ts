export * from "../../src/agents/engine-update-operations.js";
import { randomUUID } from "node:crypto";
import type { Res } from "@dispatch/runner-protocol/contract";
import {
  EngineUpdateOperations,
  engineUpdatePort,
  type EngineOperationStore,
} from "../../src/agents/engine-update-operations.js";
/** Scripted runner snapshots; app tests never import runner execution internals. */
export function fixtureUpdates(store?: EngineOperationStore) {
  let version: string | null = "1.0.0",
    spawned = Promise.withResolvers<void>(),
    done = Promise.withResolvers<void>();
  const operations: Array<{
    requestId: string;
    snapshot: Res<"engine.operation">;
  }> = [];
  const records: Parameters<
    Parameters<EngineOperationStore["exclusive"]>[0]
  >[0] = {};
  const memory: EngineOperationStore = {
    exclusive: async (work) => work(records),
  };
  const calls = {
    call: async (op: string, input: any): Promise<any> => {
      if (op === "engine.status") return { engines: [], updateBlocked: false };
      if (op === "engine.update" || op === "engine.install") {
        const previous = operations.find(
          (row) => row.requestId === input.requestId
        );
        if (previous) return { operationId: previous.snapshot.operationId };
        const now = new Date().toISOString();
        const snapshot: Res<"engine.operation"> = {
          operationId: randomUUID(),
          engineId: input.engine,
          action: op === "engine.install" ? "install" : "update",
          status: "running",
          phase: "updating",
          message: "Updating",
          output: "",
          startedAt: now,
          updatedAt: now,
          finishedAt: null,
          retryBlocked: true,
        };
        operations.push({ requestId: input.requestId, snapshot });
        spawned.resolve();
        return { operationId: snapshot.operationId };
      }
      if (op === "engine.operation")
        return structuredClone(
          operations.find(
            (row) => row.snapshot.operationId === input.operationId
          )!.snapshot
        );
      throw new Error(op);
    },
  };
  const fake = {
    get records() {
      return operations;
    },
    get commands() {
      return operations;
    },
    get spawned() {
      return spawned.promise;
    },
    get done() {
      return done.promise;
    },
    setVersion: (value: string | null) => {
      version = value;
    },
    resetSignals() {
      spawned = Promise.withResolvers<void>();
      done = Promise.withResolvers<void>();
    },
    finish(code = 0, next = "2.0.0") {
      const row = operations.at(-1)!.snapshot;
      const success = code === 0 && next !== version;
      version = next;
      row.status = success ? "succeeded" : "failed";
      row.phase = "complete";
      row.retryBlocked = false;
      row.finishedAt = row.updatedAt = new Date().toISOString();
      row.message = `${row.action === "install" ? "Install" : "Update"} completed. Verified installed version ${next}.`;
      done.resolve();
    },
  };
  const options = engineUpdatePort(calls as never);
  const manager = new EngineUpdateOperations(store ?? memory, options);
  return {
    fake,
    records,
    calls,
    options,
    store: store ?? memory,
    manager,
    close: () => manager.close(),
  };
}
