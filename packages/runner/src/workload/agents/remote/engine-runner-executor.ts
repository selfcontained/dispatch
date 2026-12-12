import { runEngineProbe } from "../../shared/process/engine-probes.js";
import { probeAntigravityStatusLine } from "../antigravity-statusline.js";
import { runnerEmbedding } from "../../../embedding.js";
import { engineCompatibilityError } from "../../../host/engine-compatibility.js";
import { ANTIGRAVITY_PROCESS_ENV } from "../../../host/engine-spec.js";
import type { EngineBins } from "@dispatch/runner-protocol/host";
import {
  createProviderPlansReporter,
  consumeCodexLimitReset,
  CodexResetError,
  type ProviderPlanOptions,
} from "../provider-plans.js";
import { createInterface } from "node:readline";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  type EngineHostCall,
  type EngineHostCallName,
} from "@dispatch/runner-protocol/engine-management";
import { type Installation } from "../engine-updates.js";
import {
  RunnerEngineUpdates,
  fileUpdateJournal,
  fileUpdateRuntime,
} from "../engine-update-operations.js";
import {
  createPluginStatusChecker,
  isPluginAgentType,
  type PluginStatusChecker,
} from "../../shared/plugin-status.js";
import { findEngineBin } from "../engine-availability.js";
import { executionArgs, setpriv } from "./workload-identity.js";
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { chown, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { RunnerEngine } from "@dispatch/runner-protocol";
import {
  RunnerCallError,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";
import {
  RUNNER_ENGINES,
  type EngineInventoryEntry,
  type EngineLoginView,
  type EngineSupportedAction,
  ENGINE_INSTALL_COMMANDS,
  ENGINE_OPERATION_SUPPORT,
} from "@dispatch/runner-protocol/engine-management";

import type { AcpEngineId } from "@dispatch/runner-protocol/host";
import { engineStatuses, withEngineVersions } from "../engine-availability.js";
import {
  EngineLogins,
  isLoginEngine,
  loginScript,
  type EngineLoginDeps,
} from "../engine-login.js";
import { inspectInstallation, withEngineUpdates } from "../engine-updates.js";

/** Official installers run only in the runner workload, under its identity. */
export function defaultEngineInstall(engine: RunnerEngine): ManagedCommand {
  // pipefail preserves download failures instead of accepting an empty script.
  if (engine === "antigravity")
    return {
      executable: "/bin/bash",
      args: ["-o", "pipefail", "-c", ENGINE_INSTALL_COMMANDS.antigravity],
    };
  const packages: Record<Exclude<RunnerEngine, "antigravity">, string> = {
    claude: "@anthropic-ai/claude-code",
    codex: "@openai/codex",
    opencode: "@opencode/cli",
  };
  return {
    executable: "npm",
    args: ["install", "--global", packages[engine] + "@latest"],
  };
}

/**
 * One engine's installation, and the install or update it offers: the half
 * of an inventory row each platform answers its own way (T29).
 */
export type EngineInstallation = {
  path?: string | null;
  id: RunnerEngine;
  installed: boolean;
  version: string | null;
  actions: EngineSupportedAction[];
  detail?: string;
  issue?: string;
  compatibilityError?: string;
};

/** What an `engine.list` asked for; each part costs probes of its own. */
export type EngineListParts = {
  version: boolean;
  actions: boolean;
  signIn: boolean;
};

export type EngineWorkloadPlatform = {
  providerOptions?: ProviderPlanOptions;
  models?: (request: Req<"engine.models">) => Promise<Res<"engine.models">>;
  plugins?: ReadonlyMap<string, PluginStatusChecker>;
  inspectUpdate?: (
    engine: string,
    action?: "install" | "update",
    presentation?: boolean
  ) => Promise<
    Installation & { status?: Res<"engine.status">["engines"][number] }
  >;
  /** Every engine's installation, with only the parts asked for. */
  installations(parts: EngineListParts): Promise<EngineInstallation[]>;
  /** How this platform finds and runs an engine's CLI for a sign-in. */
  logins: EngineLoginDeps;
};

const notFound = () =>
  new RunnerCallError({ code: "not_found", message: "Sign-in not found." });

/**
 * The engine inventory (`engine.list`) and sign-in (`engine.login.*`) every
 * runner serves, the local child and enrolled runners alike: the platform
 * says what is installed and how a CLI runs; the sign-in, and which rows
 * offer it, are the same everywhere.
 */
export class EngineWorkload {
  onLoginUpdate(listener: (login: EngineLoginView) => void): () => void {
    return this.logins.subscribe(listener);
  }
  private updateHost?: RunnerEngineUpdates;
  private updateInitialization?: Promise<void>;
  private updateRoot?: string;
  private updateRuntime?: ReturnType<typeof fileUpdateRuntime>;
  async initializeUpdates(
    root: string,
    runtime = fileUpdateRuntime(root)
  ): Promise<void> {
    this.updateRoot = root;
    this.updateRuntime = runtime;
    if (this.updateHost) return;
    if (this.updateInitialization) return this.updateInitialization;
    const host = new RunnerEngineUpdates(
      fileUpdateJournal(root),
      runtime,
      async (engine, action) => {
        if (!this.platform.inspectUpdate)
          throw new RunnerCallError({
            code: "unsupported",
            message: "Engine updates unavailable.",
          });
        return this.platform.inspectUpdate(engine, action);
      }
    );
    this.updateInitialization = host
      .initialize()
      .then(() => {
        this.updateHost = host;
      })
      .catch(() => {
        host.close();
        console.error(
          "Engine update journal is unavailable; other runner capabilities remain available."
        );
      })
      .finally(() => {
        this.updateInitialization = undefined;
      });
    return this.updateInitialization;
  }
  private async updates() {
    if (!this.updateHost && this.updateRoot)
      await this.initializeUpdates(this.updateRoot, this.updateRuntime);
    if (!this.updateHost)
      throw new RunnerCallError({
        code: "unavailable",
        message: "Engine update state is unavailable. Check runner storage.",
      });
    return this.updateHost;
  }
  private readonly logins: EngineLogins;
  private readonly providerPlans: ReturnType<
    typeof createProviderPlansReporter
  >;

  constructor(private readonly platform: EngineWorkloadPlatform) {
    this.providerPlans = createProviderPlansReporter({
      ...platform.providerOptions,
      antigravitySignedIn:
        platform.providerOptions?.antigravitySignedIn ??
        (async () =>
          (await this.logins.status("antigravity", { force: true })).signedIn ??
          null),
    });
    this.logins = new EngineLogins({
      ...platform.logins,
      cachedAntigravityStatus: () => this.providerPlans.antigravityStatus(),
      onAntigravitySignedIn: () => {
        this.providerPlans.invalidateAntigravity();
        platform.logins.onAntigravitySignedIn?.();
      },
    });
  }

  async models(request: Req<"engine.models">): Promise<Res<"engine.models">> {
    if (
      !RUNNER_ENGINES.includes(request.engine as RunnerEngine) ||
      !this.platform.models
    )
      throw new RunnerCallError({
        code: "unsupported",
        message: "Engine model listing unavailable.",
      });
    return this.platform.models(request);
  }

  usage(request: Req<"engine.usage">) {
    if (request.invalidateAntigravity)
      this.providerPlans.invalidateAntigravity();
    return this.providerPlans(request);
  }
  async quotaReset(
    request: Req<"engine.quota.reset">
  ): Promise<Res<"engine.quota.reset">> {
    try {
      const outcome = await consumeCodexLimitReset({
        ...this.platform.providerOptions,
        requestId: request.requestId,
      });
      this.providerPlans.invalidate();
      return outcome;
    } catch (error) {
      // A failed spend may have reached the provider too.
      this.providerPlans.invalidate();
      if (error instanceof CodexResetError)
        return {
          code: "",
          windowsReset: 0,
          error: { reason: error.reason, message: error.message },
        };
      throw error;
    }
  }

  async status(_request: Req<"engine.status">): Promise<Res<"engine.status">> {
    if (!this.platform.inspectUpdate)
      throw new RunnerCallError({
        code: "unsupported",
        message: "Engine status unavailable.",
      });
    const entries = await this.platform.installations({
      version: false,
      actions: false,
      signIn: false,
    });
    return {
      updateBlocked: this.updateHost
        ? await this.updateHost.blocked().catch(() => true)
        : true,
      engines: await Promise.all(
        entries.map(async (entry) => {
          const plan = await this.platform.inspectUpdate!(
            entry.id,
            undefined,
            true
          );
          if (!plan.status) throw new Error("Incomplete engine status result.");
          return plan.status;
        })
      ),
    };
  }
  async update(request: Req<"engine.update">) {
    return (await this.updates()).start(request, "update");
  }
  async install(request: Req<"engine.install">) {
    return (await this.updates()).start(request, "install");
  }
  async operation(request: Req<"engine.operation">) {
    return (await this.updates()).operation(request);
  }

  private pluginEngine(request: { engine: string; plugin: string }) {
    if (
      !isPluginAgentType(request.engine) ||
      !this.platform.plugins?.has(request.plugin)
    )
      throw new RunnerCallError({
        code: "unsupported",
        message: "Plugin is unavailable.",
      });
    return {
      engine: request.engine,
      checker: this.platform.plugins.get(request.plugin)!,
    };
  }
  async pluginStatus(
    request: Req<"engine.plugin.status">
  ): Promise<Res<"engine.plugin.status">> {
    const { engine, checker } = this.pluginEngine(request);
    const status = await checker.getStatus(engine, {
      forceRefresh: request.refresh,
    });
    return { ...status, actions: status.installed ? ["update"] : ["install"] };
  }
  async pluginApply(
    request: Req<"engine.plugin.apply">
  ): Promise<Res<"engine.plugin.apply">> {
    const { engine, checker } = this.pluginEngine(request);
    const result = await checker[request.action](engine);
    return {
      ...result.status,
      ranCommands: result.ranCommands,
      error: result.error,
      probeFailed: result.probeFailed,
      actions: result.status.installed ? ["update"] : ["install"],
    };
  }

  /**
   * Every engine's row. `include` asks for less (absent: everything); what
   * is left out reads as unknown and is never probed for.
   */
  async list(
    request: { include?: readonly string[] } = {}
  ): Promise<{ entries: EngineInventoryEntry[] }> {
    const parts: EngineListParts = request.include
      ? {
          version: request.include.includes("version"),
          actions: request.include.includes("actions"),
          signIn: request.include.includes("signIn"),
        }
      : { version: true, actions: true, signIn: true };
    const installations = await this.platform.installations(parts);
    const entries = await Promise.all(
      installations.map(async (installation) => {
        const { id, installed } = installation;
        let signedIn: boolean | null = null;
        let detail = installation.detail;
        if (parts.signIn && installed && isLoginEngine(id)) {
          const status = await this.logins.status(id);
          signedIn = status.signedIn;
          detail = status.detail;
        }
        const actions = parts.actions ? [...installation.actions] : [];
        if (parts.actions && installed && isLoginEngine(id))
          actions.push("login", "login_cancel");
        return {
          id,
          label: LABELS[id],
          ...(installation.path !== undefined && { path: installation.path }),
          installed,
          signedIn,
          version: parts.version ? installation.version : null,
          ...(detail ? { detail } : {}),
          ...(installation.issue ? { issue: installation.issue } : {}),
          ...(parts.version && installation.compatibilityError
            ? { compatibilityError: installation.compatibilityError }
            : {}),
          actions,
          unsupported: {
            ...Object.fromEntries(
              Object.entries(ENGINE_OPERATION_SUPPORT[id]).filter(
                ([, support]) => typeof support === "string"
              )
            ),
            ...(!actions.includes("install") && !installed
              ? {
                  install:
                    installation.detail ??
                    "No installer is configured for this runner.",
                }
              : {}),
            ...(!actions.includes("update") && installed
              ? {
                  update:
                    installation.detail ??
                    "The selected installation cannot be safely updated automatically; use its installer.",
                }
              : {}),
          },
        };
      })
    );
    return { entries };
  }

  /**
   * Start a sign-in, or join the one under way. `onUpdate` hears of the
   * login as soon as it exists, before its link.
   */
  async loginStart(
    request: Pick<Req<"engine.login.start">, "engine"> & { restart?: boolean },
    onUpdate?: (login: EngineLoginView) => void
  ): Promise<EngineLoginView> {
    const engine = request.engine as RunnerEngine;
    if (!isLoginEngine(engine))
      throw new RunnerCallError({
        code: "unsupported",
        message: `${LABELS[engine] ?? engine} has no sign-in flow.`,
      });
    return this.logins.start(engine, {
      ...(request.restart !== undefined && { restart: request.restart }),
      ...(onUpdate && { onEntry: onUpdate }),
    });
  }

  async loginSubmit(request: {
    loginId: string;
    code: string;
  }): Promise<EngineLoginView> {
    const login = this.logins.submitCode(request.loginId, request.code);
    if (!login) throw notFound();
    return login;
  }

  async loginStatus(request: { loginId: string }): Promise<EngineLoginView> {
    const login = this.logins.get(request.loginId);
    if (!login) throw notFound();
    return login;
  }

  async loginCancel(request: { loginId: string }): Promise<EngineLoginView> {
    const login = this.logins.cancel(request.loginId);
    if (!login) throw notFound();
    return login;
  }

  /** Stop every sign-in under way; for shutdown. */
  close(): void {
    this.updateHost?.close();
    this.logins.close();
  }
}

/**
 * This machine's engines as the agents run them (the `posix-user`
 * platform): found as main finds them, updated by main's detected update,
 * installed on request, and signed in through the person's login
 * shell. `bins` are the configured CLIs.
 */
export function localEngineWorkload(
  bins: Partial<Record<AcpEngineId, string>> & {
    adapter?: EngineBins["adapter"];
  },
  seams: Pick<EngineLoginDeps, "command" | "env" | "linkTimeoutMs"> & {
    providerOptions?: ProviderPlanOptions;
    updates?: Partial<Record<AcpEngineId, ManagedCommand>>;
    installs?: Partial<Record<AcpEngineId, ManagedCommand>>;
  } = {}
): EngineWorkload {
  const statuses = () => engineStatuses(bins, seams.env ?? process.env);
  const resolveBin = async (engine: AcpEngineId) =>
    (await statuses()).find((status) => status.id === engine)?.path ?? null;
  return new EngineWorkload({
    models: async (request) => {
      const { readCatalog } = await import("./engine-capability-worker.js");
      // The local runner normally receives bare CLI names. Use inventory's
      // resolution, as launch does, so a probe cannot use a bundled CLI.
      const engine = request.engine as RunnerEngine;
      const bin = bins.adapter ? undefined : await resolveBin(engine);
      if (bin === null)
        throw new RunnerCallError({
          code: "unsupported",
          message: "Engine unavailable.",
        });
      return readCatalog(
        engine,
        {
          claudeBin: bins.claude ?? "claude",
          codexBin: bins.codex ?? null,
          opencodeBin: bins.opencode,
          antigravityBin: bins.antigravity,
          adapter: bins.adapter,
          ...(bin && { [`${engine}Bin`]: bin }),
        },
        request.model
      );
    },
    providerOptions: {
      env: seams.env,
      antigravityBin: bins.antigravity,
      ...seams.providerOptions,
    },
    inspectUpdate: async (engine, action, presentation) => {
      const status = (await statuses()).find((row) => row.id === engine);
      if (!status)
        throw new RunnerCallError({
          code: "unsupported",
          message: "Engine unavailable.",
        });
      const installation = await inspectInstallation(status);
      if (presentation) {
        const view = (
          await withEngineUpdates(await withEngineVersions([status]))
        )[0]!;
        const configured = seams.updates?.[status.id];
        if (configured)
          view.update = {
            ...view.update,
            canUpdate: true,
            reason: "",
            command: [configured.executable, ...configured.args].join(" "),
          };
        return { ...installation, status: view };
      }
      const override =
        action === "install"
          ? (seams.installs?.[status.id] ?? defaultEngineInstall(status.id))
          : seams.updates?.[status.id];
      if (override)
        return {
          ...installation,
          canUpdate: true,
          probePath:
            installation.probePath ??
            bins[status.id] ??
            (status.id === "antigravity"
              ? path.join(seams.env?.HOME ?? os.homedir(), ".local/bin/agy")
              : status.id),
          reason: "",
          command: [override.executable, ...override.args].join(" "),
          run: override,
        };
      return installation;
    },
    plugins: new Map(
      runnerEmbedding().plugins.map((plugin) => [
        plugin.id,
        createPluginStatusChecker({
          plugin,
          binFor: async (engine) => {
            const configured =
              bins[engine] ?? (engine === "antigravity" ? "agy" : engine);
            return (await findEngineBin(configured)) ?? configured;
          },
        }),
      ])
    ),
    async installations(parts) {
      const found = await statuses();
      const versioned =
        parts.version || parts.actions
          ? await withEngineVersions(found)
          : found;
      if (!parts.actions)
        return versioned.map((status) => ({
          id: status.id,
          path: status.path,
          installed: status.installed,
          version: status.version,
          ...(status.compatibilityError
            ? { compatibilityError: status.compatibilityError }
            : {}),
          actions: [],
        }));
      const updates = await withEngineUpdates(versioned);
      return updates.map((status) => ({
        id: status.id,
        path: status.path,
        installed: status.installed,
        version: status.version,
        ...(status.compatibilityError
          ? { compatibilityError: status.compatibilityError }
          : {}),
        detail: status.update.reason,
        actions: !status.installed
          ? ["install"]
          : status.update.canUpdate || seams.updates?.[status.id]
            ? ["update"]
            : [],
      }));
    },
    logins: {
      resolveBin,
      ...seams,
    },
  });
}

/**
 * Runs engine install/update/sign-in on a runner's non-root workload
 * account. Self-contained: `runner.ts` constructs this from its own
 * `RunnerConfig` and calls `handle()` for the `"engine"` command kind — this
 * module never reads `runner.json` or touches the wire transport itself.
 *
 * Every spawned process goes through the same `setpriv` privilege drop the
 * guest ACP host and repo tool already use, so an engine's CLI always runs
 * as the workload identity, never as this (root) process.
 */

const MANAGED_PACKAGES: Record<RunnerEngine, string> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
  antigravity: "",
};

const LABELS: Record<RunnerEngine, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

export type ManagedCommand = {
  executable: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
};

/**
 * One engine's configuration on this runner: its enforced launch path (the
 * same absolute path the ACP host launches, or null when not installed),
 * and any operator-approved install/update command overrides. Without an
 * update override, the selected installation is detected as on main.
 * An omitted install command leaves installation manual.
 */
export type RunnerEngineConfig = {
  bin: string | null;
  install?: ManagedCommand;
  update?: ManagedCommand;
};

export type EngineRunnerExecutorConfig = {
  uid: number;
  gid: number;
  adapter?: EngineBins["adapter"];
  bundledRuntime?: string;
  /** Merged into every spawned process's environment (HOME, PATH, CA, …). */
  env: NodeJS.ProcessEnv;
  updateStateRoot?: string;
  hostCommand?: string[] | (() => string[]);
  hostCall?: <K extends EngineHostCallName>(
    op: K,
    request: Req<K>
  ) => Promise<Res<K>>;
  engines: Partial<Record<RunnerEngine, RunnerEngineConfig>>;
  /**
   * Test seam: how a command is wrapped to run as the workload identity.
   * Defaults to the same `setpriv` drop the guest ACP host and repo tool
   * use. Never overridden outside tests — production always drops privileges.
   */
  wrap?: (bin: string, args: string[]) => { bin: string; args: string[] };
};

function setprivWrap(
  uid: number,
  gid: number
): (bin: string, args: string[]) => { bin: string; args: string[] } {
  const privArgs = executionArgs(uid, gid);
  return (bin, args) => ({
    bin: setpriv,
    args: [...privArgs, bin, ...args],
  });
}

type RunResult = { code: number | null; spawnError?: string };

/**
 * `--version` output reduced to a safe version token, or null. Never falls
 * back to the raw line: arbitrary CLI stderr/stdout must not reach a
 * persisted inventory or the browser as if it were a version number.
 */
const SAFE_VERSION = /^\d+\.\d+(?:\.\d+)?[\w.+-]{0,40}$/;
function sanitizeVersion(output: string): string | null {
  const line = output.trim().split("\n")[0]?.trim() ?? "";
  const match = /\d+\.\d+(?:\.\d+)?[\w.+-]*/.exec(line)?.[0];
  return match && SAFE_VERSION.test(match) ? match : null;
}

export class EngineRunnerExecutor {
  onLoginUpdate(listener: (login: EngineLoginView) => void): () => void {
    return this.workload.onLoginUpdate(listener);
  }
  private hostCeilingLogged = false;
  private readonly workload: EngineWorkload;
  private readonly wrap: NonNullable<EngineRunnerExecutorConfig["wrap"]>;

  constructor(private readonly config: EngineRunnerExecutorConfig) {
    this.config.updateStateRoot ??= path.join(
      config.env.HOME ?? os.homedir(),
      ".local/state/runner/engine-updates"
    );
    // Older enrolled configurations predate Antigravity's managed installer.
    const agy = config.engines.antigravity;
    if (agy?.bin && !agy.install)
      config.engines.antigravity = {
        ...agy,
        install: defaultEngineInstall("antigravity"),
      };
    this.wrap = config.wrap ?? setprivWrap(config.uid, config.gid);
    this.workload = new EngineWorkload({
      installations: (parts) =>
        Promise.all(
          RUNNER_ENGINES.map((engine) => this.installation(engine, parts))
        ),
      logins: {
        onAntigravitySignedIn: () => {
          void this.callHost("engine.usage", {
            invalidateAntigravity: true,
          }).catch(() => undefined);
        },
        probeAntigravity: (bin) =>
          probeAntigravityStatusLine({
            bin,
            env: config.env,
            command: (bin, args) => this.wrap(bin, args),
            createStageDir: async () => {
              const dir = await mkdtemp(
                path.join(os.tmpdir(), "runner-agy-status-")
              );
              await chown(dir, config.uid, config.gid);
              return dir;
            },
          }),
        resolveBin: async (engine) => (await this.resolveEngine(engine)).bin,
        // loginScript's own argv already starts with "/bin/sh"; wrap that
        // whole command behind the same privilege drop every runner exec uses.
        command: (bin, args, opts) => {
          const [shBin, ...shArgs] = loginScript(bin, args, opts);
          return this.wrap(shBin!, shArgs);
        },
        env: config.env,
        // A staged login (Codex) writes its scratch CODEX_HOME under the
        // dropped-privilege workload identity, not this (root) process —
        // the default root-owned 0700 mkdtemp would refuse that write, so
        // this chowns it to the workload before the CLI ever touches it.
        createStageDir: async () => {
          const dir = await mkdtemp(
            path.join(os.tmpdir(), "runner-engine-login-")
          );
          await chown(dir, config.uid, config.gid);
          return dir;
        },
      },
    });
  }

  private hostWorker?: ChildProcessWithoutNullStreams;
  private hostSequence = 0;
  private readonly hostBins = new Map<RunnerEngine, string>();
  private readonly hostPending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  async callHost<K extends EngineHostCallName>(
    op: K,
    request: Req<K>,
    onLoginUpdate?: (login: EngineLoginView) => void
  ): Promise<Res<K>> {
    if (op === "engine.list")
      return (await this.workload.list(
        request as Req<"engine.list">
      )) as Res<K>;
    if (op === "engine.login.start")
      return (await this.workload.loginStart(
        request as Req<"engine.login.start">,
        onLoginUpdate
      )) as Res<K>;
    if (op === "engine.login.submit")
      return (await this.workload.loginSubmit(
        request as { loginId: string; code: string }
      )) as Res<K>;
    if (op === "engine.login.status")
      return (await this.workload.loginStatus(
        request as { loginId: string }
      )) as Res<K>;
    if (op === "engine.login.cancel")
      return (await this.workload.loginCancel(
        request as { loginId: string }
      )) as Res<K>;
    if (this.config.hostCall) return this.config.hostCall(op, request);
    if (!this.hostWorker) {
      const hostCommand = this.config.hostCommand;
      const [bin, ...args] =
        (typeof hostCommand === "function" ? hostCommand() : hostCommand) ?? [];
      if (!bin)
        throw new RunnerCallError({
          code: "unavailable",
          message: "Engine workload worker is unavailable.",
        });
      const command = this.wrap(bin, args);
      const child = spawn(command.bin, command.args, {
        cwd: this.config.env.HOME,
        env: this.config.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.hostWorker = child;
      // Keep diagnostics out of the framed stdout channel.
      child.stderr.on("data", () => {});
      this.hostCeilingLogged = false;
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        try {
          const response = JSON.parse(line);
          const pending = this.hostPending.get(response.id);
          if (!pending) return;
          this.hostPending.delete(response.id);
          if (response.error) {
            // Worker stderr is intentionally private. Relay this known safety
            // alarm explicitly so it reaches the supervisor's service log.
            if (
              response.error.code === "busy" &&
              response.error.message ===
                "Engine update host request-id safety ceiling reached." &&
              !this.hostCeilingLogged
            ) {
              this.hostCeilingLogged = true;
              console.error(
                "Engine update host request-id safety ceiling reached; no request ids were evicted."
              );
            }
            pending.reject(new RunnerCallError(response.error));
          } else pending.resolve(response.data);
        } catch {
          child.kill();
        }
      });
      let ended = false;
      const lost = () => {
        if (ended) return;
        ended = true;
        if (this.hostWorker === child) this.hostWorker = undefined;
        for (const pending of this.hostPending.values())
          pending.reject(
            new RunnerCallError({
              code: "unknown_outcome",
              message: "Engine workload continuity was lost.",
            })
          );
        this.hostPending.clear();
        lines.close();
      };
      child.on("error", lost);
      child.on("close", lost);
      child.stdin.on("error", () => {});
    }
    const worker = this.hostWorker;
    const bins: Record<string, string> = {};
    const updates: Partial<Record<RunnerEngine, ManagedCommand>> = {};
    const installs: Partial<Record<RunnerEngine, ManagedCommand>> = {};
    for (const engine of RUNNER_ENGINES) {
      if (
        !this.hostBins.has(engine) ||
        ("engine" in request && request.engine === engine)
      )
        this.hostBins.set(
          engine,
          (await this.resolveBin(engine)) ??
            this.config.engines[engine]?.bin ??
            engine
        );
      bins[engine] = this.hostBins.get(engine)!;
      const cfg = this.config.engines[engine];
      if (cfg?.install && bins[engine] === cfg.bin)
        installs[engine] =
          this.bundledCommand(engine, cfg.install) ?? cfg.install;
      if (cfg?.update && bins[engine] === cfg.bin)
        updates[engine] = this.bundledCommand(engine, cfg.update) ?? cfg.update;
      if (
        (op === "engine.update" || op === "engine.install") &&
        "engine" in request &&
        request.engine === engine
      ) {
        for (const [kind, commands] of [
          ["install", installs],
          ["update", updates],
        ] as const) {
          const step = commands[engine];
          const configured = cfg?.[kind];
          const managed = configured && this.bundledCommand(engine, configured);
          if (
            step &&
            managed &&
            !(Number((await this.probe("node")).version?.split(".")[0]) >= 22)
          ) {
            const withRuntime = {
              ...step,
              refresh: {
                executable: step.executable,
                args: ["add", "--global", `node-linux-${process.arch}@22`],
                env: step.env,
              },
            };
            commands[engine] = withRuntime;
          }
        }
      }
    }
    if (this.hostWorker !== worker)
      throw new RunnerCallError({
        code: "unknown_outcome",
        message: "Engine workload continuity was lost.",
      });
    const id = ++this.hostSequence;
    const response = new Promise<unknown>((resolve, reject) =>
      this.hostPending.set(id, { resolve, reject })
    );
    worker.stdin.write(
      JSON.stringify({
        id,
        updateStateRoot: this.config.updateStateRoot,
        call: { op, request },
        bins,
        updates,
        installs,
        adapter: this.config.adapter,
      }) + "\n"
    );
    return (await response) as Res<K>;
  }

  private run(
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    onChunk?: (chunk: string) => void
  ): Promise<RunResult> {
    const command = this.wrap(executable, args);
    return runEngineProbe(command.bin, command.args, {
      env,
      timeoutMs,
      onChunk,
    });
  }

  /**
   * Whether `bin` actually runs under the workload identity, and the safe
   * version token it reports. A configured path is a launch-time target,
   * not evidence of installation — a fresh host's `runner.json` names every
   * engine's enforced path before any of them exist, so this always probes
   * the real process rather than trusting path presence.
   */
  private async probe(
    bin: string,
    engine?: RunnerEngine
  ): Promise<{ installed: boolean; version: string | null }> {
    let output = "";
    const { code, spawnError } = await this.run(
      bin,
      ["--version"],
      engine === "antigravity"
        ? { ...this.config.env, ...ANTIGRAVITY_PROCESS_ENV }
        : this.config.env,
      5_000,
      (chunk) => {
        output = (output + chunk).slice(-2_000);
      }
    );
    if (spawnError || code !== 0) return { installed: false, version: null };
    return { installed: true, version: sanitizeVersion(output) };
  }

  /**
   * Whether a configured install/update command's own executable can run
   * at all. `setpriv` itself is a fixed system path, so a missing target
   * (e.g. no npm on the workload's PATH) is never a Node-level spawn
   * error — setpriv starts fine and the shell it execs into exits 127.
   * Both failure shapes must be checked.
   */
  private async installerFailure(
    command: ManagedCommand
  ): Promise<string | undefined> {
    const { spawnError, code } = await this.run(
      command.executable,
      ["--version"],
      { ...this.config.env, ...command.env },
      5_000
    );
    if (code === 0 && !spawnError) return;
    if (spawnError === "ENOENT" || code === 127)
      return "Installer executable not found";
    if (spawnError === "EACCES" || code === 126)
      return "Runner account cannot execute the installer";
    return code === null
      ? "Installer version check did not finish"
      : `Installer version check exited with code ${code}`;
  }

  private canUseSharedBin(engine: RunnerEngine): boolean {
    const cfg = this.config.engines[engine];
    const home = this.config.env.HOME;
    return Boolean(
      cfg?.install &&
      home &&
      cfg.bin === path.join(home, ".local", "bin", engine)
    );
  }

  // Only installer defaults can fall back. An operator pin is authoritative.
  private async resolveEngine(engine: RunnerEngine) {
    const cfg = this.config.engines[engine];
    const bin = cfg?.bin ?? null;
    const result = bin
      ? await this.probe(bin, engine)
      : { installed: false, version: null };
    if (!result.installed && this.canUseSharedBin(engine)) {
      for (const dir of new Set(this.config.env.PATH?.split(path.delimiter))) {
        if (!path.isAbsolute(dir)) continue;
        const shared = path.join(dir, engine);
        if (shared === bin) continue;
        const probed = await this.probe(shared, engine);
        if (probed.installed) return { bin: shared, ...probed };
      }
    }
    return { bin, ...result };
  }

  async resolveBin(engine: RunnerEngine): Promise<string | null> {
    if (!this.canUseSharedBin(engine))
      return this.config.engines[engine]?.bin ?? null;
    return (await this.resolveEngine(engine)).bin;
  }

  private bundledCommand(
    engine: RunnerEngine,
    step: ManagedCommand
  ): ManagedCommand | null {
    const runtime = this.config.bundledRuntime;
    if (!runtime || !MANAGED_PACKAGES[engine] || !this.canUseSharedBin(engine))
      return null;
    const prefix = path.join(this.config.env.HOME!, ".local");
    const pkg = MANAGED_PACKAGES[engine] + "@latest";
    const bundled = {
      executable: runtime,
      args: ["add", "--global", "--trust", pkg],
      env: { BUN_BE_BUN: "1", BUN_INSTALL: prefix },
    };
    // Earlier managed installs wrote npm commands to runner.json. Recognize
    // exactly those defaults so existing pairings can use the bundled runtime.
    const legacy = {
      executable: "npm",
      args: ["install", "--global", "--prefix", prefix, pkg],
    };
    return isDeepStrictEqual(step, legacy) || isDeepStrictEqual(step, bundled)
      ? bundled
      : null;
  }

  /** One engine's installation and the configured install or update it offers. */
  private async installation(
    engine: RunnerEngine,
    parts: EngineListParts
  ): Promise<EngineInstallation> {
    const cfg = this.config.engines[engine];
    // Whether it runs at all is its version probe, so that always runs here.
    const { bin, installed, version } = await this.resolveEngine(engine);
    const compatibilityError = engineCompatibilityError(engine, version);
    const compatibility = compatibilityError ? { compatibilityError } : {};
    const actions: EngineSupportedAction[] = [];
    let detail: string | undefined;
    let issue: string | undefined;
    if (!parts.actions)
      return { id: engine, installed, version, actions, ...compatibility };
    if (!installed && cfg?.install) {
      detail = await this.installerFailure(
        this.bundledCommand(engine, cfg.install) ?? cfg.install
      );
      if (detail) issue = "install-unavailable";
      else actions.push("install");
    }
    if (installed) {
      const plan = (await this.callHost("engine.status", {})).engines.find(
        (row) => row.id === engine
      )!.update;
      if (plan.canUpdate) actions.push("update");
      else detail = plan.reason;
    }
    return {
      id: engine,
      installed,
      version,
      actions,
      ...compatibility,
      ...(detail ? { detail } : {}),
      ...(issue ? { issue } : {}),
    };
  }

  /** The scope-aware engine list and supported actions, for a snapshot view. */
  async inventory(): Promise<EngineInventoryEntry[]> {
    return (await this.workload.list()).entries;
  }

  /** Stop every sign-in under way; for shutdown. */
  close(): void {
    this.hostWorker?.kill();
    this.workload.close();
  }
}
