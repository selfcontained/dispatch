import type { Runner, CallName } from "@dispatch/runner-protocol/contract";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/agents/types.js";
import { requestCheckoutCommand } from "../src/agents/checkout-commands.js";
import { resolveArchiveHooks } from "../src/agents/lifecycle-hooks.js";
import { discoverRepoTools } from "../src/server/mcp-checkout.js";
import { defaultRunnerPlacement } from "../src/runners/host.js";
import { testCheckoutRunners } from "./helpers/checkout-runner.js";

it("reports an oversized manifest to repo-tool discovery and archive-hook resolution", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "manifest-limit-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    await mkdir(path.join(root, ".dispatch"));
    await writeFile(
      path.join(root, ".dispatch/tools.json"),
      "x".repeat(256 * 1024 + 1)
    );
    const agent = {
      id: "agt_manifest_limit",
      cwd: root,
      placement: defaultRunnerPlacement(),
      worktreePath: null,
      workspacePath: null,
    } as AgentRecord;
    const runners = testCheckoutRunners(agent);
    const expected = {
      code: "too_large",
      message: expect.stringContaining(".dispatch/tools.json"),
    };
    const read = () =>
      requestCheckoutCommand(runners, agent, {
        kind: "read",
        checkout: "effective",
        path: ".dispatch/tools.json",
      });
    await expect(read()).rejects.toMatchObject({
      ...expected,
      message: expect.stringContaining("256 KiB"),
    });
    await expect(
      discoverRepoTools(
        {
          readRepoManifest: read,
          inspectCheckout: async () => {
            throw new Error(
              "Do not hide a size failure behind fallback discovery."
            );
          },
          runRepoCommand: async () => {
            throw new Error("Do not execute an oversized manifest.");
          },
        },
        agent
      )
    ).rejects.toMatchObject(expected);
    const peer = runners.child?.();
    if (!peer) throw new Error("Missing fixture carrier.");
    const call = peer.call.bind(peer);
    // This lightweight fixture serves file reads; provide only its known
    // external-ownership fact so the archive resolver reaches that same read.
    vi.spyOn(peer, "call").mockImplementation((async (
      op: string,
      input: unknown,
      options: unknown
    ) =>
      op === "workspace.observe"
        ? { ownership: "external", owner: null, borrowers: [], checkout: null }
        : call(
            op as CallName,
            input as never,
            options as never
          )) as Runner["call"]);
    const hooks = resolveArchiveHooks(agent, runners);
    await expect(hooks.next()).rejects.toMatchObject({
      ...expected,
      message: expect.stringContaining("256 KiB"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
