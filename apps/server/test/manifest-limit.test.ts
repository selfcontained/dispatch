import type { IncomingMessage, ServerResponse } from "node:http";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { handleMcpRequest } from "../src/shared/mcp/server.js";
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
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";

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

it("sends the named size diagnostic when MCP catalog setup fails after hijack", async () => {
  const message =
    ".dispatch/tools.json exceeds the 256 KiB manifest limit (262144 bytes).";
  const writeHead = vi.fn(),
    end = vi.fn();
  await handleMcpRequest(
    {} as IncomingMessage,
    { writeHead, end } as unknown as ServerResponse,
    { jsonrpc: "2.0", id: 42, method: "initialize" },
    {
      agent: {
        id: "agt_manifest_limit",
        name: "Fixture",
        cwd: "/fixture",
        parentAgentId: null,
        baseBranch: "main",
      } as never,
      repoRoot: "/fixture",
      worktreeRoot: null,
      discoverRepoTools: async () => {
        throw new RunnerCallError({ code: "too_large", message });
      },
    }
  );
  expect(writeHead).toHaveBeenCalledWith(413, {
    "content-type": "application/json",
  });
  expect(JSON.parse(end.mock.calls[0]![0])).toEqual({
    jsonrpc: "2.0",
    id: 42,
    error: { code: -32000, message, data: { code: "too_large" } },
  });
});
