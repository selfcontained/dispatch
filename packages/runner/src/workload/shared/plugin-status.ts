/**
 * Detects whether the embedding's plugin is installed in Claude Code / Codex and
 * whether a newer version is available, then installs or updates on request.
 *
 * Deliberately shells out to the real CLIs for everything, including
 * detection — `claude plugin list --json` / `codex plugin list --json` and
 * their `marketplace list --json` counterparts are the CLI's own resolution
 * of config scope, `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, and install location,
 * so there's no private-file format to keep in sync by hand (contrast
 * hand-parsing settings.json / config.toml, which the sibling install-nudge
 * idea found broke on parse-format drift). `runCommand` inherits
 * `process.env` unless overridden, so CLAUDE_CONFIG_DIR/CODEX_HOME set on the
 * server process reach the CLI the same way they would from a shell.
 *
 * Read failures never advertise an update. Failed installed-plugin probes
 * carry detectionError so the settings UI can distinguish an unavailable
 * check from a genuinely missing plugin. Each check also reports probeFailed
 * internally, allowing the cache to retry failures sooner than real answers.
 * Failures resolving the latest version preserve the known installed version.
 *
 * The ordering trap (verified against both CLIs, see the plugin-update-detection
 * brain idea): `codex plugin add` installs from the marketplace *snapshot*,
 * so upgrading requires `marketplace upgrade` before `plugin add` — running
 * `plugin add` alone reinstalls from the stale snapshot, a silent no-op that
 * reports success. `applyPluginUpdate` always runs the marketplace refresh
 * first, for both CLIs, and never offers a path that skips it. That
 * invariant only holds *within* one call, though — a concurrent check or a
 * second update for the same agent type can still race the same on-disk
 * clone, which is what `createPluginStatusChecker`'s per-agent-type
 * serialization closes.
 *
 * Antigravity (`agy`) has no marketplace registry or `plugin update`
 * command: `agy plugin install <path>` stages a plugin directory into its
 * own config, and installing again replaces it. So the runner keeps its own
 * snapshot of the plugin source — a shallow, sparse git checkout of the
 * plugin's directory — and treats refreshing that checkout the way the other
 * CLIs treat a marketplace refresh: it must succeed before an install or
 * update, and the latest version is read from its manifest. Because agy
 * reports each plugin's skills, an install or update is only reported as
 * successful once `agy plugin list --json` shows the snapshot's version and
 * every skill in it.
 */
import path from "node:path";
import os from "node:os";
import { ANTIGRAVITY_PROCESS_ENV } from "../../host/engine-spec.js";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";

import { withEngineBinDir } from "@dispatch/runner/host/engine-bin-dir";
import type { PluginDescriptor } from "../../embedding.js";
import { runnerEmbedding } from "../../embedding.js";
import {
  type PluginStatus,
  type PluginUpdateResult,
  type PluginStatusChecker,
  isPluginEngine as isPluginAgentType,
  PLUGIN_ENGINES as PLUGIN_AGENT_TYPES,
  type PluginEngine as PluginAgentType,
} from "@dispatch/runner-protocol/plugin-engines";
import { compareSemver } from "./lib/compare-semver.js";
import { errorMessage } from "./lib/error-message.js";
import { runCommand, type CommandRunner } from "./lib/run-command.js";

export { isPluginAgentType, PLUGIN_AGENT_TYPES };
export type { PluginStatus, PluginUpdateResult, PluginStatusChecker };
export type { PluginAgentType };

/** The plugin, and the runner's checkout of its source for CLIs without a marketplace (Antigravity). */
export type PluginSource = {
  plugin: PluginDescriptor;
  /** Checkout root; the plugin lives at `<dir>/<plugin.source.directory>`. */
  dir: string;
  /** git binary used to clone and refresh it. */
  git: string;
  /** Repository to clone; defaults to the plugin's. Tests point it at a local repo. */
  repo?: string;
};

/**
 * The embedding's plugin and its checkout. An embedding that manages no
 * plugin has none: callers then pass a source of their own.
 */
export function defaultPluginSource(
  plugin: PluginDescriptor | undefined = runnerEmbedding().plugins[0]
): PluginSource {
  if (!plugin)
    throw new Error(
      "This runner's embedding manages no plugin; pass a plugin source."
    );
  return { plugin, dir: path.join(os.homedir(), plugin.checkout), git: "git" };
}

/** Minimal pino-shaped logger — matches `app.log.warn(obj, msg)` without importing Fastify's type into shared/. */
export type PluginStatusLogger = {
  warn: (obj: Record<string, unknown>, msg: string) => void;
};

const noopLogger: PluginStatusLogger = { warn: () => {} };

