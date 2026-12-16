import { validateLocalMcpPaths } from "../../../local/mcp-launch.js";
import { LINUX } from "@dispatch/runner-protocol/distribution";
import type { CheckoutCommand } from "@dispatch/runner-protocol";
import { randomUUID } from "node:crypto";
import { closeSync, readFileSync, constants, type Stats } from "node:fs";
import {
  chmod,
  chown,
  lchown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { BuildIdentity } from "@dispatch/runner-protocol/build-identity";
import {
  prepareHostLaunch,
  writeHostLaunch,
} from "@dispatch/runner/host/host-env";
import {
  HOST_FILES,
  hostFile,
  type HostLaunch,
} from "@dispatch/runner-client/host-framing";
import {
  displayPath,
  RunnerCallError,
  sessionFromWire,
  sessionToWire,
  type SessionHandle,
  type Req,
  type Res,
  pathFromWire,
} from "@dispatch/runner-protocol/contract";
import { probeGitContext } from "../../shared/git/git-context.js";
import type { CommandRunner } from "../../shared/lib/run-command.js";
import {
  isOpaqueId,
  isUpdateAttemptId,
  isCheckoutPath,
  isSessionFileName,
  type SessionCheckout,
  type CheckoutObservation,
  observeBoundCheckout,
  repositoryUrl,
  type CheckoutState,
  type RemoteLaunch,
  type RunnerRepository,
  type RunnerEngine,
} from "@dispatch/runner-protocol";
import { isRunnerEngine } from "@dispatch/runner-protocol/engine-management";
import {
  classifySessionIdentity,
  createSessionProcesses,
  openHostSocket,
  parseSessionIdentity,
  type RecordedSessionIdentity,
  type CurrentSessionIdentity,
  type SessionIdentity,
  type SessionProcesses,
} from "./session-processes.js";
import {
  missingPath,
  prepareScratchSession,
  RunnerRepositories,
  type WorkloadCommand,
} from "./session-storage.js";

import {
  requiresQuiescence,
  runnerHandoff,
  type HandoffFormats,
  type RetainedHost,
} from "./update-handoff.js";

import {
  storageKey as runnerStorageKey,
  storageKeyPattern,
} from "../../../platform/linux-privsep/layout.js";
export { runnerStorageKey };

const retainedHostFiles = new Set<string>([
  HOST_FILES.journal,
  HOST_FILES.journalId,
  HOST_FILES.receipts,
]);

type CheckoutOperation =
  | { kind: "describe" }
  | { kind: "select"; path: string | null };
type ContextOperation = {
  kind: "context";
  checkout?: "current" | "launch" | "moved";
};

/** One launch attempt's durable identity, kept by the session core. */
type LaunchRecord = {
  launchId: string;
  stage: "preparing" | "spawning";
  owner?: string;
  hostInstanceId?: string;
  dependencies?: "started" | "done" | "failed";
};

/** A file the core reads from private state for verification. */
/**
 * The runner's session core (`@dispatch/runner`'s `createSessionCore`),
 * injected by the `remote-runner` entry. It owns host records, the session
 * lock, spawn, attach, alive, stop and logs; bindings and checkouts stay here.
 */
export type SessionCoreFactory =
  typeof import("../../../core/sessions.js").createSessionCore<RecordedSessionIdentity>;

type SupervisorOptions = {
  build: BuildIdentity;
  /** The session core, injected by the runner entry. */
  sessions: SessionCoreFactory;
  state: string;

  uid: number;
  gid: number;
  ca: string;
  mcpOrigin?: string | (() => string | undefined);
  bins: HostLaunch["bins"];
  resolveBins?: (engine: RunnerEngine) => Promise<HostLaunch["bins"]>;
  env: NodeJS.ProcessEnv;
  /**
   * The host command for state `dir`. It must enter `cwd` itself, after
   * privilege is dropped: the launcher starts in `/` and never changes into
   * a workload path as root.
   */
  hostCommand: (dir: string, cwd: string) => string[];
  asWorkload: WorkloadCommand;
  probeCheckoutGit?: (cwd: string) => Promise<Res<"git.context">>;
  githubCredentialHelper?: () => Promise<string>;
  observeCheckout?: (
    cwd: string,
    scratch: boolean,
    policyOnly?: boolean
  ) => Promise<CheckoutState>;
  resumePreparedCheckout?: (
    agentId: string
  ) => Promise<Res<"workspace.resume">>;
  removePreparedCheckout?: (session: string) => Promise<boolean>;
  /** Preparation metadata only, after the checkout decision has completed. */
  forgetPreparedCheckout?: (session: string) => Promise<void>;
  /**
   * The runner core's binding store, told after this supervisor changed a
   * session's binding files, so it records them.
   */
  bindingWritten?: (agentId: string) => Promise<void>;
  /** Public session ids from the protected binding store; storage keys stay private. */
  checkoutOwnership?: (
    agentId: string
  ) => Promise<Pick<CheckoutObservation, "owner" | "borrowers"> | null>;
  /** False while the update fence holds process admission closed. */
  mayStartProcess?: () => boolean;
};

export const UNRECONCILED_DEPENDENCIES =
  "The runner restarted while preparing dependencies for this launch, so " +
  "their result is unknown. They were not run again. Start the agent to retry.";

const managedBinding = "\0managed";
const sharedBindingPrefix = managedBinding + ":";
/**
 * A folder the agent named (D7), prepared by the core with no worktree: its
 * `.cwd` holds the path the workload resolved. Never the runner's to remove.
 */
const folderBinding = "\0folder";

const readOptional = (file: string) =>
  readFile(file, "utf8").catch(missingPath);

function checkoutOwner(binding: string | null) {
  if (!binding?.startsWith(sharedBindingPrefix)) return null;
  const key = binding.slice(sharedBindingPrefix.length);
  if (!storageKeyPattern.test(key))
    throw new Error("Invalid runner checkout binding.");
  return key;
}

/** A binding in the managed workspace: owned, borrowed or a named folder. */
function managedKind(binding: string | null) {
  return (
    binding === managedBinding ||
    binding === folderBinding ||
    checkoutOwner(binding) !== null
  );
}

async function ownedDirectory(dir: string, mode: number, gid?: number) {
  const entry = await lstat(dir);
  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid?.() ||
    entry.mode & 0o022
  )
    throw new Error(
      "Runner state directories must be owned by the supervisor."
    );
  if (gid !== undefined && entry.gid !== gid) await chown(dir, entry.uid, gid);
  await chmod(dir, mode);
}

