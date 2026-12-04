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
