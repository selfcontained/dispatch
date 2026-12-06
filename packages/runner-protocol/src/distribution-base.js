/**
 * Part of `distribution.ts`, for runner-utils and plain-Node scripts that
 * load it before any install: plain JavaScript with no imports.
 */

/** A repository's own logo lives here (`logo.svg`, `.png` or `.ico`). */
export const LOGO_DIRECTORY = ".dispatch";

/**
 * The controller's own configuration and secrets, which the runner never
 * passes to a process it starts.
 */
export const DISTRIBUTION_SCRUB_ENV = {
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
};

/** Exact capability prefix used by local hosts before the runner boundary. */
export const LEGACY_LOCAL_HOST_OWNERSHIP_PREFIX = "DISPATCH_OWNED_";
