/**
 * Environment for every routine `agy` invocation. Dependency-free so callers
 * whose types reach the web bundle (the plugin status probe) can share it
 * without pulling in the ACP runtime.
 */
// Only the durable Settings update operation should replace a runner executable.
export const ANTIGRAVITY_PROCESS_ENV = {
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
} as const;
