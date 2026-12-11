// Operator-only dev helper. AUTH_TOKEN must be the target stack's server secret.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

export function agentMcpToken(agentId, secret = process.env.AUTH_TOKEN) {
  if (!secret) throw new Error("AUTH_TOKEN is required");
  if (!/^agt_[a-z0-9]+$/.test(agentId)) throw new Error("Invalid agent ID");
  const scope = `agent:${agentId}`;
  return `${Buffer.from(scope).toString("base64url")}.${createHmac("sha256", secret).update(scope).digest("base64url")}`;
}

/** Operator probes must run on the agent's runner and name its state root. */
export async function agentMcpEndpoint(
  agentId,
  stateRoot = process.env.DISPATCH_AGENT_STATE_ROOT
) {
  if (!stateRoot)
    throw new Error(
      "DISPATCH_AGENT_STATE_ROOT is required to discover runner-local MCP"
    );
  if (!/^agt_[a-z0-9_]+$/.test(agentId)) throw new Error("Invalid agent ID");
  const launch = JSON.parse(
    await readFile(path.join(stateRoot, agentId, "launch.json"), "utf8")
  );
  const url = new URL(launch.mcp?.url);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.pathname.endsWith(`/${agentId}`)
  )
    throw new Error(
      "Agent does not have a runner-local MCP endpoint; resume it first"
    );
  return url.href;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.stdout.write(agentMcpToken(process.argv[2]) + "\n");
}
