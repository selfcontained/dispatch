// Operator-only dev helper. AUTH_TOKEN must be the target stack's server secret.
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

export function agentMcpToken(agentId, secret = process.env.AUTH_TOKEN) {
  if (!secret) throw new Error("AUTH_TOKEN is required");
  if (!/^agt_[a-z0-9]+$/.test(agentId)) throw new Error("Invalid agent ID");
  const scope = `agent:${agentId}`;
  return `${Buffer.from(scope).toString("base64url")}.${createHmac("sha256", secret).update(scope).digest("base64url")}`;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.stdout.write(agentMcpToken(process.argv[2]) + "\n");
}
