import { expect, it } from "vitest";
import { agentEnvironment } from "../src/agents/acp/launch-env.js";
import { dispatchMcpUrl } from "../src/agents/acp/mcp-url.js";
import type { AppConfig } from "../src/config.js";

it("gives API tools the selected origin without IPv4 loopback", () => {
  const url = dispatchMcpUrl(
    { port: 7000, tls: null, listenHosts: ["::1"] } as unknown as AppConfig,
    "agt_test"
  );
  expect(new URL(url).origin).toBe("http://[::1]:7000");
  const env = agentEnvironment({ url });
  expect(env).toEqual({
    DISPATCH_AGENT_ID: { from: "session.id" },
    DISPATCH_FILES_DIR: { from: "session.filesDir" },
    DISPATCH_API_URL: { from: "mcp.origin" },
    DISPATCH_API_BASE: { from: "mcp.origin" },
    DISPATCH_PORT: "7000",
    DISPATCH_SCHEME: "http",
  });
});

it("gives an enrolled runner's agents the HTTPS origin and its default port", () => {
  expect(
    agentEnvironment({ url: "https://controller.example/api/mcp/agt_test" })
  ).toMatchObject({ DISPATCH_PORT: "443", DISPATCH_SCHEME: "https" });
});
