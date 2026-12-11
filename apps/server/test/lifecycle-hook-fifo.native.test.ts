/** OS FIFO semantics only; hook policy is covered in-process in lifecycle-hooks.test.ts. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { AgentRecord } from "../src/agents/types.js";
import { previewArchive } from "./helpers/archive.js";
import { runLifecycleHook } from "../src/agents/lifecycle-hooks.js";
import { startInProcessCheckoutRunner } from "./helpers/inprocess-checkout-runner.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import { writeFifo } from "./helpers/fifo.js";
it("reads an archive manifest from a FIFO for preview and execution", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hook-fifo-native-"));
  const agent = {
    id: "fifo",
    cwd: root,
    worktreePath: null,
    workspacePath: null,
    placement: controllerPlacement(),
  } as AgentRecord;
  const execute = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const fixture = await startInProcessCheckoutRunner({
    agents: [agent],
    execute,
  });
  const manifest = path.join(root, ".dispatch/tools.json");
  const source = JSON.stringify({
    hooks: {
      archive: { description: "Clean up", command: ["fixture-command"] },
    },
  });
  try {
    await mkdir(path.dirname(manifest));
    execFileSync("mkfifo", [manifest]);
    const [preview] = await Promise.all([
      previewArchive(
        {
          pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
          getRequiredAgent: async () => agent,
          localRunnerChild: () => fixture.session,
        },
        agent.id,
        vi.fn()
      ),
      writeFifo(manifest, source),
    ]);
    expect(preview.cleanupDescriptions).toEqual(["Clean up"]);
    await Promise.all([
      runLifecycleHook("archive", agent, { info() {}, warn() {} } as never, {
        child: () => fixture.session,
      }),
      writeFifo(manifest, source),
    ]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        argv: ["fixture-command"],
        env: expect.objectContaining({ DISPATCH_AGENT_ID: agent.id }),
      })
    );
  } finally {
    await fixture.stop();
    await rm(root, { recursive: true, force: true });
  }
});
