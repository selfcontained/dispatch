/** App-owned launch inputs; their runner expansion is covered by runner tests. */
import { expect, it } from "vitest";
import {
  agentEnvironment,
  localLaunchSettings,
} from "../src/agents/acp/launch-env.js";
it("emits only session bindings for built-in and remote agents", () => {
  const expected = {
    DISPATCH_AGENT_ID: { from: "session.id" },
    DISPATCH_FILES_DIR: { from: "session.filesDir" },
  };
  expect(agentEnvironment()).toEqual(expected);
});
it("emits the configured launch folders and CLI bins for the local runner", () => {
  const config = {
    filesRoot: "/fixture/files",
    dispatchBinDir: "/fixture/bin",
    tls: null,
    claudeBin: "/fixture/claude",
    codexBin: "/fixture/codex",
    opencodeBin: "/fixture/opencode",
    antigravityBin: "/fixture/agy",
    acpAdapter: undefined,
  };
  expect(localLaunchSettings(config)).toEqual({
    filesRoot: config.filesRoot,
    helperBin: config.dispatchBinDir,
    env: {},
    bins: {
      claudeBin: config.claudeBin,
      codexBin: config.codexBin,
      opencodeBin: config.opencodeBin,
      antigravityBin: config.antigravityBin,
      adapter: undefined,
    },
  });
});
