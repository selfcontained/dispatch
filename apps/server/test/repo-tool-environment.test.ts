import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repoCommandEnvironment } from "../src/shared/lib/tool-environment.js";
import { runLifecycleHook } from "../src/agents/lifecycle-hooks.js";
import type { AgentRecord } from "../src/agents/types.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import type { CheckoutTestCommand } from "@dispatch/runner-host/testing";
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
async function fixture() {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "repo-command-env-"))
  );
  roots.push(root);
  const bin = path.join(root, ".nvm", "versions", "node", "v22.1.2", "bin");
  await mkdir(bin, { recursive: true });
  for (const name of ["node", "pnpm", "bun"])
    await writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
  vi.stubEnv("HOME", root);
  vi.stubEnv("PATH", "/usr/bin:/bin");
  return { root, bin };
}
describe("repo command environment policy", () => {
  it("preserves inherited PATH precedence, deduplicates, and retains other env values", async () => {
    const { root, bin } = await fixture();
    const inherited = {
      HOME: root,
      PATH: `/custom/bin:${bin}:/usr/bin`,
      KEEP: "value",
      DISPATCH_AGENT_ID: "old",
    };
    const env = repoCommandEnvironment(inherited);
    expect(env.PATH?.split(path.delimiter).slice(0, 3)).toEqual([
      "/custom/bin",
      bin,
      "/usr/bin",
    ]);
    expect(
      env.PATH?.split(path.delimiter).filter((dir) => dir === bin)
    ).toHaveLength(1);
    expect(env.KEEP).toBe("value");
    // The caller names the agent; an inherited id never leaks through.
    expect(env.DISPATCH_AGENT_ID).toBeUndefined();
    expect(inherited.DISPATCH_AGENT_ID).toBe("old");
  });
  it("authorizes the stop hook in its checkout and forwards only the agent environment to the executor", async () => {
    const { root, bin } = await fixture();
    const secrets = [
      "DATABASE_URL",
      "TEST_DATABASE_URL",
      "PGSERVICEFILE",
      "TLS_EXTRA",
      "OPENAI_API_KEY",
      "DISPATCH_MAC_APP_TOKEN",
    ];
    for (const key of secrets) vi.stubEnv(key, "server-only-sentinel");
    await mkdir(path.join(root, ".dispatch"));
    await writeFile(
      path.join(root, ".dispatch/tools.json"),
      JSON.stringify({ hooks: { stop: { command: ["fixture", "down"] } } })
    );
    const execute = vi.fn<CheckoutTestCommand>(async (input) => {
      expect(input.argv).toEqual(["fixture", "down"]);
      expect(input.directory).toBe(root);
      expect(input.env.DISPATCH_AGENT_ID).toBe("agt_environment");
      expect(input.env.PATH?.split(path.delimiter)).toContain(bin);
      expect(secrets.filter((key) => key in input.env)).toEqual([]);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const agent = {
      id: "agt_environment",
      cwd: root,
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    } as AgentRecord;
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
    } as unknown as import("fastify").FastifyBaseLogger;
    await runLifecycleHook(
      "stop",
      agent,
      logger,
      testCheckoutRunners(agent, { execute })
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
  it("orders numeric nvm versions while preserving an explicit inherited selection", async () => {
    const { root, bin } = await fixture();
    const old = path.join(root, ".nvm/versions/node/v16.20.2/bin");
    const ancient = path.join(root, ".nvm/versions/node/v9.9.9/bin");
    for (const dir of [old, ancient]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "node"), "fixture", { mode: 0o755 });
    }
    const entries = repoCommandEnvironment().PATH!.split(path.delimiter);
    expect(entries.indexOf(bin)).toBeLessThan(entries.indexOf(old));
    expect(entries.indexOf(old)).toBeLessThan(entries.indexOf(ancient));
    expect(
      repoCommandEnvironment({
        HOME: root,
        PATH: old + ":/usr/bin:/bin",
      }).PATH!.split(path.delimiter)[0]
    ).toBe(old);
  });
});