// `plugin list` is the first CLI call of a check, often the first in a
// while, and a cold `codex` start can take well over 10s before it answers
// (16s seen on a Mac after idle) — so it gets 30s. Once it has answered the
// CLI is warm, so `marketplace list` is a quick local read. `marketplace
// update`/`upgrade` does a real `git fetch` but is explicitly best-effort
// (falls back to whatever's already on disk on failure). A CLI that hangs
// outright holds a check for at most 30 + 15 + 10 = 55s.
const FIRST_CALL_TIMEOUT_MS = 30_000;
const LOCAL_TIMEOUT_MS = 10_000;
const MARKETPLACE_REFRESH_TIMEOUT_MS = 15_000;
// `plugin update -y` / `plugin add` are installs, not reads — they copy the
// plugin tree and rewrite config, and `claude plugin update` can touch the
// network too. Distinct (longer) budget from LOCAL_TIMEOUT_MS's read-only
// justification, so a slow disk/link doesn't turn a previously-succeeding
// install into a timeout.
const INSTALL_TIMEOUT_MS = 30_000;

// git's message when a killed fetch or reset left its lock file behind. Every
// later refresh of that checkout fails the same way, so the status probe
// reclones even a readable snapshot when it sees this, rather than pinning a
// stale latest version with no Update offered.
const STALE_GIT_LOCK = /Unable to create '[^']*\.lock': File exists/;
// Never let git stop to ask for credentials on a server with no terminal.
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" } as const;

function notInstalled(agentType: PluginAgentType): PluginStatus {
  return {
    agentType,
    installed: false,
    enabled: false,
    currentVersion: null,
    latestVersion: null,
    updateAvailable: false,
  };
}

function unknownStatus(
  agentType: PluginAgentType,
  missingCli = false
): PluginStatus {
  // A CLI that isn't on disk at all is the common case on a fresh machine;
  // say so plainly rather than hinting at plugin support.
  return {
    ...notInstalled(agentType),
    detectionError: missingCli
      ? "Could not find this CLI. Install it, then retry."
      : "Could not check this CLI's plugin status. Check that the CLI is installed and supports plugins, then retry.",
  };
}

type StepResult =
  | { stdout: string; error?: undefined }
  | {
      stdout?: undefined;
      error: string;
      /** The binary itself was not found (spawn ENOENT, under Node or Bun). */
      missing: boolean;
      /** The command was killed for exceeding its timeout. */
      timedOut: boolean;
    };

function stepFailed(
  r: StepResult
): r is Extract<StepResult, { error: string }> {
  return r.error !== undefined;
}

/**
 * Runs one CLI call and turns a rejection into a plain result instead of a
 * thrown error. `runCommand` rejects on any non-zero exit code (its default
 * `allowedExitCodes` is `[0]`) as well as on spawn errors and timeouts, so
 * `exitCode` is never anything but 0 on the resolved path — there is no
 * "resolved with a failing exit code" branch to check for.
 */
async function runStep(
  run: CommandRunner,
  bin: string,
  args: string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>
): Promise<StepResult> {
  try {
    // A CLI found outside PATH may be an npm script whose `node` sits only
    // beside it — the same PATH fix agent launches get.
    const pathEnv = path.isAbsolute(bin)
      ? { PATH: withEngineBinDir(process.env.PATH, bin) }
      : undefined;
    const env = pathEnv || extraEnv ? { ...extraEnv, ...pathEnv } : undefined;
    const result = await run(bin, args, { timeoutMs, env });
    return { stdout: result.stdout };
  } catch (err) {
    return {
      error: errorMessage(err),
      missing: (err as { code?: unknown } | null)?.code === "ENOENT",
      timedOut: (err as { timedOut?: unknown } | null)?.timedOut === true,
    };
  }
}

/**
 * Once `checkClaude`/`checkCodex` has already found the plugin in `plugin
 * list`, its marketplace entry — and this manifest inside it — should exist
 * too, so any failure to read it here is anomalous (a race with a concurrent
 * refresh, a corrupted clone, a permissions issue), not a legitimate "no
 * version" answer. Reports its own failure separately from "read fine, no
 * version field" so the caller can fold it into `probeFailed` rather than
 * caching a confident "no update" for an hour off an unreadable file.
 */
