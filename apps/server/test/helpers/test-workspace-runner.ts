/** Manager policy uses the shared typed fake; filesystem/Git fixture data is read in-process. */
import { afterEach } from "vitest";
import {
  managerMemoryRunner,
  type ManagerMemoryState,
} from "./manager-memory-runner.js";
import type { CheckoutDirectory } from "@dispatch/runner-host";
import {
  operationOutcome,
  displayPath,
  pathFromWire,
  type CallName,
  type CallOptions,
  type CallResult,
  type Req,
  type Res,
  type Runner,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";
import type { CheckoutState } from "@dispatch/runner-protocol";
import type { AgentManager } from "./agent-manager.js";
const memoryStates = new Map<string, ManagerMemoryState>();
const preparationReceipts = new Map<
  string,
  Map<string, Res<"workspace.prepare">>
>();
afterEach(() => {
  preparationReceipts.clear();
  memoryStates.clear();
});
export type ManagerWorkspaceFixtureOptions = {
  recordedArchiveFixture?: boolean;
  prepareWorktree?(
    request: Req<"workspace.prepare">
  ): Promise<Res<"workspace.prepare">>;
  observeCheckout?(directory: string): Promise<CheckoutState | null>;
  releaseCheckout?(
    request: Req<"workspace.release">
  ): Promise<Res<"workspace.release">>;
};
export function withTestWorkspaceRunner(
  Manager: typeof AgentManager,
  fixtureOptions: ManagerWorkspaceFixtureOptions = {}
) {
  return class extends Manager {
    constructor(
      ...[pool, log, config, options]: ConstructorParameters<typeof Manager>
    ) {
      super(pool, log, config, options);
      let prepared = preparationReceipts.get(config.agentStateRoot);
      if (!prepared)
        preparationReceipts.set(config.agentStateRoot, (prepared = new Map()));
      let memoryState = memoryStates.get(config.agentStateRoot);
      if (!memoryState)
        memoryStates.set(
          config.agentStateRoot,
          (memoryState = { retired: new Set(), launches: new Map() })
        );
      const memory = managerMemoryRunner(pool, prepared, memoryState);
      const runner = {
        ...memory.session,
        async call<K extends CallName>(
          op: K,
          request: Req<K>,
          opts?: CallOptions<K>
        ): Promise<CallResult<K>> {
          if (
            fixtureOptions.recordedArchiveFixture &&
            (op === "workspace.observe" || op === "workspace.release")
          ) {
            return operationOutcome(op, async () => {
              const id = String((request as Req<"workspace.observe">).session);
              const { rows } = await pool.query<{
                id: string;
                cwd: string;
                worktree_path: string | null;
                worktree_branch: string | null;
              }>(
                "SELECT id,cwd,worktree_path,worktree_branch FROM agents WHERE id=$1",
                [id]
              );
              const row = rows[0];
              if (op === "workspace.release") {
                if (!row?.worktree_path) return { removed: true } as Res<K>;
                if (!fixtureOptions.releaseCheckout)
                  throw new Error(
                    "Declare the runner's release observation in this app fixture"
                  );
                return (await fixtureOptions.releaseCheckout(
                  request as Req<"workspace.release">
                )) as Res<K>;
              }
              const owner = row?.worktree_path
                ? row
                : (
                    await pool.query<typeof row>(
                      "SELECT id,cwd,worktree_path,worktree_branch FROM agents WHERE worktree_path=$1 AND (deleted_at IS NULL OR runner_cleanup_pending) ORDER BY id LIMIT 1",
                      [row?.cwd]
                    )
                  ).rows[0];
              const borrowers = owner?.worktree_path
                ? (
                    await pool.query<{ id: string }>(
                      `SELECT id FROM agents WHERE id <> $1 AND deleted_at IS NULL AND (cwd=$2 OR workspace_path=$2 OR worktree_path=$2) AND (worktree_path IS NOT NULL OR workspace_path=$2 OR NOT COALESCE(runner_preparation->'source' ? 'directory',false)) ORDER BY id`,
                      [owner.id, owner.worktree_path]
                    )
                  ).rows.map((r) => r.id)
                : [];
              if (
                owner?.worktree_path &&
                !(request as Req<"workspace.observe">).policy &&
                !fixtureOptions.observeCheckout
              )
                throw new Error(
                  "Declare the runner's checkout observation in this app fixture"
                );
              return {
                ownership: !owner?.worktree_path
                  ? "external"
                  : owner.id === id
                    ? "owned"
                    : "borrowed",
                owner: owner?.worktree_path ? owner.id : null,
                borrowers,
                checkout:
                  owner?.worktree_path &&
                  !(request as Req<"workspace.observe">).policy
                    ? await fixtureOptions.observeCheckout!(owner.worktree_path)
                    : null,
              } as Res<K>;
            }) as Promise<CallResult<K>>;
          }
          if (op === "git.defaultBranch")
            return { branch: "main", currentBranch: "main" } as CallResult<K>;
          if (op === "workspace.prepare") {
            const input = request as Req<"workspace.prepare">;
            if (input.worktree && fixtureOptions.prepareWorktree) {
              return operationOutcome(op, async () => {
                opts?.onEvent?.({ phase: "workspace" } as never);
                const observation =
                  await fixtureOptions.prepareWorktree!(input);
                memory.state.retired.delete(String(input.session));
                memory.state.launches.set(
                  String(input.session),
                  displayPath(observation.path)
                );
                const result = {
                  git: await memory.context(displayPath(observation.path)),
                  ...observation,
                };
                prepared.set(String(input.session), result);
                return result as Res<K>;
              }) as Promise<CallResult<K>>;
            }
            const peer = memory.runner;
            return peer.call(
              op,
              { ...input, installDependencies: false } as Req<K>,
              opts
            );
          }
          if (
            (op === "workspace.resume" || op === "workspace.describe") &&
            prepared.has(String((request as Req<"workspace.resume">).session))
          ) {
            return operationOutcome(
              op,
              async () =>
                prepared.get(
                  String((request as Req<"workspace.resume">).session)
                )! as Res<K>
            ) as Promise<CallResult<K>>;
          }
          const peer = memory.runner;
          // A failed preparation can leave an app row with no runner binding. This
          // fixture imports that row through the public preparation operation.
          if (op === "workspace.select") {
            const session = (request as Req<"workspace.select">).session;
            try {
              await peer.call("workspace.describe", { session });
            } catch (error) {
              if (
                !(error instanceof RunnerCallError) ||
                error.code !== "not_found"
              )
                throw error;
              const { rows } = await pool.query<{ cwd: string }>(
                "SELECT cwd FROM agents WHERE id=$1",
                [String(session)]
              );
              if (!rows[0]?.cwd) throw error;
              await peer.call("workspace.prepare", {
                session,
                source: { directory: pathFromWire(rows[0].cwd) },
                copyIgnored: [],
                installDependencies: false,
              });
            }
          }
          const result = await peer.call(op, request, opts);
          if (
            op === "session.retire" &&
            !(request as Req<"session.retire">).checkoutPending
          )
            prepared.delete(String((request as Req<"session.retire">).session));
          return result;
        },
      } as Runner;
      this.attachLocalRunner(() => runner);
      // App unit-test composition replaces its own directory, keeping the fully
      // normalized public Runner result. Wrapping that result in another local
      // file carrier would decode its already-materialized blob a second time.
      const wrap = (directory: CheckoutDirectory): CheckoutDirectory => ({
        ...directory,
        bind: (agent) => wrap(directory.bind(agent)),
        for: (selected) => {
          const peer = directory.for(selected);
          if (this.localRunnerChild() !== runner || !peer.describe().builtIn)
            return peer;
          return {
            ...peer,
            connection: runner.connection,
            call: runner.call.bind(runner),
            open: runner.open.bind(runner),
          };
        },
      });
      Object.assign(this, { directory: wrap(this.checkoutReadRunners()) });
    }
  };
}
