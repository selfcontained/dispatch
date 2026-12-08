import { expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  SUPPORTED_CONTRACT_VERSIONS,
  mcpServer,
  runnerDescription,
  upcalls,
  upcallRequest,
  upcallReply,
} from "../src/contract/index.js";
import { RUNNER_WIRE_VERSION } from "../src/execution.js";
it("declares semantic compatibility independently of the unchanged wire format", () => {
  expect(CONTRACT_VERSION).toBe(8);
  expect(SUPPORTED_CONTRACT_VERSIONS).toEqual({ min: 8, max: 8 });
  expect(RUNNER_WIRE_VERSION).toBe(1);
});
it("accepts only runner-local MCP and rejects controller URL launches", () => {
  expect(
    mcpServer.check({
      name: "dispatch",
      url: "https://server/mcp/agent",
      token: "token",
    })
  ).toBe(false);
  expect(
    mcpServer.check({
      name: "dispatch",
      local: { path: "/mcp/session" },
      token: "token",
    })
  ).toBe(true);
  expect(
    mcpServer.check({ name: "dispatch", local: { path: 5 }, token: "token" })
  ).toBe(false);
  const description = {
    runnerId: "runner",
    displayName: "Runner",
    build: { version: "test" },
    protocol: 1,
    engines: [],
    capabilities: { localMcp: true },
  };
  expect(runnerDescription.check(description)).toBe(true);
  expect(
    runnerDescription.check({
      ...description,
      capabilities: { localMcp: "yes" },
    })
  ).toBe(false);
});
it("declares nonretrying cancellable upcalls and validates both reply forms", () => {
  expect(upcalls["agent.mcp"].retry).toEqual({ kind: "none" });
  expect(upcalls["agent.mcp"].body.stall).toBe("blocked");
  expect(
    upcallRequest.check({
      up: 1,
      op: "agent.mcp",
      input: {
        path: "/mcp/session",
        authorization: "token",
        body: "{}",
        contentType: "application/json",
      },
    })
  ).toBe(true);
  expect(
    upcallReply.check({
      up: 1,
      ok: true,
      value: { status: 200, contentType: "text/event-stream" },
    })
  ).toBe(true);
  expect(
    upcallReply.check({
      up: 1,
      ok: false,
      error: { code: "unauthenticated", message: "Denied" },
    })
  ).toBe(true);
  expect(
    upcallReply.check({
      up: 1,
      ok: false,
      error: { code: "made-up", message: "Denied" },
    })
  ).toBe(false);
});
