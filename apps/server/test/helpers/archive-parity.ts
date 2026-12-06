import {
  pathFromWire,
  sessionFromWire,
  RunnerCallError,
  type Runner,
  type Res,
} from "@dispatch/runner-protocol/contract";
import { vi } from "vitest";
import { fakeRunner } from "./fake-runner.js";
import { createInertRuntime } from "../../src/agents/runtime.js";
import {
  controllerPlacement,
  placementForRunner,
} from "./runner-host-public.js";
import type { ArchiveDeps } from "./archive.js";
import type {
  AgentRecord,
  WorktreeCleanupMode,
} from "../../src/agents/types.js";
export type Kind = "Local folder" | "Local repository" | "runner";
/** App archive routes receive explicit runner facts. Native Git release lives in archive-checkout.native.test.ts. */
export async function archiveParityHarness() {
  let next = 0;
  const fixtures: ReturnType<typeof fakeRunner>[] = [];
  return {
    async close() {
      for (const fixture of fixtures) fixture.close();
    },
    async fixture(kind: Kind, existingBranch = false) {
      const id = `agt_parity${++next}`,
        session = sessionFromWire(id),
        dir = `/fixture/archive/${id}`,
        branch = existingBranch ? "user/existing" : `parity/case${next}`;
      const fake = fakeRunner({ now: () => 0 });
      fixtures.push(fake);
      const runner = fake.runner;
      const state = {
        checkoutExists: true,
        branchExists: true,
        retired: false,
      };
      const observation: Res<"workspace.observe"> = {
        ownership: "owned",
        owner: id,
        borrowers: [],
        checkout: {
          path: pathFromWire(dir),
          branch,
          stateId: "a".repeat(64),
          unmerged: false,
          changedFiles: [],
          uncommittedFiles: [],
        },
      };
      fake.on("workspace.observe", async () => observation);
      fake.on("workspace.release", async (input) => {
        state.checkoutExists = false;
        if (input.deleteBranch) state.branchExists = false;
        return { removed: true };
      });
      fake.on("session.retire", async (input) => {
        if (input.session === session && input.checkoutPending !== true)
          state.retired = true;
        return {};
      });
      fake.on("session.stop", async () => ({}));
      fake.on("checkout.read", async () => null);
      fake.on("workspace.describe", async (input) => {
        if (input.session !== session || state.retired)
          throw new RunnerCallError({
            code: "not_found",
            message: "Retired fixture binding",
          });
        return { path: pathFromWire(dir), moved: false, origin: null };
      });
      const remote = {
        connectionEpoch: () => 1,
        call: async (
          _id: string,
          op: Parameters<Runner["call"]>[0],
          input: never
        ) => runner.call(op, input),
      };
      const agent = {
        id,
        name: id,
        type: "codex",
        status: "stopped",
        placement:
          kind === "runner"
            ? placementForRunner("parity-runner")
            : controllerPlacement(),
        cwd: dir,
        worktreePath: dir,
        worktreeBranch: branch,
        baseBranch: existingBranch ? branch : "main",
        workspacePath: null,
        launchCwd: dir,
        archivePhase: null,
        archiveCleanupMode: "auto",
        lastError: null,
      } as AgentRecord;
      let deleted = false,
        pending = false;
      const pool = {
        query: vi.fn(async (sql: string, values: unknown[] = []) => {
          if (sql.includes('AS "repositorySource"'))
            return {
              rows: [
                {
                  repositorySource: kind !== "Local folder",
                  preparationPending: false,
                  repositoryBranchCreated: !existingBranch,
                },
              ],
              rowCount: 1,
            };
          if (sql.includes("SET status = 'archiving'")) {
            agent.status = "archiving";
            agent.archiveCleanupMode = values[1] as WorktreeCleanupMode;
            return { rows: [{ id }], rowCount: 1 };
          }
          if (sql.includes("SET archive_cleanup_mode = 'keep'"))
            agent.archiveCleanupMode = "keep";
          if (sql.includes("SET deleted_at = NOW()")) {
            deleted = true;
            pending = values[1] === true;
          }
          return { rows: [], rowCount: 0 };
        }),
      };
      const errors: unknown[] = [];
      const deps = {
        pool,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        runtime: {
          ...createInertRuntime(),
          stop: async () => {
            await runner.call("session.stop", { session, force: true });
          },
          clearDeliveryState: async () => {},
        },
        ...(kind === "runner"
          ? { remote }
          : { localRunnerChild: () => runner }),
        diffStatsRefresher: null,
        getAgent: async () => agent,
        getRequiredAgent: async () => agent,
        setAgentStatus: async (_id: string, status: AgentRecord["status"]) => {
          agent.status = status;
        },
        beginStopStream: () => {},
        settleStream: async () => 0,
        setArchivePhase: async (
          _id: string,
          phase: AgentRecord["archivePhase"]
        ) => {
          agent.archivePhase = phase;
        },
      } as unknown as ArchiveDeps;
      return {
        kind,
        id,
        session,
        branch,
        dir,
        agent,
        deps,
        runner,
        errors,
        state,
        calls: fake.calls,
        setState(value: "clean" | "uncommitted" | "unmerged") {
          observation.checkout!.unmerged = value === "unmerged";
          observation.checkout!.uncommittedFiles =
            value === "uncommitted" ? ["draft.txt"] : [];
        },
        callbacks: {
          onPhaseChange() {},
          onComplete() {},
          onError: (error: unknown) => errors.push(error),
        },
        deleted: () => deleted,
        pending: () => pending,
        async retired() {
          try {
            await runner.call("workspace.describe", { session });
            return false;
          } catch (error) {
            if (error instanceof RunnerCallError && error.code === "not_found")
              return true;
            throw error;
          }
        },
        async cleanup() {
          fake.close();
        },
      };
    },
  };
}
