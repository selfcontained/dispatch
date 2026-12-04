/**
 * Distribution identity: everything that names Dispatch because Dispatch
 * builds, installs and updates this runner. It is the one file in the runner
 * packages that does; another product distributing the runner replaces this
 * file. Installed runners, the release pipeline and the controller all use
 * these exact bytes, so they are constants, not settings.
 */
import type { PluginDescriptor, RunnerEmbedding } from "./embedding.js";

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
  // The controller's own configuration and secrets: its database, TLS
  // material, settings and the provider keys agents never receive.
  scrubEnv: {
    prefixes: ["DISPATCH_", "PG", "TLS_"],
    keys: [
      "DATABASE_URL",
      "TEST_DATABASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "OPENROUTER_API_KEY",
      "AZURE_OPENAI_API_KEY",
    ],
  },
  // The controller's adapter override (tests, stress scripts) is never an
  // engine's, even when the profile exports it.
  engineEnvExcludes: ["DISPATCH_ACP_ADAPTER_COMMAND"],
  // Nested agent worktrees live under `.dispatch/worktrees`.
  excludedDirectories: [".dispatch"],
  engineBinSetting: (engine) => `DISPATCH_${engine.toUpperCase()}_BIN`,
  plugins: [DISPATCH_PLUGIN],
};

/** The runner's command name: the installed CLI and its artifacts. */
export const RUNNER_BINARY = "dispatch-runner";

/** The Linux install: account, directories and systemd units. */
export const LINUX = {
  /** The service account the runner supervisor runs as. */
  user: "dispatch-runner",
  configDir: "/etc/dispatch-runner",
  installDir: "/opt/dispatch-runner",
  stateDir: "/var/lib/dispatch-runner",
  /** The installed executable; its update modes run as `<name> <mode>`. */
  executable: "dispatch",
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

/** A repository's own logo lives here (`logo.svg`, `.png` or `.ico`). */
export const LOGO_DIRECTORY = ".dispatch";

/** Persisted update reason: the controller changed builds mid-update. */
export const CONTROLLER_CHANGED_REASON = "dispatch_changed";

/** The update mode the controller reports for a runner updated with it. */
export const WITH_CONTROLLER_MODE = "with-dispatch";
