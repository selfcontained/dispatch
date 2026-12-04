import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
import { registerMcpRoutes } from "../src/routes/mcp.js";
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

it("authorizes the session-bound TLS tool and denies escalation and revocation", async () => {
  const { ca, leaf } = {
    ca: {
      cert: "-----BEGIN CERTIFICATE-----\nMIIBjTCCATOgAwIBAgIQYcSE821YKsC5oOTiL6yeyTAKBggqhkjOPQQDAjAWMRQw\nEgYDVQQDDAtBcHAgZml4dHVyZTAeFw0yNjEyMDQyMDEzMTlaFw0zNjEyMDEyMDE4\nMTlaMBYxFDASBgNVBAMMC0FwcCBmaXh0dXJlMFkwEwYHKoZIzj0CAQYIKoZIzj0D\nAQcDQgAEilPpIHawj8QUgyfbRg8LGfIjMQPsD7i0WUC12r4c6/Zb+yu+1QGa4RAr\n4tjsi6rPjBrhEDGo3wdfa1QSgsCuS6NjMGEwDwYDVR0TAQH/BAUwAwEB/zAOBgNV\nHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFKuhLC741LHPASHAuasOx70f0s7BMB8GA1Ud\nIwQYMBaAFKuhLC741LHPASHAuasOx70f0s7BMAoGCCqGSM49BAMCA0gAMEUCIQCp\nL31ScLszHlGifLpnvJWu8DF/NfQbHbPE/8c+v9HK2gIgIrpUHuUkiK675/lxwZrb\nzlK/67T9eXPduW0+3l5XtKU=\n-----END CERTIFICATE-----\n",
      key: "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgDY+QB6Fi9Ml4+66R\ntwi8kONmTaml9pchYNPSm7//Rj6hRANCAASKU+kgdrCPxBSDJ9tGDwsZ8iMxA+wP\nuLRZQLXavhzr9lv7K77VAZrhECvi2OyLqs+MGuEQMajfB19rVBKCwK5L\n-----END PRIVATE KEY-----\n",
    },
    leaf: {
      cert: "-----BEGIN CERTIFICATE-----\nMIIBrzCCAVagAwIBAgIQF70HwPT+5CeSqKFCNTAcrTAKBggqhkjOPQQDAjAWMRQw\nEgYDVQQDDAtBcHAgZml4dHVyZTAeFw0yNjEyMDQyMDEzMTlaFw0yODAxMDUyMDE4\nMTlaMBQxEjAQBgNVBAMMCTEyNy4wLjAuMTBZMBMGByqGSM49AgEGCCqGSM49AwEH\nA0IABIgW71saD83YtnJ3r/KGWxY2Mj7Qsohg4OP9JbyV6uGFJgvdRLtYO5/GAssi\nK9aMNxfdAszWM0segz6seTBYUNCjgYcwgYQwDAYDVR0TAQH/BAIwADAOBgNVHQ8B\nAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAwEwDwYDVR0RBAgwBocEfwAAATAd\nBgNVHQ4EFgQURanVcfRsPD9hoFFxH8OISaHFOEwwHwYDVR0jBBgwFoAUq6EsLvjU\nsc8BIcC5qw7HvR/SzsEwCgYIKoZIzj0EAwIDRwAwRAIgcQa7GgFsVPDt3NAQtQlR\nbh9Mbt+WZ01rG4OJ538ReN4CIBuvHePQ4tAghTtQ2ov0Sc6WjuJ/RitXLCFjNfW6\nv1vy\n-----END CERTIFICATE-----\n",
      key: "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgOhfvOqd65PmIpMJt\n8F6T5zepHPL8FZI032WFNZwisMihRANCAASIFu9bGg/N2LZyd6/yhlsWNjI+0LKI\nYODj/SW8lerhhSYL3US7WDufxgLLIivWjDcX3QLM1jNLHoM+rHkwWFDQ\n-----END PRIVATE KEY-----\n",
    },
  };
  const app = Fastify({ https: { cert: leaf.cert, key: leaf.key } });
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
  await registerMcpRoutes(app, {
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
  } as Parameters<typeof registerMcpRoutes>[1]);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const mcp = { url: origin + "/api/mcp/" + reviewerId };
  const caPath = path.join(root, "fixture-ca.pem");
  await writeFile(caPath, ca.cert, { mode: 0o600 });
  const env = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: caPath,
    DISPATCH_API_URL: origin,
  };
  try {
    const request = async (url: string, fullAccess: boolean) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
              const [url, fullAccess] = process.argv.slice(1);
              const response = await fetch(url, {
                method: "POST",
                headers: {
                  authorization: "Bearer " + process.env.FIXTURE_TOKEN,
                  accept: "application/json, text/event-stream",
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0", id: 1, method: "tools/call",
                  params: { name: "create_template", arguments: {
                    name: "first launch", fullAccess: fullAccess === "true"
                  }},
                }),
              });
              console.log(response.status, await response.text());
            `,
          url,
          String(fullAccess),
        ],
        { env: { ...env, FIXTURE_TOKEN: token }, timeout: 5000 }
      );
      expect(stdout).not.toContain(token);
      return stdout;
    };
    expect(await request(mcp.url, false)).toContain("fixture-template");
    expect(await request(mcp.url, true)).toContain("restricted agent");
    expect(await request(origin + "/api/mcp/" + agentId, false)).toMatch(
      /^403 /
    );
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
