import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { AgentManager } from "./helpers/agent-manager.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import { startPublicRunner } from "./helpers/public-runner.js";
it("manager maps an unavailable roots observation to 503 and reads the recovered public host", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "manager-root-recovery-"))
  );
  const repo = join(root, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "--quiet", repo]);
  const agent = {
    id: "root-recovery",
    cwd: repo,
    placement: controllerPlacement(),
    workspacePath: null,
    worktreePath: null,
  };
  const host = await startPublicRunner({
    env: { HOME: root, PATH: process.env.PATH! },
    agents: [agent],
  });
  try {
    const publicPeer = host.lifecycle.connection()!;
    let available = true;
    const peer = {
      ...publicPeer,
      call: (async (...args: Parameters<Runner["call"]>) => {
        if (!available)
          throw new RunnerCallError({
            code: "unavailable",
            message: "Runner connection lost",
          });
        return publicPeer.call(...args);
      }) as Runner["call"],
    };
    const read = () =>
      AgentManager.prototype.inspectCheckout.call(
        { checkoutReadRunners: () => ({ child: () => peer }) } as never,
        agent as never,
        { kind: "roots" }
      );
    const { vi } = await import("vitest");
    await vi.waitFor(async () =>
      expect(await read()).toEqual({
        kind: "roots",
        checkoutRoot: repo,
        repositoryRoot: repo,
      })
    );
    const expected = await read();
    available = false;
    await expect(read()).rejects.toMatchObject({ statusCode: 503 });
    await expect(read()).rejects.toMatchObject({ statusCode: 503 });
    available = true;
    expect(await read()).toEqual(expected);
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});
