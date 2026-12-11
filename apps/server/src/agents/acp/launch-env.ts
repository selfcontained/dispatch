import type { Req } from "@dispatch/runner-protocol/contract";
import type { AppConfig } from "../../config.js";

/** The runner resolves each session binding without a web API or TLS dependency. */
export function agentEnvironment(): Req<"session.launch">["env"] {
  return {
    DISPATCH_AGENT_ID: { from: "session.id" },
    DISPATCH_FILES_DIR: { from: "session.filesDir" },
  };
}

/** The local installation's configured values, before runner discovery. */
export function localLaunchSettings(
  config: Pick<
    AppConfig,
    | "filesRoot"
    | "dispatchBinDir"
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
    env: {},
    bins: {
      claudeBin: config.claudeBin,
      codexBin: config.codexBin,
      opencodeBin: config.opencodeBin,
      antigravityBin: config.antigravityBin,
      adapter: config.acpAdapter,
    },
  };
}
