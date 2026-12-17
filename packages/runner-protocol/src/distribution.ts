/**
 * Distribution identity: everything that names Dispatch because Dispatch
 * builds, installs and updates this runner. It is the one file in the runner
 * packages that does; another product distributing the runner replaces this
 * file. Installed runners, the release pipeline and the controller all use
 * these exact bytes, so they are constants, not settings.
 */
import type { PluginDescriptor, RunnerEmbedding } from "./embedding.js";
import { DISTRIBUTION_SCRUB_ENV } from "./distribution-base.js";

export { LOGO_DIRECTORY } from "./distribution-base.js";

/** The Dispatch plugin for Claude Code, Codex and Antigravity. */
export const DISPATCH_PLUGIN: PluginDescriptor = {
  id: "dispatch@dispatch",
  name: "dispatch",
  label: "Dispatch",
  marketplace: { name: "dispatch", source: "selfcontained/dispatch" },
  source: {
    repo: "https://github.com/selfcontained/dispatch.git",
    branch: "main",
    directory: "plugins/dispatch",
  },
  checkout: ".local/state/dispatch/plugin-sources/dispatch",
};

/** The plugin the controller checks, installs and updates on every runner. */
export const PLUGIN_ID = DISPATCH_PLUGIN.id;

export const EMBEDDING: RunnerEmbedding = {
  // The documented place for agent-session overrides; read after the
  // profile so it wins.
  profileFiles: ["$HOME/.dispatch/env"],
  scrubEnv: DISTRIBUTION_SCRUB_ENV,
  // The controller's adapter override (tests, stress scripts) is never an
  // engine's, even when the profile exports it.
  engineEnvExcludes: ["DISPATCH_ACP_ADAPTER_COMMAND"],
  // Nested agent worktrees live under `.dispatch/worktrees`.
  excludedDirectories: [".dispatch"],
  engineBinSetting: (engine) => `DISPATCH_${engine.toUpperCase()}_BIN`,
  plugins: [DISPATCH_PLUGIN],
};

/** Historical runner artifact name; independent of the public command. */
export const RUNNER_BINARY = "dispatch-runner";
export const RUNNER_COMMAND = "dispatch";
export const RUNNER_PRODUCT = "Dispatch";

/** The Linux install: account, directories and systemd units. */
export const LINUX = {
  /** The service account the runner supervisor runs as. */
  user: "dispatch-runner",
  configDir: "/etc/dispatch-runner",
  installDir: "/opt/dispatch-runner",
  stateDir: "/var/lib/dispatch-runner",
  /** The installed executable; its update modes run as `<name> <mode>`. */
  executable: "dispatch",
  installerScript: "install-dispatch-runner.sh",
  commandWrapper: "runner-cli",
  commandDirectory: "/usr/local/bin",
  legacyCommand: "dispatch-runner",
  service: "dispatch-runner.service",
  trialService: "dispatch-runner-trial.service",
  trialDropIn: "50-dispatch-trial.conf",
  updateUnitPrefix: "dispatch-runner-update@",
  probeUnitPrefix: "dispatch-runner-probe-",
  /** The workload's GitHub credential helper config, under its home. */
  userConfigDir: ".config/dispatch-runner",
  /** A helper earlier installs left in the session tree. */
  retiredHelper: "dispatch-stream",
} as const;

/**
 * Release artifact names the release pipeline, controller and updater share.
 * They live in `update-format.ts`, which the release signer runs on its own.
 */
export { RUNNER_ARTIFACTS as ARTIFACTS } from "./update-format.js";

/** Persisted update reason: the controller changed builds mid-update. */
export const CONTROLLER_CHANGED_REASON = "dispatch_changed";

/** The update mode the controller reports for a runner updated with it. */
export const WITH_CONTROLLER_MODE = "with-dispatch";

/** Wire identity for the enrolled runner carrier. */
export const RUNNER_TUNNEL_PROTOCOL = "dispatch-runner";
export const RUNNER_TUNNEL_SIGNATURE = "dispatch-runner-tunnel";
/** The enrolled runner's outbound preview data carrier: route and subprotocol. */
export const RUNNER_PORT_TUNNEL_PATH = "/runner/v1/preview-tunnel";
export const RUNNER_PORT_TUNNEL_PROTOCOL = `${RUNNER_TUNNEL_PROTOCOL}.preview-tunnel.2`;
