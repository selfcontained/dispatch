import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { runnerIdentities } from "./identity.js";
import type { Pool } from "pg";
import {
  startLocalRunnerProcess,
  type LocalRunnerProcess,
  type LocalRunnerLog,
} from "./local.js";
import { readLocalBindings } from "./local-bindings.js";

/** The controller's supervised writers, independent of any agent's selected runner. */
export type RunnerWriterFence = {
  activity(): Promise<"idle" | "unavailable" | "busy">;
  freeze(): Promise<void>;
  thaw(): Promise<void>;
  frozenSessions(): Promise<number>;
};

/** Child supervision and update fencing belong to the runner layer. */
export function createRunnerLifecycle(options: {
  pool: Pool;
  stateRoot: string;
  filesRoot: string;
  launchEnvironment?: string;
  build: { version: string; revision: string | null };
  log: LocalRunnerLog;
  databaseReady(): Promise<void>;
}) {
  let process: LocalRunnerProcess | undefined;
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
    frozenSessions: async () => {
      await assertNoResidualWriters();
      return process ? process.frozenSessions() : 0;
    },
  };
  return {
    writers,
    connection: () => process?.runner,
    start(input: { command?: string[]; frozen: boolean; onReady(): void }) {
      const identity = runnerIdentities.builtIn();
      if (process || !identity) return;
      process = startLocalRunnerProcess({
        ...options,
        ...input,
        bindings: async () => {
          await options.databaseReady();
          return readLocalBindings(options.pool);
        },
        onReady: () => {
          void options.databaseReady().then(input.onReady);
        },
      });
    },
    async stop() {
      await process?.stop();
      process = undefined;
    },
  };
}
