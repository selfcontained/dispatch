import { expect, it } from "vitest";
import { buildLaunchEnv } from "../src/host/host-env.js";
it("resolves an IPv6 controller origin without introducing IPv4 loopback", () => {
  const { env } = buildLaunchEnv({
    agentId: "agt_test",
    engine: "codex",
    filesDir: "/files/agt_test",
    helperBin: "",
    env: {
      DISPATCH_AGENT_ID: { from: "session.id" },
      DISPATCH_FILES_DIR: { from: "session.filesDir" },
      DISPATCH_API_URL: { from: "mcp.origin" },
      DISPATCH_API_BASE: { from: "mcp.origin" },
      DISPATCH_PORT: "7000",
      DISPATCH_SCHEME: "http",
    },
    mcpOrigin: "http://[::1]:7000",
  });
  expect(env).toEqual({
    DISPATCH_AGENT_ID: "agt_test",
    DISPATCH_FILES_DIR: "/files/agt_test",
    DISPATCH_API_URL: "http://[::1]:7000",
    DISPATCH_API_BASE: "http://[::1]:7000",
    DISPATCH_PORT: "7000",
    DISPATCH_SCHEME: "http",
  });
});
