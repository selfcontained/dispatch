import "./setup-runner-identity.js";
import { expect, it } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { hostReconnectDisposition } from "../src/agents/acp/runtime.js";
it("classifies runner errors the same way for every placement", () => {
  const code = (c: RunnerCallError["code"]) =>
    hostReconnectDisposition(new RunnerCallError({ code: c, message: "" }));
  expect(code("unavailable")).toBe("retry");
  expect(code("unknown_outcome")).toBe("retry");
  expect(code("host_gone")).toBe("gone");
  expect(code("failed")).toBeUndefined();
  expect(hostReconnectDisposition(new Error("ENOENT"))).toBeUndefined();
});
