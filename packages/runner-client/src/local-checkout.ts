import {
  displayPath,
  pathFromWire,
  operations,
  RunnerCallError,
  sessionFromWire,
  sessionToWire,
  samePlacement,
  type Placement,
  type CallName,
  type CallerChannel,
  type CallOptions,
  type OpenName,
  type OperationSpec,
  type Req,
  type Res,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import type { InProcessPorts } from "@dispatch/runner-protocol/in-process";
import { withSessionFiles, localSessionFiles } from "./session-files.js";
import { selectWorkspaceFromResolution } from "./checkout/workspace-selection.js";
import {
  recordedCheckoutDirectory,
  recordedDiffDirectory,
  type RecordedCheckout,
} from "./checkout/paths.js";

export {
  recordedCheckoutDirectory,
  recordedDiffDirectory,
} from "./checkout/paths.js";

/** Recorded controller metadata used only to reconcile the Local transport. */
export type CheckoutSession = {
  id: string;
  cwd: string;
  worktreePath: string | null;
  workspacePath: string | null;
  placement: Placement;
  worktreeBranch?: string | null;
  gitContext?: {
    worktreePath: string;
    isWorktree: boolean;
    repoRoot?: string;
  } | null;
  launchCwd?: string | null;
  repositorySource?: boolean;
};

type LocalCheckoutOptions = {
  agent: CheckoutSession | undefined;
  description: RunnerDescription;
  child?: Runner;
  /** Access afresh where the existing recovery path did; capture workload ports at construction. */
  ports(): InProcessPorts<Buffer>;
  origin: Placement;
  expandPath(path: string): string;
  invalidWorkspace(message: string): Error;
  /** The controller's update hold, including while its child reconnects. */
  isFrozen(): boolean;
};

/** Checkout reads the local runner child serves (T09). */
const CHILD_READS = new Set<CallName>([
  "checkout.access",
  "checkout.list",
  "checkout.preview",
  "checkout.index",
  "checkout.read",
  "checkout.stats",
  "checkout.diff",
  "checkout.changes",
  "checkout.image",
  "checkout.defaultFiles",
]);
type ChildRead =
  | "checkout.access"
  | "checkout.list"
  | "checkout.preview"
  | "checkout.index"
  | "checkout.read"
  | "checkout.stats"
  | "checkout.diff"
  | "checkout.changes"
  | "checkout.image"
  | "checkout.defaultFiles";

type Selector = "current" | "launch" | "moved";
type ChildBinding = { path: string; launch: string | null; moved: boolean };

/**
 * Each child's answers to `workspace.describe`, per connection epoch. Only
 * `workspace.select` changes a binding the child holds (import never
 * replaces one), and it goes through this adapter, which forgets the answer
 * around it; otherwise a found binding is kept until the child reconnects,
 * and not found is asked again. An answer that started before a select is
 * not kept.
 */
type BindingCache = {
  epoch: number;
  bindings: Map<string, ChildBinding>;
  selects: Map<string, number>;
};
const bound = new WeakMap<Runner, BindingCache>();

function bindingCache(child: Runner): BindingCache {
  let cache = bound.get(child);
  if (!cache || cache.epoch !== child.connection.epoch)
    bound.set(
      child,
      (cache = {
        epoch: child.connection.epoch,
        bindings: new Map(),
        selects: new Map(),
      })
    );
  return cache;
}

/** Forget a session's binding: a select is about to change it, or did. */
function forgetBinding(child: Runner, session: string) {
  const cache = bindingCache(child);
  cache.bindings.delete(session);
  cache.selects.set(session, (cache.selects.get(session) ?? 0) + 1);
}

/**
 * The child's binding for the session, asked once: a child that is down or
 * restarting throws `unavailable` at once instead of being waited for.
 */
async function childBinding(
  child: Runner,
  session: Req<"workspace.describe">["session"],
  options: CallOptions<"workspace.describe"> = once()
): Promise<ChildBinding | null> {
  const cache = bindingCache(child);
  const key = sessionToWire(session);
  const known = cache.bindings.get(key);
  if (known !== undefined) return known;
  const selects = cache.selects.get(key) ?? 0;
  try {
    const described = await child.call(
      "workspace.describe",
      { session },
      options
    );
    const binding = {
      path: displayPath(described.path),
      launch: described.checkoutRoot
        ? displayPath(described.checkoutRoot)
        : null,
      moved: described.moved,
    };
    if (bound.get(child) === cache && (cache.selects.get(key) ?? 0) === selects)
      cache.bindings.set(key, binding);
    return binding;
  } catch (error) {
    if (error instanceof RunnerCallError && error.code === "not_found")
      return null;
    throw error;
  }
}

/** Whether the child's binding names `directory` for `selector`. */
function names(binding: ChildBinding | null, selector: Selector, dir: string) {
  if (!binding) return false;
  if (selector === "launch") return binding.launch === dir;
  if (selector === "moved") return binding.moved && binding.path === dir;
  return binding.path === dir;
}

/**
 * The directory a command selector names for the agent row: the launch
 * checkout, the moved workspace (null when none is selected), or the
 * effective one (moved, else launch).
 */
function commandDirectory(agent: CheckoutSession, selector: Selector) {
  const launch = agent.worktreePath ?? agent.cwd;
  const moved = agent.workspacePath;
  if (selector === "launch") return launch;
  if (selector === "moved") return moved && moved !== launch ? moved : null;
  return moved ?? launch;
}

/**
 * One attempt at the child: the session neither waits for a child that is
 * down or restarting nor sends the call again. A local user gets main's
 * answer with main's latency, from the identical port here when needed.
 */
function once<O extends object>(options?: O): O & { wait: false } {
  return { ...(options as O), wait: false };
}

/**
 * A read the child is provably not running: never sent (`unavailable`), its
 * connection lost or closed mid-call (`unknown_outcome`: the child went), or
 * refused while frozen for an update (`fenced`). A read changes nothing, so
 * the identical port runs here.
 */
function readMissed(error: unknown) {
  return (
    error instanceof RunnerCallError &&
    (error.code === "unavailable" ||
      error.code === "unknown_outcome" ||
      error.code === "fenced")
  );
}

/**
 * A mutation the child never received: only then may it run here. An
 * uncertain reply (`unknown_outcome`), `fenced` and `not_found` are the
 * caller's answer.
 */
function neverSent(error: unknown) {
  return error instanceof RunnerCallError && error.code === "unavailable";
}

/**
 * The child's answer to one attempt, or null when `missed` says the child
 * did not answer and the caller should use the port here.
 */
async function fromChild<T>(
  attempt: () => Promise<T>,
  missed: (error: unknown) => boolean,
  signal?: AbortSignal
): Promise<{ value: T } | null> {
  try {
    return { value: await attempt() };
  } catch (error) {
    if (!missed(error)) throw error;
    signal?.throwIfAborted();
    return null;
  }
}

/**
 * A read sent to a connected child is waited for, as main's read is waited
 * for, until it answers, the connection is lost or closed, or the caller's
 * signal fires; it carries no transport deadline. A read is never run twice:
 * the port here answers only when the child is provably not running it
 * (never sent, connection gone, or fenced), never while the child may be.
 */
export function readAtChild<T>(
  send: (options: {
    signal?: AbortSignal;
    timeoutMs: null;
    wait: false;
  }) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  return send({ ...(signal && { signal }), timeoutMs: null, wait: false });
}

/** Rejects with `cancelled` as soon as the caller's signal fires. */
export function untilAborted<T>(
  work: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return work;
  const cancelled = () =>
    new RunnerCallError({ code: "cancelled", message: "Cancelled" });
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      work.catch(() => {});
      reject(cancelled());
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}

/** Local transport compatibility, including row reconciliation and outage recovery. */
export function createLocalCheckoutRunner({
  agent,
  description,
  child,
  ports,
  origin,
  expandPath: resolveTilde,
  invalidWorkspace,
  isFrozen,
}: LocalCheckoutOptions): Runner {
  function agentWorkspaceDir(
    row: RecordedCheckout & {
      placement?: Placement;
      baseBranch?: string | null;
    }
  ) {
    return samePlacement(row.placement ?? origin, origin)
      ? recordedCheckoutDirectory(row)
      : null;
  }
  function agentDiffPath(
    row: RecordedCheckout & {
      placement?: Placement;
      baseBranch?: string | null;
    }
  ) {
    return samePlacement(row.placement ?? origin, origin)
      ? recordedDiffDirectory(row)
      : null;
  }
  const {
    checkoutWorkload,
    githubWorkload,
    sessionFilesWorkload,
    workspaceWorkload,
  } = ports();
  /**
   * One attempt at the child, or null (use the port here) when there is no
   * child or `missed` says it did not answer. The attempt itself dials a
   * child that is not connected yet, so a restarted child is used again.
   */
  /**
   * A mutation made here only while the parent's update fence is down: a
   * frozen child refuses it with `fenced`, and so does this process while
   * that child is away (it comes back frozen). Reads are not fenced.
   */
  function mayWriteHere() {
    if (isFrozen())
      throw new RunnerCallError({
        code: "fenced",
        message: "The runner is frozen for an update",
      });
  }

  function attempt<T>(
    run: (child: Runner) => Promise<T>,
    missed: (error: unknown) => boolean,
    signal?: AbortSignal
  ): Promise<{ value: T } | null> {
    const runner = child;
    if (!runner) return Promise.resolve(null);
    return fromChild(() => run(runner), missed, signal);
  }
  /**
   * One read at the child (`readAtChild`): waited for while the child may
   * be running it; null (the port here answers) only when it provably is
   * not.
   */
  function readAttempt<T>(
    _op: CallName,
    _input: unknown,
    // The local session's own options (one attempt, no transport deadline),
    // built here only: opaque to the contract's call options.
    run: (child: Runner, options: never) => Promise<T>,
    options?: { signal?: AbortSignal }
  ): Promise<{ value: T } | null> {
    return attempt(
      (runner) =>
        readAtChild(
          (read) => run(runner, { ...options, ...read } as never),
          options?.signal
        ),
      readMissed,
      options?.signal
    );
  }

  /**
   * Whether the child holds this session's checkout at `directory`, asked
   * once. A child that cannot answer holds nothing for this call: a read
   * then runs here, and so does a mutation, which was never sent.
   */
  async function childHolds(
    session: Req<"workspace.describe">["session"],
    selector: Selector,
    directory: string,
    options?: { signal?: AbortSignal }
  ): Promise<boolean> {
    const asked = await readAttempt(
      "workspace.describe",
      { session },
      (child, read) => childBinding(child, session, read),
      options
    );
    return asked !== null && names(asked.value, selector, directory);
  }

  /**
   * A checkout read for the bound session: through the child when it holds
   * this session's checkout at the directory the agent row names, else in
   * process with the same workload. Every local launch is prepared and bound
   * by the child (T18), and every move is recorded by it (`workspace.select`,
   * T16), so the second case is temporary (R3) and covers only a session the
   * child holds no binding for (a row its import has not reached, or no
   * child), or a binding that disagrees with the row after a failed write.
   */
  async function read<K extends ChildRead>(
    op: K,
    input: Req<K>,
    options?: CallOptions<K>
  ): Promise<Res<K>> {
    const { target, ...request } = input as Req<ChildRead>;
    // A folder before any session exists: in the child when it is ready,
    // else, and when it dies mid-call, the same port in process (R3).
    if ("path" in target) {
      const answered = await readAttempt(
        op,
        input,
        (child, read) => child.call(op, input, read),
        options
      );
      if (answered) return answered.value;
      return checkoutWorkload.run(
        op,
        { directory: displayPath(target.path), request } as never,
        { signal: options?.signal }
      );
    }
    if (!("session" in target) || sessionToWire(target.session) !== agent?.id)
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid native checkout binding.",
      });
    if (
      op === "checkout.read" &&
      "mode" in request &&
      request.mode === "command-manifest"
    ) {
      const selector = target.checkout ?? "current";
      if (selector === "owned")
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid checkout command binding.",
        });
      const dir = commandDirectory(agent, selector);
      if (!dir) return null as Res<K>;
      if (await childHolds(target.session, selector, dir, options)) {
        const answered = await readAttempt(
          op,
          input,
          (child, read) => child.call(op, input, read),
          options
        );
        if (answered) return answered.value;
      }
      return checkoutWorkload.run(
        op,
        { directory: dir, selector, request } as never,
        { signal: options?.signal }
      );
    }
    // A file listing (`filesOnly`) is an inspection read, as on main.
    const views =
      op !== "checkout.read" &&
      op !== "checkout.changes" &&
      op !== "checkout.defaultFiles" &&
      !(op === "checkout.list" && (request as { filesOnly?: true }).filesOnly);
    const row = { baseBranch: null, ...agent };
    // The folder the agent was launched in: where main looks for its icon.
    const launched = target.checkout === "launch";
    const owned =
      (op === "checkout.read" || op === "checkout.access") &&
      target.checkout === "owned";
    const directory = owned
      ? (row.worktreePath ?? row.cwd)
      : launched
        ? (row.launchCwd ?? row.gitContext?.repoRoot ?? row.cwd)
        : op === "checkout.stats" ||
            op === "checkout.diff" ||
            op === "checkout.image"
          ? agentDiffPath(row)
          : agentWorkspaceDir(row);
    if (!directory) {
      if (op === "checkout.stats") return null as Res<K>;
      throw new RunnerCallError({
        code: "not_found",
        message: views
          ? "This agent has no workspace."
          : "The session checkout is unavailable.",
        details: { status: views ? 404 : 409, class: "agent" },
      });
    }
    const answered =
      (await childHolds(
        target.session,
        owned || launched ? "launch" : "current",
        directory,
        options
      )) &&
      (await readAttempt(
        op,
        input,
        (child, read) =>
          child.call(
            op,
            owned
              ? input
              : {
                  ...input,
                  target: {
                    session: target.session,
                    checkout: launched ? "launch" : "current",
                  },
                },
            read
          ),
        options
      ));
    if (answered) return answered.value;
    // The directory the child would read: the row's, which every move
    // (`workspace.select`) records.
    return checkoutWorkload.run(op, { directory, request } as never, {
      signal: options?.signal,
    });
  }

  /**
   * A file write in the bound session's current checkout, by the same rule
   * as reads: in the child when it holds that checkout at the directory the
   * agent row names, else in process with the same workload. It is sent
   * once: only a write the child never received is made here. A lost reply
   * is the caller's answer (`unknown_outcome`); a caller that repeats it by
   * hand gets `stale` from the digest guard if the first one landed.
   */
  async function write(
    input: Req<"checkout.write">,
    options?: CallOptions<"checkout.write">
  ): Promise<Res<"checkout.write">> {
    const { target, ...request } = input;
    if (!("session" in target) || sessionToWire(target.session) !== agent?.id)
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid native checkout binding.",
      });
    const directory = agentWorkspaceDir({ baseBranch: null, ...agent });
    if (!directory)
      throw new RunnerCallError({
        code: "not_found",
        message: "The session checkout is unavailable.",
        details: { status: 409, class: "agent" },
      });
    const answered =
      (await childHolds(target.session, "current", directory, options)) &&
      (await attempt(
        (child) =>
          child.call(
            "checkout.write",
            {
              ...input,
              target: { session: target.session, checkout: "current" },
            },
            once(options)
          ),
        neverSent,
        options?.signal
      ));
    if (answered) return answered.value;
    mayWriteHere();
    return checkoutWorkload.run(
      "checkout.write",
      { directory, request },
      { signal: options?.signal }
    );
  }

  /**
   * A command for the bound session, by the same rule as reads: in the
   * child when it holds the selected checkout at the directory the agent row
   * names, else in process with the same workload (R3: unbound sessions, as
   * for reads). Sent once: only a command the child never received runs
   * here. The child refuses it with `fenced` while frozen for an update.
   */
  async function exec(
    input: Req<"checkout.exec">,
    options?: CallOptions<"checkout.exec">
  ): Promise<Res<"checkout.exec">> {
    const { target, ...request } = input;
    if (!("session" in target) || sessionToWire(target.session) !== agent?.id)
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid native checkout command binding.",
      });
    const selector = target.checkout ?? "current";
    const directory = commandDirectory(agent, selector);
    if (!directory)
      throw new RunnerCallError({
        code: "not_found",
        message: "The moved checkout is no longer selected.",
      });
    const answered =
      (await childHolds(target.session, selector, directory, options)) &&
      (await attempt(
        // The child admits mutations through its fence before validating the
        // request. Its checkout handler also defaults a missing selector to current.
        (child) => child.call("checkout.exec", input, once(options)),
        neverSent,
        options?.signal
      ));
    if (answered) return answered.value;
    mayWriteHere();
    return checkoutWorkload.run(
      "checkout.exec",
      { directory, selector, request },
      { signal: options?.signal }
    );
  }

  async function gitContext(
    input: Req<"git.context">,
    options?: CallOptions<"git.context">
  ): Promise<Res<"git.context">> {
    const { target } = input;
    if (!("session" in target) || sessionToWire(target.session) !== agent?.id)
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid native checkout binding.",
      });
    const selector = target.checkout ?? "current";
    const directory =
      selector === "current" && !agent.workspacePath && !agent.worktreeBranch
        ? agent.cwd
        : commandDirectory(agent, selector);
    if (!directory)
      throw new RunnerCallError({
        code: "not_found",
        message: "The moved checkout is no longer selected.",
      });
    const answered =
      (await childHolds(target.session, selector, directory, options)) &&
      (await readAttempt(
        "git.context",
        input,
        (child, read) => child.call("git.context", input, read),
        options
      ));
    if (answered) return answered.value;
    const checkoutBranch =
      agent.worktreePath === directory &&
      (selector === "launch" ||
        (selector === "current" && !agent.workspacePath))
        ? (agent.worktreeBranch ?? undefined)
        : undefined;
    return checkoutWorkload.run(
      "git.context",
      { directory, request: {}, checkoutBranch },
      {
        signal: options?.signal,
      }
    );
  }

  function boundSession(target: {
    session: Req<"workspace.select">["session"];
  }) {
    if (sessionToWire(target.session) !== agent?.id)
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid native checkout binding.",
      });
    return agent;
  }

  /**
   * Move the session (`set_workspace`): the child validates the folder and
   * records it in its binding when it holds one; a session it holds no
   * binding for, or a move it never received, is checked in process by the
   * same rule (R3, as for reads) and stays served in process. Sent once.
   */
  async function select(
    input: Req<"workspace.select">,
    options?: CallOptions<"workspace.select">
  ): Promise<Res<"workspace.select">> {
    const session = boundSession(input);
    const key = sessionToWire(input.session);
    // A move the child never received (it is down, or never answered the
    // binding question) is checked here; one it may have recorded is not.
    const held = await readAttempt(
      "workspace.describe",
      { session: input.session },
      (child, read) => childBinding(child, input.session, read),
      options
    );
    if (child && held?.value) {
      forgetBinding(child, key);
      try {
        const answered = await fromChild(
          () => child.call("workspace.select", input, once(options)),
          neverSent,
          options?.signal
        );
        if (answered) return answered.value;
      } finally {
        forgetBinding(child, key);
      }
    }
    mayWriteHere();
    const home = session.worktreePath ?? session.cwd;
    const selected = input.path
      ? await selectWorkspaceFromResolution(
          home,
          displayPath(input.path),
          workspaceWorkload.resolvePath,
          invalidWorkspace
        )
      : { path: home, moved: false, repoRoot: null };
    return {
      path: pathFromWire(selected.path),
      moved: selected.moved,
      origin: null,
      repositoryRoot: selected.repoRoot
        ? pathFromWire(selected.repoRoot)
        : null,
      checkoutRoot: pathFromWire(home),
    };
  }

  /**
   * A launch folder (`path.resolve`): in the child when it is ready, else,
   * and when it dies mid-call, the same port in process (R3, as for reads).
   */
  async function resolvePath(
    input: Req<"path.resolve">,
    options?: CallOptions<"path.resolve">
  ): Promise<Res<"path.resolve">> {
    const answered = await readAttempt(
      "path.resolve",
      input,
      (child, read) => child.call("path.resolve", input, read),
      options
    );
    if (answered) return answered.value;
    const { path: requested, ...rest } = input;
    if (rest.automatic) return ports().launchProbes.inspect(requested);
    return workspaceWorkload.resolvePath(requested, rest);
  }

  /** Folder branch reads use the child, or the same workload if it cannot answer. */
  async function branches(
    input: Req<"git.branches">,
    options?: CallOptions<"git.branches">
  ): Promise<Res<"git.branches">> {
    if ("repository" in input.target) {
      if (!child)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The local runner is unavailable",
        });
      return child.call("git.branches", input, options);
    }
    if (!("path" in input.target))
      throw new RunnerCallError({
        code: "unsupported",
        message: "Branches are read for a path.",
      });
    const directory = resolveTilde(displayPath(input.target.path));
    const request = { target: { path: pathFromWire(directory) } };
    const answered = await readAttempt(
      "git.branches",
      request,
      (child, read) => child.call("git.branches", request, read),
      options
    );
    if (answered) return answered.value;
    return checkoutWorkload.run(
      "git.branches",
      { directory, request: {} },
      { signal: options?.signal }
    );
  }

  /** Read the selected checkout's default through its child, with Local's read fallback. */
  async function defaultBranch(
    input: Req<"git.defaultBranch">,
    options?: CallOptions<"git.defaultBranch">
  ): Promise<Res<"git.defaultBranch">> {
    const { target } = input;
    if ("repository" in target) {
      if (!child)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The local runner is unavailable",
        });
      return child.call("git.defaultBranch", input, options);
    }
    let directory: string;
    let atChild = true;
    if ("path" in target) directory = displayPath(target.path);
    else {
      if (sessionToWire(target.session) !== agent?.id)
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid native checkout binding.",
        });
      const selector = target.checkout ?? "current";
      const selected = commandDirectory(agent, selector);
      if (!selected)
        throw new RunnerCallError({
          code: "not_found",
          message: "The session checkout is unavailable.",
        });
      directory = selected;
      atChild = await childHolds(target.session, selector, directory, options);
    }
    const answered =
      atChild &&
      (await readAttempt(
        "git.defaultBranch",
        input,
        (child, read) => child.call("git.defaultBranch", input, read),
        options
      ));
    if (answered) return answered.value;
    return checkoutWorkload.run(
      "git.defaultBranch",
      { directory, request: {} },
      { signal: options?.signal }
    );
  }

  /**
   * GitHub reads (status, merge-risk details and diff) as the user's own
   * `gh`: in the child when it
   * serves, else in process with the same port (R3, as for reads). A child
   * that dies or restarts during the call is the same as one not ready: the
   * read runs in process, so a local user never sees the transport. A gh
   * failure the child answered with is the read's answer.
   */
  async function github<
    K extends
      | "github.pr.head"
      | "github.pr.status"
      | "github.pr.details"
      | "github.pr.diff",
  >(op: K, input: Req<K>, options?: CallOptions<K>): Promise<Res<K>> {
    const answered = await readAttempt(
      op,
      input,
      (child, read) => child.call(op, input, read),
      options
    );
    if (answered) return answered.value;
    const port = { signal: options?.signal };
    if (op === "github.pr.head")
      return githubWorkload.pullRequestHead(
        input as Req<"github.pr.head">
      ) as Promise<Res<K>>;
    if (op === "github.pr.details")
      return githubWorkload.pullRequestDetails(
        input as Req<"github.pr.details">
      ) as Promise<Res<K>>;
    if (op === "github.pr.diff")
      return githubWorkload.pullRequestDiff(
        input as Req<"github.pr.diff">
      ) as Promise<Res<K>>;
    return githubWorkload.pullRequestStatus(
      input as Req<"github.pr.status">,
      port
    ) as Promise<Res<K>>;
  }

  /**
   * The Files pane's watch, by the same rule as reads: in the child when it
   * holds this session's checkout at the directory the agent row names,
   * else in process with the same workload (R3, as for reads).
   */
  async function watch(
    input: Req<"checkout.watch">,
    options?: CallOptions<"checkout.watch">
  ): Promise<{
    info: Res<"checkout.watch">;
    channel: CallerChannel<"checkout.watch">;
  }> {
    const { target } = input;
    if (!("session" in target) || sessionToWire(target.session) !== agent?.id)
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid native checkout binding.",
      });
    const directory = agentWorkspaceDir({ baseBranch: null, ...agent });
    if (!directory)
      throw new RunnerCallError({
        code: "not_found",
        message: "This agent has no workspace.",
      });
    // A watch the child cannot open runs here, as main watches, for the
    // life of this subscription: a child that comes back later does not
    // take it over, so no pulse is doubled or dropped.
    const opened =
      (await childHolds(target.session, "current", directory, options)) &&
      (await attempt(
        (child) =>
          child.open(
            "checkout.watch",
            { target: { session: target.session, checkout: "current" } },
            once(options)
          ),
        // Opening takes no per-call deadline: a `timeout` here can only be
        // the transport's, never a workload's answer, so it is missed too.
        (error) =>
          readMissed(error) ||
          (error instanceof RunnerCallError && error.code === "timeout"),
        options?.signal
      ));
    if (opened) return opened.value;
    return { info: {}, channel: pulses(directory, ports().checkoutWorkload) };
  }

  const runner: Runner = {
    describe: () => description,
    connection: child?.connection ?? {
      state: "unavailable",
      epoch: 0,
      onChange: () => () => {},
    },
    async call<K extends CallName>(
      op: K,
      input: Req<K>,
      options?: CallOptions<K>
    ): Promise<Res<K>> {
      if (op === "runner.describe") return description as Res<K>;
      if (
        ("target" in input &&
          input.target &&
          typeof input.target === "object" &&
          "repository" in input.target) ||
        op === "runner.health" ||
        op === "github.account" ||
        op === "github.login.start" ||
        op === "github.login.cancel" ||
        op === "github.logout" ||
        op === "github.branches" ||
        op === "github.repositories" ||
        op === "workspace.prepare" ||
        op === "workspace.resume" ||
        op === "workspace.observe" ||
        op === "workspace.release" ||
        op === "session.retire" ||
        op === "session.discard"
      ) {
        if (!child)
          throw new RunnerCallError({
            code: "unavailable",
            message: "The local runner is unavailable",
          });
        if (
          op === "workspace.release" ||
          op === "session.retire" ||
          op === "session.discard"
        )
          mayWriteHere();
        const archiveOperation =
          op === "workspace.observe" ||
          op === "workspace.release" ||
          op === "session.retire" ||
          op === "session.discard";
        return child.call(
          op,
          input,
          archiveOperation ? once(options) : options
        );
      }
      if (CHILD_READS.has(op))
        return read(
          op as ChildRead,
          input as Req<ChildRead>,
          options as CallOptions<ChildRead>
        ) as Promise<Res<K>>;
      if (op === "checkout.write")
        return write(
          input as Req<"checkout.write">,
          options as CallOptions<"checkout.write">
        ) as Promise<Res<K>>;
      if (op === "git.context")
        return gitContext(input as Req<"git.context">, options) as Promise<
          Res<K>
        >;
      if (op === "workspace.select")
        return select(
          input as Req<"workspace.select">,
          options as CallOptions<"workspace.select">
        ) as Promise<Res<K>>;
      if (op === "git.roots") {
        const request = input as Req<"git.roots">;
        const target = request.target;
        let directory: string | null;
        if ("path" in target) directory = displayPath(target.path);
        else if (
          "session" in target &&
          sessionToWire(target.session) === agent?.id
        )
          directory = commandDirectory(agent, target.checkout ?? "current");
        else
          throw new RunnerCallError({
            code: "invalid",
            message: "Invalid native checkout binding.",
          });
        if (directory === null)
          throw new RunnerCallError({
            code: "not_found",
            message: "The session checkout is unavailable.",
          });
        // One attempt, by the rule for every read: for a session, only
        // when the child holds that checkout at the row's directory.
        const answered =
          (!("session" in target) ||
            (await childHolds(
              target.session,
              target.checkout ?? "current",
              directory,
              options
            ))) &&
          (await readAttempt(
            "git.roots",
            request,
            (child, read) => child.call("git.roots", request, read),
            options
          ));
        if (answered) return answered.value as Res<K>;
        return checkoutWorkload.run(
          "git.roots",
          {
            directory,
            request:
              request.checkoutOnly === true ? { checkoutOnly: true } : {},
          },
          { signal: options?.signal }
        ) as Promise<Res<K>>;
      }
      if (op === "git.origin") {
        const request = input as Req<"git.origin">;
        const answered = await readAttempt(
          "git.origin",
          request,
          (child, read) => child.call("git.origin", request, read),
          options
        );
        if (answered) return answered.value as Res<K>;
        return checkoutWorkload.run(
          "git.origin",
          { directory: request.path, request },
          { signal: options?.signal }
        ) as Promise<Res<K>>;
      }
      if (op === "path.complete" || op === "git.remoteHeads") {
        const answered = await readAttempt(
          op,
          input,
          (child, read) => child.call(op, input, read),
          options
        );
        if (answered) return answered.value;
        const { launchProbes } = ports();
        return (
          op === "path.complete"
            ? launchProbes.complete(input as Req<"path.complete">)
            : launchProbes.remoteHeads(input as Req<"git.remoteHeads">)
        ) as Promise<Res<K>>;
      }
      if (op === "path.resolve")
        return resolvePath(
          input as Req<"path.resolve">,
          options as CallOptions<"path.resolve">
        ) as Promise<Res<K>>;
      if (op === "git.branches")
        return branches(
          input as Req<"git.branches">,
          options as CallOptions<"git.branches">
        ) as Promise<Res<K>>;
      if (op === "git.defaultBranch")
        return defaultBranch(
          input as Req<"git.defaultBranch">,
          options as CallOptions<"git.defaultBranch">
        ) as Promise<Res<K>>;
      if (op === "checkout.exec")
        return exec(
          input as Req<"checkout.exec">,
          options as CallOptions<"checkout.exec">
        ) as Promise<Res<K>>;
      if (
        op === "github.pr.head" ||
        op === "github.pr.status" ||
        op === "github.pr.details" ||
        op === "github.pr.diff"
      )
        return github(
          op as "github.pr.status",
          input as Req<"github.pr.status">,
          options as CallOptions<"github.pr.status">
        ) as Promise<Res<K>>;
      throw new RunnerCallError({
        code: "unsupported",
        message: `Unsupported operation: ${op}`,
      });
    },
    async open<K extends OpenName>(
      op: K,
      input: Req<K>,
      options?: CallOptions<K>
    ): Promise<{ info: Res<K>; channel: CallerChannel<K> }> {
      if (op === "terminal.open") {
        const target = (input as Req<"terminal.open">).target;
        if ("session" in target) {
          if (!agent || sessionToWire(target.session) !== agent.id)
            throw new RunnerCallError({
              code: "invalid",
              message: "Invalid checkout binding.",
            });
          // Row-to-binding adoption remains an A3 concern. Preserve the same
          // cwd for sessions which have not yet been imported by the child.
          input = {
            ...input,
            target: {
              path: pathFromWire(
                agent.workspacePath ?? agent.worktreePath ?? agent.cwd
              ),
            },
          };
        }
        if (!child)
          throw new RunnerCallError({
            code: "unavailable",
            message: "The session runner is unavailable.",
          });
        return child.open(op, input, options);
      }
      if (op !== "checkout.watch")
        throw new RunnerCallError({
          code: "unsupported",
          message: `Unsupported operation: ${op}`,
        });
      return watch(
        input as Req<"checkout.watch">,
        options as CallOptions<"checkout.watch">
      ) as Promise<{ info: Res<K>; channel: CallerChannel<K> }>;
    },
  };
  return withSessionFiles(
    runner,
    agent?.id,
    localSessionFiles({
      peer: child,
      async bound(session, signal) {
        const held = await readAttempt(
          "workspace.describe",
          { session },
          (child, read) => childBinding(child, session, read),
          { signal }
        );
        return !!held?.value;
      },
      fallback: sessionFilesWorkload,
      mayWrite: mayWriteHere,
    })
  );
}

/** An in-process watch as the caller's end of a `checkout.watch` channel. */
function pulses(
  directory: string,
  workload: InProcessPorts<Buffer>["checkoutWorkload"]
): CallerChannel<"checkout.watch"> {
  const data = new Set<(pulse: Uint8Array) => void>();
  const closes = new Set<(error?: undefined) => void>();
  let open = true;
  const end = () => {
    if (!open) return;
    open = false;
    stop();
    for (const listener of closes) listener();
  };
  const stop = workload.watch(
    directory,
    () => {
      if (open) for (const listener of data) listener(PULSE);
    },
    end
  );
  return {
    write() {},
    onData(listener) {
      data.add(listener);
      return () => data.delete(listener);
    },
    onClose(listener) {
      closes.add(listener);
      return () => closes.delete(listener);
    },
    close: end,
  };
}
const PULSE = new Uint8Array([0x31]);
