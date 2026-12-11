import {
  mkdtemp,
  rm,
  realpath,
  writeFile,
  symlink,
  link,
  open,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { createAgentMcpToken, validateAgentMcpToken } from "../src/auth.js";
import { registerMcpFixture } from "./helpers/mcp-fixture.js";
import { assertAccessCeiling } from "../src/shared/access-ceiling.js";
import { placementForRunner } from "./helpers/runner-host-public.js";
import { readSessionFile } from "../src/files/session-file-io.js";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "supervisor-app-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const MAX_SESSION_FILE_BYTES = 20 * 1024 * 1024;
const agentId = "agt_fixture",
  reviewerId = "agt_reviewer";
it("preserves the bounded reader for startup file delivery", async () => {
  const dir = await realpath(root);
  const original = path.join(dir, "original.txt");
  await writeFile(original, "complete");
  expect(await readSessionFile(dir, "original.txt")).toEqual(
    Buffer.from("complete")
  );
  await symlink(original, path.join(dir, "symlink.txt"));
  await expect(readSessionFile(dir, "symlink.txt")).rejects.toThrow();
  await link(original, path.join(dir, "hardlink.txt"));
  await expect(readSessionFile(dir, "hardlink.txt")).rejects.toThrow(
    "Hard-linked"
  );
  const large = await open(path.join(dir, "large.txt"), "w");
  try {
    await large.truncate(MAX_SESSION_FILE_BYTES + 1);
  } finally {
    await large.close();
  }
  await expect(readSessionFile(dir, "large.txt")).rejects.toThrow("20 MiB");
});

it("authorizes the session-bound loopback tool and denies escalation and revocation", async () => {
  const app = Fastify();
  const secret = "isolated first launch fixture";
  const token = createAgentMcpToken(secret, reviewerId);
  let active = true;
  const addTemplate = vi.fn(
    async (
      input: { name: string; fullAccess: boolean },
      callerFullAccess: boolean
    ) => {
      assertAccessCeiling(input.fullAccess, callerFullAccess);
      return { id: "fixture-template", name: input.name };
    }
  );
  await registerMcpFixture(app, {
    config: { authToken: secret },
    // The fixture session records no repository and has no project.
    pool: { query: async () => ({ rows: [] }) },
    providerPlans: async () => ({}),
    getBearerToken: (request) =>
      /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? null,
    validateAgentMcpToken,
    agentManager: {
      getAgent: async (id: string) => ({
        id,
        cwd: "/fixture/proof",
        placement: placementForRunner("fixture"),
        parentAgentId: agentId,
        fullAccess: false,
      }),
      permitsRunnerAgentMcp: () => active,
    },
    jobService: { getActiveRunForAgent: async () => null },
    templateService: { addTemplate },
    mcpMethodNotAllowed: () => ({}),
  } as Parameters<typeof registerMcpFixture>[1]);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const mcp = { url: origin + "/mcp/" + reviewerId };
  try {
    const request = async (url: string, fullAccess: boolean) => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_template",
            arguments: { name: "first launch", fullAccess },
          },
        }),
      });
      const result = `${response.status} ${await response.text()}`;
      expect(result).not.toContain(token);
      return result;
    };
    expect(await request(mcp.url, false)).toContain("fixture-template");
    expect(await request(mcp.url, true)).toContain("restricted agent");
    expect(await request(origin + "/mcp/" + agentId, false)).toMatch(/^403 /);
    active = false;
    expect(await request(mcp.url, false)).toMatch(/^403 /);
    expect(addTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "first launch", fullAccess: false }),
      false,
      expect.any(Function)
    );
  } finally {
    await app.close();
  }
});
