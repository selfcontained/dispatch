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
  const writers: RunnerWriterFence = {
    activity: async () => (process ? process.activity() : "idle"),
    freeze: async () => {
      await process?.freeze();
    },
    thaw: async () => {
      await process?.thaw();
    },
    frozenSessions: async () => (process ? process.frozenSessions() : 0),
  };
  return {
    writers,
    connection: () => process?.runner,
    start(input: { command?: string[]; frozen: boolean; onReady(): void }) {
      const identity = runnerIdentities.builtIn();
      if (process || !identity || !identity.enabled || identity.revoked) return;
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
