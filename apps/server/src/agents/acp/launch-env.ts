import type { Req } from "@dispatch/runner-protocol/contract";
import type { AppConfig } from "../../config.js";

/**
 * The variables every agent gets, on every runner: its id and files folder,
 * and how to reach this server's API. The runner resolves each `from`.
 */
export function agentEnvironment(
  mcp: { url: string } | { local: { path: string } } | undefined
): Req<"session.launch">["env"] {
  const env: Req<"session.launch">["env"] = {
    DISPATCH_AGENT_ID: { from: "session.id" },
    DISPATCH_FILES_DIR: { from: "session.filesDir" },
  };
  if (!mcp || !("url" in mcp)) return env;
  const url = new URL(mcp.url);
  const https = url.protocol === "https:";
  return {
    ...env,
    DISPATCH_API_URL: { from: "mcp.origin" },
    DISPATCH_API_BASE: { from: "mcp.origin" },
    DISPATCH_PORT: url.port || (https ? "443" : "80"),
    DISPATCH_SCHEME: https ? "https" : "http",
  };
}

/**
 * How the local runner's agents trust this server: a CA the host bundles per
 * consumer (`trustCaFile`), or Node's own extra-certificates variable.
 */
export function launchTrust(
  config: Pick<AppConfig, "tls">,
  base: NodeJS.ProcessEnv = process.env
): { env: Record<string, string>; trustCaFile?: string } {
  if (!config.tls || !base.TLS_CA) return { env: {} };
  return base.DISPATCH_LOCAL_TLS === "1"
    ? { env: {}, trustCaFile: base.TLS_CA }
    : { env: { NODE_EXTRA_CA_CERTS: base.TLS_CA } };
}

/** The local installation's configured values, before runner discovery. */
export function localLaunchSettings(
  config: Pick<
    AppConfig,
    | "filesRoot"
    | "dispatchBinDir"
    | "tls"
    | "claudeBin"
    | "codexBin"
    | "opencodeBin"
    | "antigravityBin"
    | "acpAdapter"
  >
) {
  return {
    filesRoot: config.filesRoot,
    helperBin: config.dispatchBinDir,
    ...launchTrust(config),
    bins: {
      claudeBin: config.claudeBin,
      codexBin: config.codexBin,
      opencodeBin: config.opencodeBin,
      antigravityBin: config.antigravityBin,
      adapter: config.acpAdapter,
    },
  };
}
