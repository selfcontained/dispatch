import {
  UNOBSERVED_STATE,
  type CheckoutObservation,
} from "@dispatch/runner-protocol";
import type { Pool } from "pg";
import {
  displayPath,
  sessionFromWire,
  type Placement,
  type Res,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import {
  checkoutRunners,
  type CheckoutCommandRunners,
  type RunnerComposition,
} from "../runners/directory.js";
import type { RemoteRunnerService } from "./remote/service.js";
import type { AgentRecord, WorktreeCleanupMode } from "./types.js";

export type ArchiveCheckoutAgent = Pick<
  AgentRecord,
  "id" | "cwd" | "worktreePath" | "baseBranch" | "worktreeBranch"
> &
  Partial<RepositoryArchiveState>;

type RepositoryArchiveState = {
  repositorySource: boolean;
  preparationPending: boolean;
  repositoryBranchCreated: boolean;
};

/** A row's session on the agent's runner, through the directory. */
export function archiveRunner(
  runners: Pick<CheckoutCommandRunners, "child" | "remote">,
  row: ArchiveCheckoutAgent,
  placement: Placement
): Runner & Pick<RunnerComposition, "archive" | "cleanupBudgetMs"> {
  const { directory } = checkoutRunners(runners, {
    ...row,
    workspacePath: null,
    placement,
  });
  return directory.for(placement);
}

/** Repository-owned checkouts keep release retryable, including interrupted preparation. */
export async function withRepositorySource<T extends ArchiveCheckoutAgent>(
  pool: Pool,
  agent: T
): Promise<T & RepositoryArchiveState> {
  const result = await pool.query<RepositoryArchiveState>(
    `SELECT COALESCE((runner_preparation->'source' ? 'repository') OR (runner_preparation->'source' ? 'session'), false) AS "repositorySource",
            COALESCE(runner_preparation->'pending' = 'true'::jsonb, false) AS "preparationPending",
            COALESCE(runner_preparation #>> '{source,checkout,kind}' = 'new', false) AS "repositoryBranchCreated"
       FROM agents WHERE id = $1`,
    [agent.id]
  );
  return {
    ...agent,
    repositorySource: result.rows[0]?.repositorySource ?? false,
    preparationPending: result.rows[0]?.preparationPending ?? false,
    repositoryBranchCreated: result.rows[0]?.repositoryBranchCreated ?? false,
  };
}

/** The contract's observation in the archive's terms. */
export function archiveObservation(
  observed: Res<"workspace.observe">
): CheckoutObservation {
  return {
    ...observed,
    checkout: observed.checkout && {
      ...observed.checkout,
      path: displayPath(observed.checkout.path),
    },
  };
}

/**
 * The status read before archive, on the agent's runner, by the borrower
 * rule the composition gives that runner.
 */
export async function observeArchiveCheckout(
  pool: Pool,
  agent: ArchiveCheckoutAgent & Pick<AgentRecord, "placement">,
  remote?: RemoteRunnerService,
  child?: () => Runner | undefined
): Promise<CheckoutObservation> {
  return borrowerAsMain(
    await observeOnRunner(
      pool,
      await withRepositorySource(pool, agent),
      remote,
      child
    )
  );
}

/**
 * Main's answer for a borrower on every runner: a row that borrows another
 * session's checkout has no worktree of its own to report (347eb0c3 reported
 * the owner's; reverted). It stays `borrowed`, with its borrowers; what the
 * runner observed is unchanged.
 */
function borrowerAsMain(observed: CheckoutObservation): CheckoutObservation {
  return observed.ownership === "borrowed"
    ? { ...observed, checkout: null }
    : observed;
}

async function observeOnRunner(
  pool: Pool,
  agent: ArchiveCheckoutAgent & Pick<AgentRecord, "placement">,
  remote?: RemoteRunnerService,
  child?: () => Runner | undefined
): Promise<CheckoutObservation> {
  const runner = archiveRunner({ child, remote }, agent, agent.placement);
  return archiveObservation(
    await runner.call("workspace.observe", {
      session: sessionFromWire(agent.id),
    })
  );
}

export async function rememberArchiveCheckoutState(
  pool: Pool,
  id: string,
  state: string
) {
  await pool.query(
    "UPDATE agents SET archive_checkout_state = $2 WHERE id = $1",
    [id, state]
  );
}

export function authorizesArchiveRelease(
  mode: WorktreeCleanupMode,
  checkout: CheckoutObservation["checkout"]
): boolean {
  return (
    mode !== "keep" &&
    !(
      mode === "auto" &&
      checkout &&
      (checkout.unmerged || checkout.uncommittedFiles.length)
    )
  );
}

/** The snapshot to release, or null when the archive should keep the checkout. */
export function archiveReleaseState(
  mode: WorktreeCleanupMode,
  checkout: CheckoutObservation["checkout"]
): string | null {
  if (!authorizesArchiveRelease(mode, checkout)) return null;
  return checkout?.stateId ?? UNOBSERVED_STATE;
}

/** A kept checkout that never bound is still located by its preparation receipt. */
export function retainsPreparationLocator(
  agent: ArchiveCheckoutAgent,
  outcome: { kind: string }
): boolean {
  return (
    outcome.kind === "kept" &&
    Boolean(
      agent.repositorySource && agent.preparationPending && !agent.worktreePath
    )
  );
}