export async function createSessionSupervisor(
  config: SupervisorOptions,
  processes: SessionProcesses = createSessionProcesses(
    config.uid,
    config.asWorkload
  )
) {
  const { asWorkload, env } = config;
  const localMcpOrigin = () =>
    typeof config.mcpOrigin === "function"
      ? config.mcpOrigin()
      : config.mcpOrigin;
  await mkdir(config.state, { recursive: true, mode: 0o700 });
  // Tools such as Bun open checkout ancestors for reading. Keep them
  // supervisor-owned and give the workload group read access.
  const checkoutAncestorMode = 0o751;
  await ownedDirectory(config.state, checkoutAncestorMode, config.gid);
  const storage = await realpath(config.state);
  const installRoot = path.dirname(storage);
  if (process.getuid?.() === 0 && installRoot === LINUX.stateDir) {
    // Upgrading with an older installer still repairs the shared Linux root
    // when the new supervisor starts.
    await ownedDirectory(installRoot, 0o755);
  }
  const bindings = path.join(storage, "bindings");
  await mkdir(bindings, { mode: 0o700, recursive: true });
  await ownedDirectory(bindings, 0o700);
  const release = processes.acquire(path.join(bindings, ".lock"));
  const hostRoot = path.join(storage, "hosts");
  const logs = path.join(bindings, "logs");
  const sessions = path.join(storage, "sessions");
  const cache = path.join(storage, "repositories");
  try {
    for (const [root, mode] of [
      [logs, 0o700],
      [hostRoot, 0o711],
      [sessions, checkoutAncestorMode],
      [cache, 0o711],
    ] as const) {
      await mkdir(root, { mode, recursive: true });
      await ownedDirectory(
        root,
        mode,
        root === sessions ? config.gid : undefined
      );
    }
    // Remove the retired browser-stream helper from pre-upgrade state. Never
    // traverse a replaced helper directory while cleaning up an old install.
    const retiredHelperDir = path.join(storage, "bin");
    try {
      await ownedDirectory(retiredHelperDir, 0o755);
      await rm(path.join(retiredHelperDir, LINUX.retiredHelper), {
        force: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Idle hosts can survive an upgrade. Repair existing protected parents
    // before those hosts resume work, leaving workload-owned scratch alone.
    for (const key of await readdir(sessions)) {
      if (!isOpaqueId(key)) continue;
      const parent = path.join(sessions, key);
      const entry = await lstat(parent);
      if (
        entry.isDirectory() &&
        entry.uid === process.getuid?.() &&
        (entry.mode & 0o777) === 0o711
      ) {
        await ownedDirectory(parent, checkoutAncestorMode, config.gid);
      }
    }
  } catch (error) {
    release();
    throw error;
  }
  const repositories = new RunnerRepositories(
    cache,
    config.uid,
    config.gid,
    asWorkload,
    config.githubCredentialHelper
  );
  // Workload commands throw on failure; report an allowed non-zero exit
  // instead so shared git probes can take their fallback paths.
  const workloadRunner: CommandRunner = async (command, args, options) => {
    try {
      const stdout =
        (await asWorkload(command, args, { git: command === "git" })) ?? "";
      return {
        exitCode: 0,
        stdout: options?.trimOutput === false ? stdout : stdout.trim(),
        stderr: "",
      };
    } catch (error) {
      const exitCode = options?.allowedExitCodes?.find((code) => code !== 0);
      if (exitCode === undefined) throw error;
      return { exitCode, stdout: "", stderr: "" };
    }
  };

  async function syncBindings() {
    const directory = await open(
      bindings,
      constants.O_RDONLY | constants.O_DIRECTORY
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async function writePrivateState(
    file: string,
    contents: string,
    mode = 0o600
  ) {
    const temp = path.join(bindings, `.pending-${randomUUID()}`);
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(contents);
        if (mode !== 0o600) await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
      await syncBindings();
    } finally {
      await rm(temp, { force: true });
    }
  }

  /**
   * After a session's binding files changed: the core's store records them.
   * Never fails the caller; the store's next read reconciles the files.
   */
  async function recordBinding(agentId: string) {
    try {
      await config.bindingWritten?.(agentId);
    } catch {
      // The files are today's record until T40; the store catches up on read.
    }
  }

  const readBinding = (key: string) => readOptional(path.join(bindings, key));
  const retireFile = (key: string) => path.join(bindings, `${key}.retired`);
  const repositoryFile = (key: string) =>
    path.join(bindings, `${key}.repository`);
  const planFile = (key: string) => path.join(bindings, `${key}.checkout-plan`);
  const dependenciesFile = (key: string) =>
    path.join(bindings, `${key}.dependencies`);
  const cwdFile = (key: string) => path.join(bindings, `${key}.cwd`);
  const selectedFile = (key: string) =>
    path.join(bindings, `${key}.selected-cwd`);
  const borrowedFile = (key: string) =>
    path.join(bindings, `${key}.borrowed-cwd`);
  const borrowedFromFile = (key: string) =>
    path.join(bindings, `${key}.borrowed-from`);
  const markerFile = (key: string) => path.join(bindings, `${key}.owner`);
  const identityFile = (key: string) => path.join(bindings, `${key}.host`);
  const mcpOriginFile = (key: string) =>
    path.join(bindings, `${key}.mcp-origin`);
  const mcpErrorFile = (key: string) => path.join(bindings, `${key}.mcp-error`);
  const launchFile = (key: string) => path.join(bindings, `${key}.launch`);
  const socketPath = (key: string) =>
    hostFile(path.join(hostRoot, key), "socket");
  const core = config.sessions({
    processes: {
      alive: (identity) => processes.alive(identity),
      spawn: (...args) => processes.spawn(...args),
      stop: (identity, force) => processes.stop(identity, force),
      cleanup: (identity) => processes.cleanup(identity),
      cleanupLegacy: (marker) => processes.cleanupLegacy(marker),
      socketMatchesHost: (socket, identity) =>
        processes.socketMatchesHost(socket, identity),
      socketInUse: (socket) => processes.socketInUse(socket),
      pinSocket(socket) {
        const fd = openHostSocket(socket, config.uid);
        return {
          address: `/proc/self/fd/${fd}`,
          release: () => closeSync(fd),
        };
      },
      parseIdentity: parseSessionIdentity,
    },
    layout: {
      hostDir: (key) => path.join(hostRoot, key),
      socket: socketPath,
      sockets(key) {
        const dir = path.join(hostRoot, key);
        const originalPath = path.join(config.state, "hosts", key);
        return originalPath === dir
          ? [hostFile(dir, "socket")]
          : [hostFile(dir, "socket"), hostFile(originalPath, "socket")];
      },
      identityFile,
      markerFile,
      launchFile,
      logFile: (key) => path.join(logs, key),
      trackedKeys,
    },
    state: {
      read: readOptional,
      write: writePrivateState,
      remove: (file) => rm(file, { force: true }),
      exists: async (file) => !!(await lstat(file).catch(missingPath)),
      async openPrivate(file) {
        const handle = await open(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        ).catch(missingPath);
        if (!handle) return null;
        return {
          async trusted() {
            const stat = await handle.stat();
            return (
              stat.isFile() &&
              stat.uid === process.getuid?.() &&
              !(stat.mode & 0o077) &&
              stat.size <= 4096
            );
          },
          read: () => handle.readFile("utf8"),
          close: () => handle.close(),
        };
      },
    },
    mayRun: config.mayStartProcess,
  });
  const serialize = core.lock;
  const withLaunchLocks = core.locks;
  const readIdentity = (key: string) => core.readIdentity(key);
  const cleanHost = core.clean;
  const cleanLegacyHost = core.cleanLegacy;
  const checkUntrackedSocket = core.checkUntrackedSocket;

  async function removeGuestDirectory(dir: string) {
    const entry = await lstat(dir).catch(missingPath);
    if (!entry) return;
    if (!entry.isDirectory())
      throw new Error("Invalid runner session directory.");
    if (entry.uid === process.getuid?.()) {
      // Startup can fail before handing the private directory over.
      await rm(dir, { force: true, recursive: true });
      return;
    }
    await asWorkload("/usr/bin/find", [dir, "-mindepth", "1", "-delete"]);
    await rmdir(dir);
  }

  function canRetain(entry: Stats | null) {
    return (
      entry?.isFile() &&
      entry.uid === config.uid &&
      entry.gid === config.gid &&
      entry.nlink === 1
    );
  }

  async function resetGuestHost(dir: string, files: string) {
    const entry = await lstat(dir).catch(missingPath);
    if (entry) {
      if (!entry.isDirectory())
        throw new Error("Invalid runner session directory.");
      // The supervisor owns the parent of dir. Take back dir before changing
      // its entries so the workload cannot swap in links during setup.
      const uid = process.getuid!();
      if (entry.uid !== uid) await chown(dir, uid, process.getgid!());
      await chmod(dir, 0o700);
      const journal = await lstat(hostFile(dir, "journal")).catch(missingPath);
      const retainJournal = canRetain(journal);
      for (const name of Object.values(HOST_FILES)) {
        const file = path.join(dir, name);
        if (
          retainJournal &&
          retainedHostFiles.has(name) &&
          canRetain(await lstat(file).catch(missingPath))
        )
          continue;
        await unlink(file).catch(missingPath);
      }
    } else {
      await mkdir(dir, { mode: 0o700 });
    }

    const shared = await lstat(files).catch(missingPath);
    if (shared) {
      if (!shared.isDirectory())
        throw new Error("Invalid runner session files directory.");
      if (shared.uid !== config.uid || shared.gid !== config.gid) {
        // The workload account changed. Hand over only this directory: dir
        // pins its name, but the previous account chose everything below it,
        // including links and directories moved in from elsewhere, so a
        // recursive chown as root could give away files it never owned.
        // 0700 also shuts that account out of what it still owns inside.
        await lchown(files, process.getuid!(), process.getgid!());
        await chmod(files, 0o700);
        await lchown(files, config.uid, config.gid);
      }
    } else {
      await mkdir(files, { mode: 0o700 });
      await chown(files, config.uid, config.gid);
    }
  }

  class MissingCheckoutDirectory extends Error {
    constructor() {
      super("The runner session checkout is unavailable.");
    }
  }

  async function checkedDirectory(dir: string) {
    const entry = await lstat(dir).catch(missingPath);
    if (!entry) throw new MissingCheckoutDirectory();
    if (!entry.isDirectory() || (await realpath(dir)) !== dir)
      throw new Error("The runner session checkout is unavailable.");
    return entry;
  }

  function checkoutParentIsProtected(entry: Stats | null) {
    return (
      entry !== null &&
      entry.uid === process.getuid?.() &&
      entry.gid === config.gid &&
      (entry.mode & 0o777) === checkoutAncestorMode
    );
  }

  /** The session's metadata, independently of whether its checkout was kept. */
  async function forgetSessionBinding(key: string, agentId: string) {
    for (const file of [
      repositoryFile(key),
      planFile(key),
      dependenciesFile(key),
      cwdFile(key),
      selectedFile(key),
      borrowedFile(key),
      borrowedFromFile(key),
      launchFile(key),
      mcpOriginFile(key),
      mcpErrorFile(key),
      path.join(bindings, key),
    ])
      await rm(file, { force: true });
    await syncBindings();
    await recordBinding(agentId);
    // Last: a failed metadata removal is retryable through session.retire,
    // including after its active binding has already gone.
    await config.forgetPreparedCheckout?.(agentId);
  }

  async function managedDirectory(key: string) {
    const stored = await readOptional(repositoryFile(key));
    if (stored === null)
      throw new Error("The runner session checkout is unavailable.");
    const session = path.join(sessions, key);
    const entry = await checkedDirectory(session);
    if (JSON.parse(stored) === null) return session;
    const checkout = path.join(session, "checkout");
    await checkedDirectory(checkout);
    if (checkoutParentIsProtected(entry)) return checkout;
    // The parent of a Git checkout must be supervisor-owned so a workload
    // cannot swap the verified checkout for a symlink after it is resolved.
    // Legacy sessions get this protection when first inspected or borrowed.
    await chown(session, process.getuid!(), config.gid);
    await chmod(session, checkoutAncestorMode);
    await checkedDirectory(checkout);
    return checkout;
  }

  async function initialDirectory(key: string) {
    const binding = await readBinding(key);
    if (!managedKind(binding))
      throw new Error("Agent is not bound to this workspace");
    const owner = checkoutOwner(binding);
    if ((await readOptional(retireFile(key))) !== null)
      throw new Error("This runner session has been archived.");
    if (owner && (await readBinding(owner)) !== managedBinding)
      throw new Error("The author does not own a checkout on this runner.");
    const launch =
      binding === folderBinding
        ? await namedFolder(key)
        : await managedDirectory(owner ?? key);
    const borrowed = await readOptional(borrowedFile(key));
    return borrowed && borrowed !== launch
      ? authorizedDirectory(borrowed)
      : launch;
  }

  /**
   * A folder the session selected (or a borrower inherited): any directory
   * the workload account can use, as on the controller (T16). The runner
   * checks it as that account and records the resolved path.
   */
  async function authorizedDirectory(requested: string) {
    if (!isCheckoutPath(requested))
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid checkout directory.",
      });
    let dir: string;
    try {
      dir = (await asWorkload("realpath", ["-e", "--", requested])).replace(
        /\n$/,
        ""
      );
      if (!isCheckoutPath(dir))
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid checkout directory.",
        });
      await asWorkload("test", ["-d", dir]);
      await asWorkload("test", ["-x", dir]);
    } catch {
      throw new RunnerCallError({
        code: "invalid",
        message:
          "The checkout directory is unavailable to the runner workload.",
      });
    }
    await checkedDirectory(dir);
    return dir;
  }

  /**
   * A named folder, resolved again as the workload: it must still be the
   * directory the workload resolved when it was bound, or nothing starts.
   */
  async function namedFolder(key: string) {
    const bound = await readOptional(cwdFile(key));
    if (!bound) throw new Error("The named folder is unavailable.");
    if ((await authorizedDirectory(bound)) !== bound)
      throw new Error("The named folder changed since it was resolved.");
    return bound;
  }

  async function selectedDirectory(key: string, initial: string) {
    const selected = await readOptional(selectedFile(key));
    if (!selected) return initial;
    return authorizedDirectory(selected);
  }

  async function checkoutGitContext(dir: string): Promise<Res<"git.context">> {
    if (config.probeCheckoutGit) return config.probeCheckoutGit(dir);
    const git = await probeGitContext(dir, { commandRunner: workloadRunner });
    if (git.status === "error") throw new Error("Git context probe failed.");
    if (!git.value) return null;
    return {
      ...git.value,
      repoRoot: pathFromWire(git.value.repoRoot),
      worktreePath: pathFromWire(git.value.worktreePath),
    };
  }

  async function describeCheckout(
    dir: string,
    initial: string
  ): Promise<SessionCheckout> {
    const configured = await asWorkload(
      "git",
      [
        "-C",
        dir,
        "config",
        "--local",
        "--no-includes",
        "--null",
        "--get-all",
        "remote.origin.url",
      ],
      { git: true }
    ).catch(() => "");
    let origin: string | null = null;
    const [url, end, ...extra] = configured.split("\0");
    if (url && end === "" && extra.length === 0) {
      try {
        origin = repositoryUrl(url, true);
      } catch {
        // Only return a recognized, credential-free repository URL.
      }
    }
    const context = await checkoutGitContext(dir).catch(() => null);
    return {
      path: dir,
      moved: dir !== initial,
      origin,
      repositoryRoot: context ? displayPath(context.repoRoot) : null,
      checkoutRoot: context ? displayPath(context.worktreePath) : null,
      branch: context?.branch || null,
    };
  }

  async function checkoutBorrowers(key: string) {
    const borrowers: string[] = [];
    for (const entry of await readdir(bindings)) {
      if (
        storageKeyPattern.test(entry) &&
        checkoutOwner(await readBinding(entry)) === key
      )
        borrowers.push(entry);
    }
    return borrowers.sort();
  }

  async function describeOwnedState(
    key: string,
    policyOnly?: boolean
  ): Promise<CheckoutState> {
    const dir = await managedDirectory(key);
    if (!config.observeCheckout)
      throw new Error("Checkout observation is unavailable.");
    const scratch = (await readOptional(repositoryFile(key))) === "null";
    return config.observeCheckout(dir, scratch, policyOnly);
  }

  async function observeRelease(
    key: string,
    policy?: "ownership" | "changes"
  ): Promise<CheckoutObservation> {
    const binding = await readBinding(key);
    if (binding === null) {
      // Retirement keeps the checkout, so its directory is not a live binding.
      if ((await readOptional(retireFile(key))) !== null)
        return {
          ownership: "none",
          owner: null,
          borrowers: [],
          checkout: null,
        };

      if (
        (await lstat(path.join(sessions, key)).catch(missingPath)) ||
        (await readOptional(repositoryFile(key))) !== null
      )
        throw new Error("The runner session binding is unavailable.");
      return { ownership: "none", owner: null, borrowers: [], checkout: null };
    }
    if (!managedKind(binding))
      throw new Error("Agent is not bound to this workspace");
    if (binding === folderBinding)
      return {
        ownership: "external",
        owner: null,
        borrowers: [],
        checkout: null,
      };
    const owner = checkoutOwner(binding) ?? key;
    return observeBoundCheckout(
      key,
      owner,
      await checkoutBorrowers(owner),
      policy === "ownership"
        ? null
        : await describeOwnedState(owner, policy === "changes").catch(
            (error) => {
              if (error instanceof MissingCheckoutDirectory) return null;
              throw error;
            }
          )
    );
  }

  async function discardManagedCheckout(key: string, agentId: string) {
    if ((await checkoutBorrowers(key)).length > 0)
      throw new Error("Runner checkout is still in use by a borrower.");
    if (!(await config.removePreparedCheckout?.(agentId))) {
      const session = path.join(sessions, key);
      const stored = await readOptional(repositoryFile(key));
      const repository =
        stored === null
          ? null
          : (JSON.parse(stored) as RunnerRepository | null);
      // Remove the directory before unregistering it so the workload never
      // regains write access to a protected checkout parent.
      if (
        repository &&
        checkoutParentIsProtected(await lstat(session).catch(missingPath))
      )
        await removeGuestDirectory(path.join(session, "checkout"));
      await removeGuestDirectory(session);
      if (repository) await repositories.remove(session, repository);
    }
    await rm(repositoryFile(key), { force: true });
    await rm(planFile(key), { force: true });
    await rm(dependenciesFile(key), { force: true });
  }

  async function launch(
    agentId: string,
    host: RemoteLaunch & { env?: Req<"session.launch">["env"] },
    key: string,
    owner: string | null
  ) {
    const { mcp } = host;
    const mcpUrl = mcp === undefined ? undefined : new URL(mcp.url);
    if (mcpUrl && (mcpUrl.origin !== localMcpOrigin() || !mcp?.token))
      throw new Error(
        "Agent MCP requires this runner's loopback endpoint and a scoped token."
      );
    if ((await readOptional(retireFile(key))) !== null)
      throw new Error("This runner session has been archived.");

    const binding = await readBinding(key);
    // A named folder is bound only by the core's preparation, never here.
    const folder = !owner && binding === folderBinding;
    const bindingValue = owner
      ? sharedBindingPrefix + owner
      : folder
        ? folderBinding
        : managedBinding;
    if (binding !== null && binding !== bindingValue)
      throw new Error("Agent is not bound to this workspace or checkout");
    // Core-prepared sessions launch from their receipt under the same session lock.
    const prepared =
      !owner && !folder ? await config.resumePreparedCheckout?.(agentId) : null;
    if (
      prepared &&
      ((await readBinding(key)) !== managedBinding ||
        !prepared.checkoutRoot ||
        displayPath(prepared.checkoutRoot) !== (await managedDirectory(key)))
    )
      throw new Error("The prepared checkout binding changed.");
    const { launchId, owner: sessionOwner } = host;
    const recorded = launchId === undefined ? null : await core.readLaunch(key);
    // Only the same attempt resumes; another ID is a new launch, as before.
    const repeat =
      recorded?.launchId === launchId &&
      (recorded?.owner === undefined || recorded.owner === sessionOwner)
        ? recorded
        : null;
    let record: LaunchRecord | null = null;
    const saveLaunch = async (next: LaunchRecord) => {
      record =
        sessionOwner === undefined ? next : { ...next, owner: sessionOwner };
      await core.saveLaunch(key, record);
    };
    if (owner) {
      if ((await readBinding(owner)) !== managedBinding)
        throw new Error("The author does not own a checkout on this runner.");
      if (binding === null && (await readOptional(retireFile(owner))) !== null)
        throw new Error("The author checkout has been archived.");
      await managedDirectory(owner);
    }
    if (binding === null) {
      await writePrivateState(path.join(bindings, key), bindingValue);
      await recordBinding(agentId);
    }
    const identity = await readIdentity(key);
    if (identity && core.isAlive(identity)) {
      const live = classifySessionIdentity(identity);
      // This attempt's own host: its reply was lost. Adopt it.
      if (
        repeat &&
        live.kind === "current" &&
        live.record.hostInstanceId === repeat.hostInstanceId
      ) {
        return;
      }
      throw new RunnerCallError({
        code: "conflict",
        message: "Runner already has a host for this agent",
      });
    }
    // A preparation step that ran with no recorded result cannot be
    // reconciled; never run it a second time for the same attempt.
    if (
      repeat?.dependencies === "started" &&
      (await readOptional(dependenciesFile(key))) === null
    )
      throw new Error(UNRECONCILED_DEPENDENCIES);
    // Saved before this launch starts any process.
    if (launchId !== undefined)
      await saveLaunch({
        launchId,
        stage: "preparing",
        ...(repeat?.dependencies && { dependencies: repeat.dependencies }),
      });
    await cleanHost(key, identity);
    checkUntrackedSocket(key);
    await cleanLegacyHost(key);
    if (!folder && !prepared && !owner) {
      // A direct session.launch without workspace.prepare creates private scratch.
      // Prepared repository and folder sessions always use their stored binding.
      const stored = await readOptional(repositoryFile(key));
      if (stored !== null && stored !== "null")
        throw new Error(
          "This runner session is bound to a different checkout."
        );
      if (stored === null) {
        await writePrivateState(repositoryFile(key), "null");
        await recordBinding(agentId);
      }
      const scratch = path.join(sessions, key);
      if (await lstat(scratch).catch(missingPath))
        await checkedDirectory(scratch);
      await prepareScratchSession(sessions, key, config.uid, config.gid);
    }
    const cwd = await selectedDirectory(key, await initialDirectory(key));
    const dir = path.join(hostRoot, key);
    const files = path.join(dir, "files");
    const {
      owner: _sessionOwner,
      launchId: _launchId,
      firstText,
      env: callerEnv,
      ...launchOptions
    } = host;
    const hostIdentity: CurrentSessionIdentity = {
      handoffFormat: runnerHandoff.writes,
      sessionId: agentId,
      hostBuild: config.build,
      hostInstanceId: randomUUID(),
    };
    await resetGuestHost(dir, files);
    const launch = await prepareHostLaunch(
      dir,
      {
        ...launchOptions,
        firstText,
        agentId,
        cwd,
        bins: config.resolveBins
          ? await config.resolveBins(launchOptions.engine)
          : config.bins,
        hostInstanceId: hostIdentity.hostInstanceId,
      },
      {
        filesDir: files,
        helperBin: "",
        home: env.HOME,
        mcpOrigin: mcpUrl?.origin,
        env: callerEnv,
      }
    );
    if (firstText && launch.firstText !== firstText)
      await chown(hostFile(dir, "firstText"), config.uid, config.gid).catch(
        missingPath
      );
    await writePrivateState(mcpOriginFile(key), mcpUrl?.origin ?? "");
    await rm(mcpErrorFile(key), { force: true });
    await writeHostLaunch(dir, launch, "wx");
    await chown(hostFile(dir, "launch"), config.uid, config.gid);
    await chown(dir, config.uid, config.gid);

    const reached = record as LaunchRecord | null;
    if (reached)
      await saveLaunch({
        ...reached,
        stage: "spawning",
        hostInstanceId: hostIdentity.hostInstanceId,
      });
    await core.spawn(
      key,
      () => config.hostCommand(dir, cwd),
      "/",
      env,
      hostIdentity
    );
  }

  async function bound(key: string) {
    return managedKind(await readBinding(key));
  }

  async function trackedKeys() {
    return (await readdir(bindings))
      .filter(
        (file) =>
          file.endsWith(".host") && storageKeyPattern.test(file.slice(0, -5))
      )
      .map((file) => file.slice(0, -5));
  }

  async function inspectHost(key: string): Promise<
    | { format: number; host: RetainedHost }
    | null // No live host at this binding.
    | undefined // A possible live host could not be verified.
  > {
    let current: CurrentSessionIdentity | undefined;
    const identity = await core.inspect(key, async (identity) => {
      const binding = await readBinding(key);
      if (binding === null || !managedKind(binding)) return false;
      const classified = classifySessionIdentity(identity);
      // Legacy format 1 is the shape already used by attach(). It has no
      // known build or stable instance to confirm after a supervisor trial.
      if (classified.kind !== "current") return false;
      if (
        runnerStorageKey(classified.record.sessionId) !== key ||
        classified.record.hostBuild.revision === null
      )
        return false;
      current = classified.record;
      return true;
    });
    if (!identity) return identity;
    const { handoffFormat, sessionId, hostBuild, hostInstanceId } = current!;
    return {
      format: handoffFormat,
      host: { sessionId, instanceId: hostInstanceId, build: hostBuild },
    };
  }

  function withSessionFile<T>(
    agentId: string,
    file: { name: string } | { path: string },
    run: (root: string, name: string) => Promise<T>
  ): Promise<T> {
    const key = runnerStorageKey(agentId);
    return serialize(key, async () => {
      if (!(await bound(key)))
        throw new RunnerCallError({
          code: "not_found",
          message: "Invalid or unbound session file operation.",
        });
      if ("name" in file) {
        if (!isSessionFileName(file.name))
          throw new RunnerCallError({
            code: "invalid",
            message: "Invalid session input file.",
          });
        return run(path.join(hostRoot, key, "files"), file.name);
      }
      if (!file.path || file.path.includes("\0"))
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid session file path.",
        });
      if (path.isAbsolute(file.path)) return run("", file.path);
      const cwd = await selectedDirectory(key, await initialDirectory(key));
      return run(cwd, file.path);
    });
  }

  return {
    stateDirectory: storage,
    withSessionFile,
    async withWorkspacePreparation<T>(
      agentId: string,
      preparing: boolean,
      run: () => Promise<T>,
      parentId?: string
    ): Promise<T | null> {
      const key = runnerStorageKey(agentId);
      const parent =
        parentId === undefined ? undefined : runnerStorageKey(parentId);
      if (parent === key)
        throw new RunnerCallError({
          code: "invalid",
          message: "A session cannot borrow itself.",
        });
      const owner =
        parent === undefined
          ? undefined
          : (checkoutOwner(await readBinding(parent)) ?? parent);
      const perform = async () => {
        if ((await readOptional(retireFile(key))) !== null) {
          if (!preparing) return null;
          throw new RunnerCallError({
            code: "conflict",
            message: "This runner session was discarded.",
          });
        }
        if (
          parent !== undefined &&
          owner !== undefined &&
          !(await readBinding(key)) &&
          ((checkoutOwner(await readBinding(parent)) ?? parent) !== owner ||
            (await readOptional(retireFile(parent))) !== null ||
            (await readOptional(retireFile(owner))) !== null)
        )
          throw new RunnerCallError({
            code: "conflict",
            message: "The author checkout has been archived or changed.",
          });
        return run();
      };
      return parent === undefined || owner === undefined
        ? serialize(key, perform)
        : withLaunchLocks([...new Set([key, parent, owner])], perform);
    },
    async launchSession(request: Req<"session.launch">) {
      const agentId = sessionToWire(request.session);
      const { engine, launchId, owner } = request;
      if (
        !isOpaqueId(agentId) ||
        !isRunnerEngine(engine) ||
        !isUpdateAttemptId(launchId) ||
        (owner !== null && !isOpaqueId(owner))
      )
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid runner command.",
        });
      if (request.mcp.length > 1)
        throw new RunnerCallError({
          code: "invalid",
          message: "v1 carries one MCP server.",
        });
      validateLocalMcpPaths(request);
      const [mcp] = request.mcp;
      if (mcp && !localMcpOrigin())
        throw new RunnerCallError({
          code: "unavailable",
          message:
            "Agent tools are unavailable on this runner. Retry shortly or restart the runner.",
        });
      const key = runnerStorageKey(agentId);
      // Preparation records the immutable checkout owner. Only lock and use
      // the owner in this runner's binding, including after reconnect.
      // Choose the lock set before yielding, so a following stop queues behind
      // this launch. The binding is checked again under the locks.
      let checkout: string | null;
      try {
        checkout = checkoutOwner(
          readFileSync(path.join(bindings, key), "utf8")
        );
      } catch (error) {
        checkout = missingPath(error as NodeJS.ErrnoException);
      }
      const host: RemoteLaunch & { env: Req<"session.launch">["env"] } = {
        env: request.env,
        engine,
        agentId,
        launchId,
        ...(owner !== null && { owner }),
        model: request.model,
        effort: request.effort,
        ...(request.speed != null &&
          request.speed !== "standard" && { speed: request.speed }),
        fullAccess: request.access === "full",
        resumeSessionId: request.resume,
        systemPrompt: request.systemText,
        firstText: request.firstText,
        overflowNotice: request.overflowNotice,
        ...(mcp && {
          mcp: {
            name: mcp.name,
            url: `${localMcpOrigin()}${mcp.local.path}`,
            token: mcp.token,
          },
        }),
      };
      await withLaunchLocks(checkout ? [key, checkout] : [key], async () => {
        if (checkout !== checkoutOwner(await readBinding(key)))
          throw new RunnerCallError({
            code: "conflict",
            message: "The checkout binding changed; retry the request.",
          });
        await launch(agentId, host, key, checkout);
      });
      return {};
    },
    async releaseWorkspace(
      agentId: string,
      release: () => Promise<boolean>
    ): Promise<boolean> {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        const binding = await readBinding(key);
        if (binding === null) {
          await writePrivateState(retireFile(key), "");
          return true;
        }
        if (!managedKind(binding))
          throw new Error("Agent is not bound to this workspace");
        if (binding !== managedBinding) return false;
        const identity = await readIdentity(key);
        if (identity && core.isAlive(identity))
          throw new Error("Stop the guest host before releasing it");
        checkUntrackedSocket(key);
        const retiring = (await readOptional(retireFile(key))) !== null;
        const stored = await readOptional(repositoryFile(key));
        if (
          stored === null &&
          (!retiring ||
            (await lstat(path.join(sessions, key)).catch(missingPath)))
        )
          throw new Error("The runner checkout repository is unavailable.");
        await writePrivateState(retireFile(key), "");
        const repository =
          stored === null
            ? null
            : (JSON.parse(stored) as RunnerRepository | null);
        // A worktree the core prepared from a session or a folder records
        // `{}`: no repository cache to hold, only the checkout to release.
        const removed =
          stored === null ||
          (repository?.url
            ? await repositories.inCache(repository.url, release)
            : await release());
        if (!removed) return false;
        await cleanHost(key, identity);
        await cleanLegacyHost(key);
        await removeGuestDirectory(path.join(hostRoot, key));
        await core.removeLog(key);
        await forgetSessionBinding(key, agentId);
        return true;
      });
    },
    async observeWorkspace(agentId: string, policy?: "changes" | "ownership") {
      const key = runnerStorageKey(agentId);
      const owner = checkoutOwner(await readBinding(key)) ?? key;
      return withLaunchLocks([key, owner], async () => {
        if ((checkoutOwner(await readBinding(key)) ?? key) !== owner)
          throw new Error("The checkout binding changed; retry the request.");
        const observation = await observeRelease(key, policy);
        const identities = await config.checkoutOwnership?.(agentId);
        return identities ? { ...observation, ...identities } : observation;
      });
    },
    async withCommandCheckout<T>(
      agentId: string,
      checkout: CheckoutCommand["checkout"],
      signal: AbortSignal,
      run: (cwd: string) => Promise<T>
    ): Promise<T | null> {
      const key = runnerStorageKey(agentId);
      const owner = checkoutOwner(await readBinding(key)) ?? key;
      return withLaunchLocks([key, owner], async () => {
        signal.throwIfAborted();
        if ((checkoutOwner(await readBinding(key)) ?? key) !== owner)
          throw new Error("The checkout binding changed; retry the request.");
        const initial = await initialDirectory(key);
        const cwd =
          checkout === "launch"
            ? initial
            : await selectedDirectory(key, initial);
        signal.throwIfAborted();
        if (checkout === "moved" && cwd === initial) return null;
        return run(cwd);
      });
    },
    checkoutDirectory(
      agentId: string,
      checkout: "current" | "launch" | "moved" | "owned" = "current"
    ): Promise<string> {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        const initial = await initialDirectory(key);
        switch (checkout) {
          case "launch":
          case "owned":
            return initial;
          case "current":
            return selectedDirectory(key, initial);
          case "moved": {
            const selected = await selectedDirectory(key, initial);
            if (selected === initial)
              throw new RunnerCallError({
                code: "not_found",
                message: "No checkout is bound to this session",
              });
            return selected;
          }
          default:
            throw new Error("Invalid checkout read selector.");
        }
      });
    },
    gitContext(
      agentId: string,
      operation: ContextOperation
    ): Promise<Res<"git.context">> {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        const initial = await initialDirectory(key);
        if (operation.checkout === "launch") return checkoutGitContext(initial);
        const selected = await selectedDirectory(key, initial);
        if (operation.checkout === "moved" && selected === initial)
          throw new Error("The moved checkout is no longer selected.");
        return checkoutGitContext(selected);
      });
    },
    sessionCheckout(
      agentId: string,
      operation: CheckoutOperation
    ): Promise<SessionCheckout> {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        const initial = await initialDirectory(key);
        if (operation.kind === "describe")
          return describeCheckout(
            await selectedDirectory(key, initial),
            initial
          );
        let dir = initial;
        if (operation.path !== null) {
          dir = await authorizedDirectory(operation.path);
          const root = await asWorkload(
            "git",
            ["-C", dir, "rev-parse", "--show-toplevel"],
            { git: true }
          ).catch(() => "");
          if (root) dir = await authorizedDirectory(root.trimEnd());
        }
        const result = await describeCheckout(dir, initial);
        await writePrivateState(selectedFile(key), result.moved ? dir : "");
        await recordBinding(agentId);
        return result;
      });
    },
    async listSessions(
      owner: string | null = null
    ): Promise<Res<"session.list">> {
      const sessions = await Promise.all(
        (await core.trackedKeys()).map((key) =>
          serialize(key, async () => {
            if (!(await bound(key))) return null;
            const identity = await readIdentity(key);
            if (!identity) return null;
            const classified = classifySessionIdentity(identity);
            const agentId =
              classified.kind === "current"
                ? classified.record.sessionId
                : identity.sessionId;
            if (!agentId || runnerStorageKey(agentId) !== key) return null;
            const launch = await core.readLaunch(key);
            if (owner !== null && launch?.owner !== owner) return null;
            return {
              session: sessionFromWire(agentId),
              state: core.isAlive(identity)
                ? ("live" as const)
                : ("gone" as const),
              ...(classified.kind === "current" && {
                instanceId: classified.record.hostInstanceId,
                build: {
                  version: classified.record.hostBuild.version,
                  ...(classified.record.hostBuild.revision !== null && {
                    revision: classified.record.hostBuild.revision,
                  }),
                },
              }),
              ...(classified.kind === "current" &&
                launch?.stage === "spawning" &&
                launch.hostInstanceId === classified.record.hostInstanceId && {
                  launchId: launch.launchId,
                }),
            };
          })
        )
      );
      return { sessions: sessions.filter((session) => session !== null) };
    },
    /** A bound, live session's host and its inherited marker, for port grants. */
    async sessionProcesses(session: SessionHandle) {
      try {
        const key = runnerStorageKey(sessionToWire(session));
        if (!(await bound(key))) return null;
        const identity = await readIdentity(key);
        if (!identity || !core.isAlive(identity)) return null;
        return { roots: [identity.pid], marker: identity.marker };
      } catch {
        return null;
      }
    },
    async sampleSessions(
      sessions: SessionHandle[]
    ): Promise<Res<"session.sample">> {
      const roots = new Map<SessionHandle, number>();
      await Promise.all(
        [...new Set(sessions)].map(async (session) => {
          const key = runnerStorageKey(sessionToWire(session));
          await serialize(key, async () => {
            if (!(await bound(key))) return;
            const identity = await readIdentity(key);
            if (identity && core.isAlive(identity))
              roots.set(session, identity.pid);
          });
        })
      );
      return { samples: await core.sample(roots) };
    },
    async alive(agentId: string) {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        if (!(await bound(key))) return false;
        return core.alive(key);
      });
    },
    async stopHostsUsingMcpOrigin(
      origin: string,
      reason = "Runner MCP port changed. Restart this agent to restore tools."
    ) {
      for (const key of await trackedKeys()) {
        await serialize(key, async () => {
          if ((await readOptional(mcpOriginFile(key))) !== origin) return;
          if (!(await core.alive(key))) return;
          await writePrivateState(mcpErrorFile(key), reason);
          await core.stop(key, true);
        });
      }
    },
    attach(agentId: string) {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        if (!(await bound(key)))
          throw new Error("Agent is not bound to this workspace");
        const mcpError = await readOptional(mcpErrorFile(key));
        if (mcpError)
          throw new RunnerCallError({ code: "host_gone", message: mcpError });
        return core.attach(key);
      });
    },
    stop(
      agentId: string,
      force: boolean,
      expectedLaunchId?: string,
      expectedOwner?: string,
      idleOnly?: boolean
    ) {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        if (expectedOwner !== undefined && expectedLaunchId === undefined)
          return false;
        if (expectedLaunchId !== undefined) {
          const launch = await core.readLaunch(key);
          if (launch?.launchId !== expectedLaunchId) return false;
          const identity = await readIdentity(key);
          if (
            expectedOwner !== undefined &&
            (launch.owner !== expectedOwner ||
              launch.stage !== "spawning" ||
              launch.hostInstanceId === undefined ||
              !identity)
          )
            return false;
          if (identity && launch.hostInstanceId !== identity.hostInstanceId)
            return false;
        }
        if (!(await bound(key))) {
          if (expectedLaunchId !== undefined) return false;
          if ((await readBinding(key)) === null) return;
          throw new Error("Agent is not bound to this workspace");
        }
        if (idleOnly) {
          // The controller has already asked the idle host to exit. Never
          // send a signal on this path, even if a turn began in the meantime.
          const deadline = performance.now() + 8_000;
          while (await core.alive(key)) {
            if (performance.now() >= deadline)
              throw new RunnerCallError({
                code: "busy",
                message: "The host is still running",
              });
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        await core.stop(key, force);
      });
    },
    forget(agentId: string) {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        const identity = await readIdentity(key);
        if (identity && core.isAlive(identity))
          throw new RunnerCallError({
            code: "busy",
            message: "The host is still running",
          });
        await cleanHost(key, identity);
        checkUntrackedSocket(key);
        await cleanLegacyHost(key);
        await removeGuestDirectory(path.join(hostRoot, key));
        await core.removeLaunch(key);
      });
    },
    discard(agentId: string, retainCheckout = false, checkoutPending = false) {
      const key = runnerStorageKey(agentId);
      return serialize(key, async () => {
        if (!retainCheckout && !(await bound(key))) {
          if ((await readBinding(key)) === null) {
            await writePrivateState(retireFile(key), "");
            await config.removePreparedCheckout?.(agentId);
            return;
          }
          throw new Error("Agent is not bound to this workspace");
        }
        const identity = await readIdentity(key);
        if (identity && core.isAlive(identity))
          throw new RunnerCallError({
            code: "busy",
            message: "Stop the guest host before discarding it",
          });
        if (!checkoutPending) await writePrivateState(retireFile(key), "");
        const dir = path.join(hostRoot, key);
        await cleanHost(key, identity);
        checkUntrackedSocket(key);
        await cleanLegacyHost(key);
        {
          if (!retainCheckout && !checkoutOwner(await readBinding(key)))
            await discardManagedCheckout(key, agentId);
          await core.removeLog(key);
        }
        await removeGuestDirectory(dir);
        await core.removeLaunch(key);
        if (checkoutPending) return;
        if ((await checkoutBorrowers(key)).length)
          throw new RunnerCallError({
            code: "busy",
            message: "Runner checkout is still in use by a borrower.",
          });
        await forgetSessionBinding(key, agentId);
      });
    },
    async log(agentId: string, lines?: number) {
      const key = runnerStorageKey(agentId);
      if (!(await bound(key)))
        throw new Error("Agent is not bound to this workspace");
      const { live, text: log } = await core.logs(
        key,
        lines === undefined ? undefined : 256 * 1024
      );
      if (lines !== undefined) {
        const text = log.trim();
        return lines <= 0 || !text
          ? ""
          : text.split("\n").slice(-lines).join("\n");
      }
      return `Guest agent host ${live ? "log" : "exited"}.${log ? "\n" + log : ""}`;
    },
    async isBound(agentId: string) {
      return bound(runnerStorageKey(agentId));
    },
    // A snapshot. The update fence calls it again once admission is closed
    // and admitted work has drained, for the authoritative retained set.
    async inspectHandoff(candidate: HandoffFormats | null) {
      const keys = new Set([
        ...(await trackedKeys()),
        ...(await readdir(hostRoot)).filter((key) =>
          storageKeyPattern.test(key)
        ),
        ...(await readdir(bindings))
          .filter(
            (entry) =>
              entry.endsWith(".owner") &&
              storageKeyPattern.test(entry.slice(0, -6))
          )
          .map((entry) => entry.slice(0, -6)),
      ]);
      const formats: (number | null)[] = [];
      const retained: RetainedHost[] = [];
      for (const key of [...keys].sort()) {
        const inspected = await serialize(key, () => inspectHost(key));
        if (inspected === null) continue;
        formats.push(inspected?.format ?? null);
        if (inspected) retained.push(inspected.host);
      }
      return {
        retained,
        /** Live hosts, verified or not. */
        live: formats.length,
        requiresQuiescence: requiresQuiescence(
          formats,
          runnerHandoff,
          candidate
        ),
      };
    },
    async liveDirectories() {
      const dirs = await Promise.all(
        (await trackedKeys()).map(async (key) => {
          const binding = await readBinding(key);
          if (binding === null || !managedKind(binding)) return null;
          const identity = await readIdentity(key);
          return identity && core.isAlive(identity)
            ? path.join(hostRoot, key)
            : null;
        })
      );
      return dirs.filter((dir) => dir !== null);
    },
    close() {
      core.close();
      release();
    },
  };
}
