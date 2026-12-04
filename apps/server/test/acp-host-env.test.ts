/** App-owned launch inputs; their runner expansion is covered by runner tests. */
import { expect, it } from "vitest";
import {
  agentEnvironment,
  launchTrust,
  localLaunchSettings,
} from "../src/agents/acp/launch-env.js";
it("emits session and MCP bindings with the selected origin's port and scheme", () => {
  const session = {
    DISPATCH_AGENT_ID: { from: "session.id" },
    DISPATCH_FILES_DIR: { from: "session.filesDir" },
  };
  expect(agentEnvironment(undefined)).toEqual(session);
  expect(
    agentEnvironment({ url: "http://127.0.0.1:6767/api/mcp/agt_golden" })
  ).toEqual({
    ...session,
    DISPATCH_API_URL: { from: "mcp.origin" },
    DISPATCH_API_BASE: { from: "mcp.origin" },
    DISPATCH_PORT: "6767",
    DISPATCH_SCHEME: "http",
  });
});
it("emits managed local trust separately from shell trust without forwarding server credentials", () => {
  const tls = { cert: Buffer.from(""), key: Buffer.from("") };
  expect(
    launchTrust(
      { tls },
      {
        TLS_CA: "/fixture/ca.pem",
        DISPATCH_LOCAL_TLS: "1",
        CODEX_CA_CERTIFICATE: "/server-only.pem",
      }
    )
  ).toEqual({ env: {}, trustCaFile: "/fixture/ca.pem" });
  expect(launchTrust({ tls }, { TLS_CA: "/fixture/corporate.pem" })).toEqual({
    env: { NODE_EXTRA_CA_CERTS: "/fixture/corporate.pem" },
  });
  expect(launchTrust({ tls: null }, { TLS_CA: "/unused.pem" })).toEqual({
    env: {},
  });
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
