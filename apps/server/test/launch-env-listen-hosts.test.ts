import { expect, it } from "vitest";
import { agentEnvironment } from "../src/agents/acp/launch-env.js";
import { dispatchMcpUrl } from "../src/agents/acp/mcp-url.js";
import type { AppConfig } from "../src/config.js";
import { buildLaunchEnv } from "../../../packages/runner/src/host/host-env.js";

it("gives API tools the selected origin without IPv4 loopback", () => {
  const url = dispatchMcpUrl(
    { port: 7000, tls: null, listenHosts: ["::1"] } as unknown as AppConfig,
    "agt_test"
  );
  const { env } = buildLaunchEnv({
    agentId: "agt_test",
    engine: "codex",
    filesDir: "/files/agt_test",
    helperBin: "",
    env: agentEnvironment({ url }),
    mcpOrigin: new URL(url).origin,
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

it("gives an enrolled runner's agents the HTTPS origin and its default port", () => {
  expect(
    agentEnvironment({ url: "https://controller.example/api/mcp/agt_test" })
  ).toMatchObject({ DISPATCH_PORT: "443", DISPATCH_SCHEME: "https" });
});
