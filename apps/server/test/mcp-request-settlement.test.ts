import "./setup-runner-identity.js";
import { it } from "vitest";
import { runMcpSettlement } from "./fixtures/mcp-request-settlement.js";
it.each(["resolve", "reject", "unresolved"] as const)(
  "owns disconnected MCP tool work: %s",
  runMcpSettlement
);
