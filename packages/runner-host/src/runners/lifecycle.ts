import {
  RunnerCallError,
  type UpcallHandler,
} from "@dispatch/runner-protocol/contract";
import type { LocalRunnerStatus } from "./local-status.js";
import type { Runner } from "@dispatch/runner-protocol/contract";
import type { RunnerSessionConnection } from "./session.js";
import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { runnerIdentities } from "./identity.js";
import { openRunnerStartupWindow } from "./startup-window.js";
import {
  startLocalRunnerProcess,
  type LocalRunnerProcess,
  type LocalRunnerLog,
} from "./local.js";
import { bindingFromRow, type SessionBindingRow } from "./local-bindings.js";

/** The controller's supervised writers, independent of any agent's selected runner. */
export type RunnerWriterFence = {
  activity(): Promise<"idle" | "unavailable" | "busy">;
  freeze(): Promise<void>;
  thaw(): Promise<void>;
  frozenSessions(): Promise<number>;
  frozenProof(): Promise<{ sessions: number; runtimeDirectory: string }>;
};

// File-transfer optimizations are private carrier operations. Directory composition
// can recover them without placing endpoint ownership on the application facade.
const carriers = new WeakMap<Runner, LocalRunnerProcess["runner"]>();
export function lifecycleCarrier<T extends Runner | undefined>(runner: T): T {
  return (runner && (carriers.get(runner) ?? runner)) as T;
}

/** The application can supervise writers, but never own or retarget their carrier. */
export interface RunnerLifecycle {
  onUpcall(handler: (runnerId: string) => UpcallHandler): void;
  writers: RunnerWriterFence;
  status(): LocalRunnerStatus;
  connection(): RunnerSessionConnection | undefined;
  start(input: { command?: string[]; frozen: boolean; onReady(): void }): void;
  stop(): Promise<void>;
}

/** Child supervision and update fencing belong to the runner layer. */
export function createRunnerLifecycle(options: {
  readLocalBindings(): Promise<SessionBindingRow[]>;
  stateRoot: string;
  filesRoot: string;
  launchEnvironment?: string;
  build: { version: string; revision: string | null };
  log: LocalRunnerLog;
  databaseReady(): Promise<void>;
}): RunnerLifecycle {
  let upcallHandler: ((runnerId: string) => UpcallHandler) | undefined;
  let process: LocalRunnerProcess | undefined;
  let publicConnection:
    | { carrier: LocalRunnerProcess["runner"]; runner: RunnerSessionConnection }
    | undefined;
  // With no child to inventory/fence hosts, persistent native host records
  // are possible residual writers, even if their registration was removed.
  // Do not declare them idle or delete evidence: recovery must fail closed.
  const assertNoResidualWriters = async () => {
    if (process && runnerIdentities.builtIn()) return;
    const entries = await readdir(options.stateRoot, {
      withFileTypes: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      for (const file of ["ownership", "host.pid", "host.sock"]) {
        const exists = await lstat(
          join(options.stateRoot, entry.name, file)
        ).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          }
        );
        if (exists)
          throw new Error(
            `Unsupervised native host records for ${entry.name}; update recovery is blocked.`
          );
      }
    }
  };
  const writers: RunnerWriterFence = {
    activity: async () => {
      try {
        await assertNoResidualWriters();
        return process ? process.activity() : "idle";
      } catch (error) {
        options.log.warn(
          { err: error },
          "Cannot establish runner writer inventory"
        );
        return "unavailable";
      }
    },
    freeze: async () => {
      await assertNoResidualWriters();
      await process?.freeze();
    },
    thaw: async () => {
      await process?.thaw();
    },
    frozenProof: async () => {
      await assertNoResidualWriters();
      if (!process) throw new Error("The local runner is not running");
      return process.frozenProof();
    },
    frozenSessions: async () => {
      await assertNoResidualWriters();
      return process ? process.frozenSessions() : 0;
    },
  };
  return {
    onUpcall(handler) {
      upcallHandler = handler;
    },
    writers,
    status: () =>
      process?.status ??
      (runnerIdentities.builtIn()
        ? { state: "starting" }
        : { state: "failed", reason: "Local runner is not registered" }),
    connection() {
      const carrier = process?.runner;
      if (!carrier) return undefined;
      if (publicConnection?.carrier !== carrier) {
        publicConnection = {
          carrier,
          runner: {
            describe: () => carrier.describe(),
            connection: carrier.connection,
            call: carrier.call.bind(carrier),
            open: carrier.open.bind(carrier),
            openStream: carrier.openStream.bind(carrier),
          },
        };
      }
      carriers.set(publicConnection.runner, carrier);
      return publicConnection.runner;
    },
    start(input: { command?: string[]; frozen: boolean; onReady(): void }) {
      const identity = runnerIdentities.builtIn();
      if (process || !identity) return;
      // Server startup: calls to runners still coming up wait briefly for them.
      openRunnerStartupWindow();
      process = startLocalRunnerProcess({
        onUpcall: async (input, context) => {
          if (!upcallHandler)
            throw new RunnerCallError({
              code: "unavailable",
              message: "MCP handler unavailable",
            });
          return upcallHandler(identity.id)(input, context);
        },
        ...options,
        ...input,
        bindings: async () => {
          await options.databaseReady();
          return (await options.readLocalBindings()).flatMap(
            (row) => bindingFromRow(row) ?? []
          );
        },
        onReady: () => {
          void options.databaseReady().then(input.onReady);
        },
      });
    },
    async stop() {
      await process?.stop();
      process = undefined;
      if (publicConnection) carriers.delete(publicConnection.runner);
      publicConnection = undefined;
    },
  };
}