async function readManifestVersion(
  plugin: PluginDescriptor,
  marketplaceRoot: string,
  manifestSubdir: ".claude-plugin" | ".codex-plugin",
  logger: PluginStatusLogger
): Promise<{ version: string | null; failed: boolean }> {
  try {
    const raw = await readFile(
      path.join(
        marketplaceRoot,
        plugin.source.directory,
        manifestSubdir,
        "plugin.json"
      ),
      "utf8"
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    return {
      version: typeof parsed.version === "string" ? parsed.version : null,
      failed: false,
    };
  } catch (err) {
    logger.warn(
      { err, marketplaceRoot },
      "plugin manifest read failed; latest version unknown"
    );
    return { version: null, failed: true };
  }
}

/** `checkPluginStatusInternal`'s result: the status to show, plus whether it's a confident answer or a fail-open guess. */
type CheckOutcome = {
  status: PluginStatus;
  /**
   * True only when the check itself couldn't be trusted (a CLI spawn error,
   * a timeout, or `--json` output that didn't parse) — never true just
   * because the plugin genuinely isn't installed. The caching layer uses
   * this to avoid pinning a transient failure at the same TTL as a real
   * answer.
   */
  probeFailed: boolean;
  /** Skill names the CLI reported for the plugin (Antigravity only); null when it reported none. */
  skills?: string[] | null;
};

function updateAvailable(
  status: Pick<PluginStatus, "enabled" | "currentVersion" | "latestVersion">
): boolean {
  return (
    status.enabled &&
    status.currentVersion !== null &&
    status.latestVersion !== null &&
    compareSemver(status.latestVersion, status.currentVersion) > 0
  );
}

/**
 * Resolves the latest published version, and whether resolving it actually
 * succeeded. `version: null` alone is ambiguous (genuinely no version found
 * vs. couldn't tell), which is exactly the ambiguity `failed` exists to
 * remove — the caller needs it to avoid caching "no update" at the full TTL
 * off a probe that never really completed.
 */
async function readLatestVersion(
  plugin: PluginDescriptor,
  run: CommandRunner,
  bin: string,
  agentType: PluginAgentType,
  refreshMarketplace: boolean,
  logger: PluginStatusLogger
): Promise<{ version: string | null; failed: boolean }> {
  if (refreshMarketplace) {
    // Best-effort: a git fetch that fails just means we fall back to
    // whatever was already on disk from a previous refresh. Not fatal to
    // the check as a whole.
    const refresh = await runStep(
      run,
      bin,
      agentType === "claude"
        ? ["plugin", "marketplace", "update", plugin.marketplace.name]
        : [
            "plugin",
            "marketplace",
            "upgrade",
            plugin.marketplace.name,
            "--json",
          ],
      MARKETPLACE_REFRESH_TIMEOUT_MS
    );
    if (stepFailed(refresh)) {
      logger.warn(
        { err: refresh.error, agentType },
        "plugin marketplace refresh failed; reading last known snapshot"
      );
    }
  }

  const listResult = await runStep(
    run,
    bin,
    ["plugin", "marketplace", "list", "--json"],
    LOCAL_TIMEOUT_MS
  );
  if (stepFailed(listResult)) {
    logger.warn(
      { err: listResult.error, agentType },
      "plugin marketplace list failed; latest version unknown"
    );
    return { version: null, failed: true };
  }

  try {
    if (agentType === "claude") {
      const marketplaces = JSON.parse(listResult.stdout) as Array<{
        name?: unknown;
        installLocation?: unknown;
      }>;
      const mkt = marketplaces.find((m) => m.name === plugin.marketplace.name);
      // The plugin is already confirmed installed at this point (the caller
      // only reaches here after `plugin list` found it), so its marketplace
      // not showing up here is an inconsistent/unexpected state, not a
      // legitimate "no marketplace" answer — treat it the same as a probe
      // failure rather than caching it as a confident one.
      if (!mkt || typeof mkt.installLocation !== "string") {
        logger.warn(
          { agentType },
          "installed plugin's marketplace missing from marketplace list; latest version unknown"
        );
        return { version: null, failed: true };
      }
      return await readManifestVersion(
        plugin,
        mkt.installLocation,
        ".claude-plugin",
        logger
      );
    }
    const parsed = JSON.parse(listResult.stdout) as {
      marketplaces?: Array<{ name?: unknown; root?: unknown }>;
    };
    const mkt = parsed.marketplaces?.find(
      (m) => m.name === plugin.marketplace.name
    );
    if (!mkt || typeof mkt.root !== "string") {
      logger.warn(
        { agentType },
        "installed plugin's marketplace missing from marketplace list; latest version unknown"
      );
      return { version: null, failed: true };
    }
    return await readManifestVersion(plugin, mkt.root, ".codex-plugin", logger);
  } catch (err) {
    logger.warn(
      { err, agentType },
      "plugin marketplace list output didn't parse; latest version unknown"
    );
    return { version: null, failed: true };
  }
}

async function checkClaude(
  plugin: PluginDescriptor,
  bin: string,
  run: CommandRunner,
  refreshMarketplace: boolean,
  logger: PluginStatusLogger
): Promise<CheckOutcome> {
  const listResult = await runStep(
    run,
    bin,
    ["plugin", "list", "--json"],
    FIRST_CALL_TIMEOUT_MS
  );
  if (stepFailed(listResult)) {
    logger.warn(
      { err: listResult.error },
      "claude plugin list failed; reporting status unavailable"
    );
    return {
      status: unknownStatus("claude", listResult.missing),
      probeFailed: true,
    };
  }

  let installed: Array<{ id?: unknown; version?: unknown; enabled?: unknown }>;
  try {
    installed = JSON.parse(listResult.stdout);
    if (!Array.isArray(installed)) throw new Error("Invalid plugin list");
  } catch (err) {
    logger.warn(
      { err },
      "claude plugin list output didn't parse; reporting status unavailable"
    );
    return { status: unknownStatus("claude"), probeFailed: true };
  }

  const entry = installed.find((p) => p.id === plugin.id);
  if (!entry) return { status: notInstalled("claude"), probeFailed: false };

  const currentVersion =
    typeof entry.version === "string" ? entry.version : null;
  const enabled = entry.enabled === true;
  const latest = await readLatestVersion(
    plugin,
    run,
    bin,
    "claude",
    refreshMarketplace,
    logger
  );

  const partial = { enabled, currentVersion, latestVersion: latest.version };
  return {
    status: {
      agentType: "claude",
      installed: true,
      enabled,
      currentVersion,
      latestVersion: latest.version,
      updateAvailable: updateAvailable(partial),
    },
    // We already have a confident "installed" answer at this point — a
    // failure to resolve the *latest* version doesn't change that, but it
    // does mean `updateAvailable: false` here isn't a confident "no update",
    // just "couldn't tell". Fold it into probeFailed so that reads as a
    // short-TTL guess rather than a real answer.
    probeFailed: latest.failed,
  };
}

async function checkCodex(
  plugin: PluginDescriptor,
  bin: string,
  run: CommandRunner,
  refreshMarketplace: boolean,
  logger: PluginStatusLogger
): Promise<CheckOutcome> {
  // Codex 0.174 also queries the remote marketplace on `plugin list`, a call
  // that can hang with no timeout of its own. Only the installed list is
  // needed, so skip that step. A Codex that rejects the flag, or ignores it
  // and answers with something unusable, gets the plain command instead; a
  // timeout or a missing CLI is not retried.
  const parseList = (stdout: string) => {
    const parsed = JSON.parse(stdout) as {
      installed?: Array<{
        pluginId?: unknown;
        version?: unknown;
        enabled?: unknown;
      }>;
    };
    if (!Array.isArray(parsed.installed))
      throw new Error("Invalid plugin list");
    return parsed.installed.find((p) => p.pluginId === plugin.id);
  };
  let listArgs = ["plugin", "list", "--json", "--disable", "remote_plugin"];
  let listResult = await runStep(run, bin, listArgs, FIRST_CALL_TIMEOUT_MS);
  let entry:
    | { pluginId?: unknown; version?: unknown; enabled?: unknown }
    | undefined;
  let parseError: unknown;
  const attempt = () => {
    parseError = undefined;
    if (stepFailed(listResult)) return;
    try {
      entry = parseList(listResult.stdout);
    } catch (err) {
      parseError = err;
    }
  };
  attempt();
  if (
    (stepFailed(listResult) && !listResult.missing && !listResult.timedOut) ||
    parseError !== undefined
  ) {
    listArgs = ["plugin", "list", "--json"];
    listResult = await runStep(run, bin, listArgs, FIRST_CALL_TIMEOUT_MS);
    attempt();
  }
  if (stepFailed(listResult)) {
    logger.warn(
      {
        err: listResult.error,
        command: [bin, ...listArgs].join(" "),
        timedOut: listResult.timedOut,
        timeoutMs: FIRST_CALL_TIMEOUT_MS,
      },
      "codex plugin list failed; reporting status unavailable"
    );
    return {
      status: unknownStatus("codex", listResult.missing),
      probeFailed: true,
    };
  }
  if (parseError !== undefined) {
    logger.warn(
      { err: parseError, command: [bin, ...listArgs].join(" ") },
      "codex plugin list output didn't parse; reporting status unavailable"
    );
    return { status: unknownStatus("codex"), probeFailed: true };
  }
  if (!entry) return { status: notInstalled("codex"), probeFailed: false };

  const currentVersion =
    typeof entry.version === "string" ? entry.version : null;
  const enabled = entry.enabled === true;
  const latest = await readLatestVersion(
    plugin,
    run,
    bin,
    "codex",
    refreshMarketplace,
    logger
  );

  const partial = { enabled, currentVersion, latestVersion: latest.version };
  return {
    status: {
      agentType: "codex",
      installed: true,
      enabled,
      currentVersion,
      latestVersion: latest.version,
      updateAvailable: updateAvailable(partial),
    },
    probeFailed: latest.failed,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Brings the runner's checkout of the plugin source up to date. An existing
 * checkout is fast-forwarded in place; a missing or unusable one is cloned
 * fresh into a staging sibling and swapped in only once complete, so a
 * failed clone never destroys the last good snapshot. Returns command
 * labels without local paths — they reach the client on failure.
 *
 * `repair` decides whether a failed fetch or reset falls through to that
 * reclone. Install and update always repair. The status probe repairs only a
 * snapshot it can't read: offline, a reclone would just fail again after
 * another network timeout, and the probe already falls back to the snapshot
 * on disk while the whole plugins section waits on it.
 */
async function refreshPluginSource(
  run: CommandRunner,
  source: PluginSource,
  logger: PluginStatusLogger,
  opts: { repair: boolean }
): Promise<{ ranCommands: string[]; error: string | null }> {
  const ranCommands: string[] = [];
  if (await pathExists(path.join(source.dir, ".git"))) {
    ranCommands.push(`git fetch origin ${source.plugin.source.branch}`);
    const fetched = await runStep(
      run,
      source.git,
      [
        "-C",
        source.dir,
        "fetch",
        "--depth",
        "1",
        "origin",
        source.plugin.source.branch,
      ],
      MARKETPLACE_REFRESH_TIMEOUT_MS,
      GIT_ENV
    );
    if (!stepFailed(fetched)) {
      ranCommands.push("git reset --hard FETCH_HEAD");
      // A blob-filtered clone downloads changed files lazily here, so this
      // is a network step, not a local one.
      const reset = await runStep(
        run,
        source.git,
        ["-C", source.dir, "reset", "--hard", "FETCH_HEAD"],
        MARKETPLACE_REFRESH_TIMEOUT_MS,
        GIT_ENV
      );
      if (!stepFailed(reset)) return { ranCommands, error: null };
      logger.warn({ err: reset.error }, "plugin source reset failed");
      if (!opts.repair && !STALE_GIT_LOCK.test(reset.error))
        return { ranCommands, error: reset.error };
    } else {
      logger.warn({ err: fetched.error }, "plugin source fetch failed");
      if (!opts.repair && !STALE_GIT_LOCK.test(fetched.error))
        return { ranCommands, error: fetched.error };
    }
  }

  const staging = `${source.dir}.staging-${process.pid}-${Date.now()}`;
  try {
    await mkdir(path.dirname(source.dir), { recursive: true });
    ranCommands.push(`git clone --sparse ${source.plugin.marketplace.source}`);
    const cloned = await runStep(
      run,
      source.git,
      [
        "clone",
        "--depth",
        "1",
        "--filter=blob:none",
        "--sparse",
        "--branch",
        source.plugin.source.branch,
        source.repo ?? source.plugin.source.repo,
        staging,
      ],
      INSTALL_TIMEOUT_MS,
      GIT_ENV
    );
    if (stepFailed(cloned)) throw new Error(cloned.error);
    ranCommands.push(
      `git sparse-checkout set ${source.plugin.source.directory}`
    );
    // The clone fetched no blobs; this is what downloads the plugin's files.
    const sparse = await runStep(
      run,
      source.git,
      ["-C", staging, "sparse-checkout", "set", source.plugin.source.directory],
      INSTALL_TIMEOUT_MS,
      GIT_ENV
    );
    if (stepFailed(sparse)) throw new Error(sparse.error);
    await rm(source.dir, { recursive: true, force: true });
    await rename(staging, source.dir);
    return { ranCommands, error: null };
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    logger.warn({ err }, "plugin source clone failed");
    return { ranCommands, error: errorMessage(err) };
  }
}

function sourceManifestPath(source: PluginSource): string {
  return path.join(
    source.dir,
    source.plugin.source.directory,
    ".claude-plugin",
    "plugin.json"
  );
}

/** The snapshot's plugin version and skill names; null when it can't be read. */
async function readPluginSource(
  source: PluginSource,
  logger: PluginStatusLogger
): Promise<{ version: string; skills: string[] } | null> {
  const manifest = await readManifestVersion(
    source.plugin,
    source.dir,
    ".claude-plugin",
    logger
  );
  if (manifest.failed || manifest.version === null) return null;
  try {
    const entries = await readdir(
      path.join(source.dir, source.plugin.source.directory, "skills"),
      { withFileTypes: true }
    );
    const skills = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    return skills.length > 0 ? { version: manifest.version, skills } : null;
  } catch (err) {
    logger.warn({ err }, "plugin source skills unreadable");
    return null;
  }
}

type AntigravityEntry = {
  name?: unknown;
  version?: unknown;
  enabled?: unknown;
  skills?: unknown;
};

async function checkAntigravity(
  bin: string,
  run: CommandRunner,
  refreshSource: boolean,
  logger: PluginStatusLogger,
  source: PluginSource
): Promise<CheckOutcome> {
  const listResult = await runStep(
    run,
    bin,
    ["plugin", "list", "--json"],
    FIRST_CALL_TIMEOUT_MS,
    ANTIGRAVITY_PROCESS_ENV
  );
  if (stepFailed(listResult)) {
    logger.warn(
      { err: listResult.error },
      "agy plugin list failed; reporting status unavailable"
    );
    return {
      status: unknownStatus("antigravity", listResult.missing),
      probeFailed: true,
    };
  }

  let entry: AntigravityEntry | undefined;
  try {
    const parsed = JSON.parse(listResult.stdout) as unknown;
    if (!Array.isArray(parsed)) throw new Error("Invalid plugin list");
    entry = (parsed as AntigravityEntry[]).find(
      (p) => p?.name === source.plugin.name
    );
  } catch (err) {
    logger.warn(
      { err },
      "agy plugin list output didn't parse; reporting status unavailable"
    );
    return { status: unknownStatus("antigravity"), probeFailed: true };
  }
  if (!entry)
    return { status: notInstalled("antigravity"), probeFailed: false };

  const currentVersion =
    typeof entry.version === "string" ? entry.version : null;
  const enabled = entry.enabled === true;
  const skills = Array.isArray(entry.skills)
    ? entry.skills.filter((s): s is string => typeof s === "string")
    : null;

  if (refreshSource) {
    // Best-effort, like a marketplace refresh: fall back to the last
    // snapshot on disk when the network is unavailable.
    const refreshed = await refreshPluginSource(run, source, logger, {
      repair: !(await pathExists(sourceManifestPath(source))),
    });
    if (refreshed.error) {
      logger.warn(
        { err: refreshed.error },
        "plugin source refresh failed; reading last known snapshot"
      );
    }
  }
  const latest = await readManifestVersion(
    source.plugin,
    source.dir,
    ".claude-plugin",
    logger
  );

  const partial = { enabled, currentVersion, latestVersion: latest.version };
  return {
    status: {
      agentType: "antigravity",
      installed: true,
      enabled,
      currentVersion,
      latestVersion: latest.version,
      updateAvailable: updateAvailable(partial),
      ...(skills ? { skillCount: skills.length } : {}),
    },
    skills,
    probeFailed: latest.failed,
  };
}

/**
 * agy stages a plugin directory into its own config and replaces it when
 * the same plugin is installed again, so install and update are one
 * command against a freshly refreshed source. The result counts only once
 * agy itself reports the source's version and every one of its skills —
 * a successful exit alone could still leave a stale or partial copy.
 */
async function applyAntigravityPlugin(
  bin: string,
  run: CommandRunner,
  logger: PluginStatusLogger,
  action: "update" | "install",
  source: PluginSource
): Promise<PluginUpdateResult> {
  const recheck = async (
    ranCommands: string[],
    error: string,
    refresh: boolean
  ): Promise<PluginUpdateResult> => {
    const outcome = await checkAntigravity(bin, run, refresh, logger, source);
    return {
      status: outcome.status,
      ranCommands,
      error,
      probeFailed: outcome.probeFailed,
    };
  };

  const refreshed = await refreshPluginSource(run, source, logger, {
    repair: true,
  });
  if (refreshed.error) {
    return await recheck(
      refreshed.ranCommands,
      `Failed to download the ${source.plugin.label} plugin.`,
      false
    );
  }
  const ranCommands = [...refreshed.ranCommands];
  const expected = await readPluginSource(source, logger);
  if (!expected) {
    return await recheck(
      ranCommands,
      `The downloaded ${source.plugin.label} plugin is unreadable. Please retry.`,
      false
    );
  }

  // The client sees ranCommands, so name the source rather than its path.
  ranCommands.push(`plugin install <${source.plugin.name} plugin source>`);
  const installed = await runStep(
    run,
    bin,
    [
      "plugin",
      "install",
      path.join(source.dir, source.plugin.source.directory),
    ],
    INSTALL_TIMEOUT_MS,
    ANTIGRAVITY_PROCESS_ENV
  );
  if (stepFailed(installed)) {
    logger.warn({ err: installed.error, action }, "agy plugin install failed");
    return await recheck(
      ranCommands,
      action === "install"
        ? "Failed to install the plugin."
        : "Failed to update the plugin.",
      false
    );
  }

  ranCommands.push("plugin list --json");
  const outcome = await checkAntigravity(bin, run, false, logger, source);
  const { status } = outcome;
  let error: string | null = null;
  if (status.detectionError) {
    error = "Installed, but Antigravity's plugin list could not be read.";
  } else if (!status.installed) {
    error = "Antigravity does not list the plugin after installing it.";
  } else if (status.currentVersion !== expected.version) {
    error = `Antigravity reports v${status.currentVersion ?? "unknown"}, expected v${expected.version}.`;
  } else if (outcome.skills === null || outcome.skills === undefined) {
    error = "Antigravity did not report the plugin's skills.";
  } else {
    const loaded = new Set(outcome.skills);
    const missing = expected.skills.filter((skill) => !loaded.has(skill));
    if (missing.length > 0) {
      error = `Antigravity is missing skills: ${missing.join(", ")}.`;
    }
  }
  if (error) {
    logger.warn({ action, status, error }, "agy plugin verification failed");
  }
  return {
    status,
    ranCommands,
    error,
    // An unverified result shouldn't sit in the cache for an hour.
    probeFailed: outcome.probeFailed || error !== null,
  };
}

async function checkPluginStatusInternal(
  agentType: PluginAgentType,
  bin: string,
  commandRunner: CommandRunner,
  refreshMarketplace: boolean,
  logger: PluginStatusLogger,
  source: PluginSource
): Promise<CheckOutcome> {
  try {
    switch (agentType) {
      case "claude":
        return await checkClaude(
          source.plugin,
          bin,
          commandRunner,
          refreshMarketplace,
          logger
        );
      case "codex":
        return await checkCodex(
          source.plugin,
          bin,
          commandRunner,
          refreshMarketplace,
          logger
        );
      case "antigravity":
        return await checkAntigravity(
          bin,
          commandRunner,
          refreshMarketplace,
          logger,
          source
        );
    }
  } catch (err) {
    logger.warn(
      { err, agentType },
      "plugin status check threw; reporting status unavailable"
    );
    return { status: unknownStatus(agentType), probeFailed: true };
  }
}

/** Detects install state and update availability. Never throws — failed installation probes carry detectionError. */
export async function checkPluginStatus(
  agentType: PluginAgentType,
  bin: string,
  commandRunner: CommandRunner = runCommand,
  logger: PluginStatusLogger = noopLogger,
  source: PluginSource = defaultPluginSource()
): Promise<PluginStatus> {
  const outcome = await checkPluginStatusInternal(
    agentType,
    bin,
    commandRunner,
    true,
    logger,
    source
  );
  return outcome.status;
}

/**
 * Installs or updates in the verified safe order — marketplace refresh THEN
 * plugin update/add — for both CLIs, then re-checks so the caller gets a
 * fresh status back (the affordance clears without a second round trip).
 * The re-check skips its own marketplace refresh: the step above just did
 * one, and refreshing again would both double the network round trip and
 * risk comparing the just-installed version against a snapshot newer than
 * the one it was actually installed from.
 */
export async function applyPluginUpdate(
  agentType: PluginAgentType,
  bin: string,
  commandRunner: CommandRunner = runCommand,
  logger: PluginStatusLogger = noopLogger,
  action: "update" | "install" = "update",
  source: PluginSource = defaultPluginSource()
): Promise<PluginUpdateResult> {
  if (agentType === "antigravity") {
    return await applyAntigravityPlugin(
      bin,
      commandRunner,
      logger,
      action,
      source
    );
  }
  const { plugin } = source;
  const steps: Array<{
    friendlyError: string;
    args: string[];
    timeoutMs: number;
  }> =
    agentType === "claude"
      ? [
          {
            friendlyError: `Failed to refresh the ${plugin.marketplace.name} marketplace.`,
            args: ["plugin", "marketplace", "update", plugin.marketplace.name],
            timeoutMs: MARKETPLACE_REFRESH_TIMEOUT_MS,
          },
          {
            friendlyError: "Failed to update the plugin.",
            args:
              action === "install"
                ? ["plugin", "install", plugin.id]
                : ["plugin", "update", plugin.id, "-y"],
            timeoutMs: INSTALL_TIMEOUT_MS,
          },
        ]
      : [
          {
            friendlyError: `Failed to refresh the ${plugin.marketplace.name} marketplace.`,
            args: [
              "plugin",
              "marketplace",
              "upgrade",
              plugin.marketplace.name,
              "--json",
            ],
            timeoutMs: MARKETPLACE_REFRESH_TIMEOUT_MS,
          },
          {
            // Ordering trap: this must never run without the marketplace
            // refresh immediately above it having actually completed — see
            // the module docblock. Structuring both CLIs' steps as one
            // ordered array with no shared "run just this step" helper is
            // what keeps that structurally true here.
            friendlyError: "Failed to update the plugin.",
            args: ["plugin", "add", plugin.id],
            timeoutMs: INSTALL_TIMEOUT_MS,
          },
        ];

  if (action === "install") {
    // Register only when absent: adding an existing marketplace can fail.
    const listed = await runStep(
      commandRunner,
      bin,
      ["plugin", "marketplace", "list", "--json"],
      FIRST_CALL_TIMEOUT_MS
    );
    let registered = false;
    try {
      if (stepFailed(listed)) throw new Error(listed.error);
      const parsed = JSON.parse(listed.stdout);
      const marketplaces =
        agentType === "claude" ? parsed : parsed.marketplaces;
      if (!Array.isArray(marketplaces))
        throw new Error("Invalid marketplace list");
      registered = marketplaces.some(
        (entry) => entry.name === plugin.marketplace.name
      );
    } catch {
      const outcome = await checkPluginStatusInternal(
        agentType,
        bin,
        commandRunner,
        false,
        logger,
        source
      );
      return {
        status: outcome.status,
        ranCommands: ["plugin marketplace list --json"],
        error: "Could not check registered marketplaces. Please retry.",
        probeFailed: outcome.probeFailed,
      };
    }
    if (!registered) {
      steps.unshift({
        friendlyError: `Failed to register the ${plugin.label} marketplace.`,
        args: ["plugin", "marketplace", "add", plugin.marketplace.source],
        timeoutMs: INSTALL_TIMEOUT_MS,
      });
    }
    steps[steps.length - 1]!.friendlyError = "Failed to install the plugin.";
  }

  const ranCommands: string[] = [];
  for (const step of steps) {
    ranCommands.push(step.args.join(" "));
    const result = await runStep(commandRunner, bin, step.args, step.timeoutMs);
    if (stepFailed(result)) {
      logger.warn(
        { err: result.error, agentType, step: step.args.join(" ") },
        "plugin update step failed"
      );
      // Re-check with a fresh refresh: if the marketplace-refresh step
      // itself is what failed, the on-disk snapshot may still be stale, and
      // we don't otherwise know whether it happened.
      const outcome = await checkPluginStatusInternal(
        agentType,
        bin,
        commandRunner,
        true,
        logger,
        source
      );
      return {
        status: outcome.status,
        ranCommands,
        error: step.friendlyError,
        probeFailed: outcome.probeFailed,
      };
    }
  }

  // All steps succeeded, so the marketplace was just refreshed before install
  // or update — re-refreshing here would double the network round trip and risk
  // comparing the just-installed version against a snapshot newer than the
  // one it was actually installed from.
  const outcome = await checkPluginStatusInternal(
    agentType,
    bin,
    commandRunner,
    false,
    logger,
    source
  );
  return {
    status: outcome.status,
    ranCommands,
    error: null,
    probeFailed: outcome.probeFailed,
  };
}

// A real answer is cached for an hour (each check does a git fetch, so
// that's the cost being amortized). A probe failure — the CLI timed out, the
// binary wasn't on PATH, `--json` output didn't parse — is cached for only a
// minute, so a transient blip doesn't silence the nudge until a server
// restart the way a flat TTL would.
const SUCCESS_TTL_MS = 60 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;

/** Commands use the same embedding descriptor and ordering as managed installation. */
export function pluginManualCommand(
  plugin: PluginDescriptor,
  engine: PluginAgentType,
  installed: boolean
): string {
  const quote = (value: string) =>
    /^[a-zA-Z0-9_./:@-]+$/.test(value)
      ? value
      : "'" + value.replaceAll("'", "'\"'\"'") + "'";
  if (engine === "antigravity")
    return (
      'dir="$(mktemp -d)" && git clone --depth 1 ' +
      quote(plugin.source.repo) +
      ' "$dir" && agy plugin install "$dir"/' +
      quote(plugin.source.directory)
    );
  const prefix = engine + " plugin ";
  const commands = installed
    ? []
    : [prefix + "marketplace add " + quote(plugin.marketplace.source)];
  commands.push(
    prefix +
      "marketplace " +
      (engine === "codex" ? "upgrade " : "update ") +
      quote(plugin.marketplace.name)
  );
  commands.push(
    prefix +
      (engine === "codex" ? "add " : installed ? "update " : "install ") +
      quote(plugin.id)
  );
  return commands.join("\n");
}

/**
 * Owns the status cache and the per-agent-type serialization — the seam
 * this belongs at, not in the route handler, since both are properties of
 * "checking/updating the plugin" (expensive, and touches a shared on-disk
 * clone) rather than of HTTP. Modeled on `createCheckIsAdmin` in
 * server/release-helpers.ts, the existing example of a closure-cached shell
 * check in this codebase.
 *
 * `getStatus` and `update` for the same `agentType` share one in-flight
 * promise chain, so a check can never run concurrently with an update (or
 * with another check) against the same on-disk marketplace clone — closing
 * the window where a concurrent `marketplace upgrade` rewrites the snapshot
 * directory out from under a `plugin add`/`plugin update` reading it, or
 * under a `readManifestVersion` read.
 */
export function createPluginStatusChecker(deps: {
  binFor: (agentType: PluginAgentType) => string | Promise<string>;
  commandRunner?: CommandRunner;
  logger?: PluginStatusLogger;
  now?: () => number;
  plugin?: PluginDescriptor;
  pluginSource?: PluginSource;
}): PluginStatusChecker {
  const run = deps.commandRunner ?? runCommand;
  const source = deps.pluginSource ?? defaultPluginSource(deps.plugin);
  const logger = deps.logger ?? noopLogger;
  const now = deps.now ?? Date.now;
  const cache = new Map<
    PluginAgentType,
    { status: PluginStatus; expiresAt: number }
  >();
  const inFlight = new Map<PluginAgentType, Promise<unknown>>();

  function serialize<T>(
    agentType: PluginAgentType,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = inFlight.get(agentType) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    inFlight.set(
      agentType,
      next.then(
        () => {},
        () => {}
      )
    );
    return next;
  }

  async function getStatus(
    agentType: PluginAgentType,
    opts: { forceRefresh?: boolean } = {}
  ): Promise<PluginStatus> {
    const cached = cache.get(agentType);
    if (!opts.forceRefresh && cached && now() < cached.expiresAt) {
      return cached.status;
    }
    return await serialize(agentType, async () => {
      // Another caller may have refreshed the cache while this one waited
      // for the per-agent-type lock — recheck before spawning again.
      const fresh = cache.get(agentType);
      if (!opts.forceRefresh && fresh && now() < fresh.expiresAt) {
        return fresh.status;
      }
      const outcome = await checkPluginStatusInternal(
        agentType,
        await deps.binFor(agentType),
        run,
        true,
        logger,
        source
      );
      outcome.status.manualCommand = outcome.status.detectionError
        ? undefined
        : pluginManualCommand(
            source.plugin,
            agentType,
            outcome.status.installed
          );
      cache.set(agentType, {
        status: outcome.status,
        expiresAt:
          now() + (outcome.probeFailed ? FAILURE_TTL_MS : SUCCESS_TTL_MS),
      });
      return outcome.status;
    });
  }

  async function update(
    agentType: PluginAgentType,
    action: "update" | "install" = "update"
  ): Promise<PluginUpdateResult> {
    return await serialize(agentType, async () => {
      const result = await applyPluginUpdate(
        agentType,
        await deps.binFor(agentType),
        run,
        logger,
        action,
        source
      );
      result.status.manualCommand = result.status.detectionError
        ? undefined
        : pluginManualCommand(
            source.plugin,
            agentType,
            result.status.installed
          );
      cache.set(agentType, {
        status: result.status,
        // The post-update re-check is the probe most likely to fail (it
        // runs immediately after an install that may still be settling) —
        // give it the same probeFailed-aware TTL as getStatus rather than
        // pinning a failed re-check at the full hour.
        expiresAt:
          now() + (result.probeFailed ? FAILURE_TTL_MS : SUCCESS_TTL_MS),
      });
      return result;
    });
  }

  return {
    getStatus,
    update,
    install: (agentType) => update(agentType, "install"),
  };
}
