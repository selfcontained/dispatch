import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  sessionFromWire,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";
import { vi } from "vitest";
import { startPublicRunner } from "./public-runner.js";
import { buildMergeRiskEvidence } from "../../src/agents/merge-risk/evidence.js";
import {
  loadCodeowners,
  parseCodeowners,
  type CodeownersConfig,
} from "./codeowners.js";
export function ownerEvidence(owners: CodeownersConfig | null) {
  return buildMergeRiskEvidence({
    pullRequest: {
      number: 1,
      title: "Fixture",
      body: "",
      baseRef: "main",
      headRef: "topic",
      additions: 1,
      deletions: 0,
    },
    files: [{ path: "src/service.ts", additions: 1, deletions: 0 }],
    owners,
    reviews: [],
    briefing: "",
    ci: { status: "unknown" },
  } as never).change_summary.subsystems;
}
export function ownerReply(reply: Res<"checkout.read">) {
  return reply ? parseCodeowners(reply.data) : null;
}
export async function ownedCheckoutFixture(_workload?: unknown) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "owned-read-"))
  );
  const repo = path.join(root, "repo"),
    worktree = path.join(root, "worktree"),
    moved = path.join(root, "moved"),
    plain = path.join(root, "plain"),
    gone = path.join(root, "gone");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  const owners = async (dir: string, persona: string) => {
    await mkdir(path.join(dir, ".agents"), { recursive: true });
    await writeFile(
      path.join(dir, ".agents/owners.json"),
      JSON.stringify({
        version: 1,
        rules: [{ paths: ["src/**"], personas: [persona] }],
      })
    );
  };
  const seed = async (dir: string, persona: string) => {
    await mkdir(dir);
    git(dir, "init", "--quiet", "--initial-branch=main");
    await owners(dir, persona);
    git(dir, "add", ".");
    git(
      dir,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "pin"
    );
  };
  await seed(repo, "main-owner");
  await seed(moved, "moved-owner");
  await owners(plain, "folder-owner");
  git(repo, "worktree", "add", "--quiet", "-b", "work", worktree);
  await owners(worktree, "worktree-owner");
  git(repo, "worktree", "add", "--quiet", "-b", "gone", gone);
  await mkdir(path.join(moved, "sub"));
  const rows = [
    {
      name: "worktree",
      cwd: repo,
      worktreePath: worktree,
      workspacePath: null,
      expected: { "worktree-owner": 1 },
    },
    {
      name: "no-worktree",
      cwd: repo,
      worktreePath: null,
      workspacePath: null,
      expected: { "main-owner": 1 },
    },
    {
      name: "moved-repository",
      cwd: repo,
      worktreePath: worktree,
      workspacePath: moved,
      expected: { "worktree-owner": 1 },
    },
    {
      name: "moved-subfolder",
      cwd: repo,
      worktreePath: worktree,
      workspacePath: path.join(moved, "sub"),
      expected: { "worktree-owner": 1 },
    },
    {
      name: "gone-worktree",
      cwd: repo,
      worktreePath: gone,
      workspacePath: moved,
      expected: {},
    },
    {
      name: "non-repository",
      cwd: plain,
      worktreePath: null,
      workspacePath: null,
      expected: { "folder-owner": 1 },
    },
  ].map((r, i) => ({
    ...r,
    id: `agt_owned${i}`,
    worktreeBranch: "work",
    baseBranch: "main",
    home: r.worktreePath ?? r.cwd,
  }));

  let runner: Awaited<ReturnType<typeof startPublicRunner>>;
  const start = async () => {
    runner = await startPublicRunner({
      env: { HOME: root, PATH: process.env.PATH! },
      agents: rows.map((row) => ({ ...row, cwd: row.home })),
    });
    for (const row of rows)
      await vi.waitFor(async () => {
        await runner.lifecycle
          .connection()!
          .call("workspace.describe", { session: sessionFromWire(row.id) });
      });
  };
  await start();
  const peer = () => runner.lifecycle.connection()!;
  return {
    root,
    repo,
    worktree,
    moved,
    plain,
    gone,
    rows,
    operation: <K extends "checkout.read" | "checkout.access">(
      op: K,
      _row: (typeof rows)[number],
      input: Req<K>
    ) => peer().call(op, input),
    finalizeGone: () => rm(gone, { recursive: true, force: true }),
    main: async (row: (typeof rows)[number]) =>
      ownerEvidence(await loadCodeowners(row.home).catch(() => null)),
    read: (
      row: (typeof rows)[number],
      checkout: "current" | "launch",
      request: Omit<Req<"checkout.read">, "target"> = {
        path: ".agents/owners.json",
        encoding: "utf8",
        maxBytes: null,
      }
    ) =>
      peer().call("checkout.read", {
        target: { session: sessionFromWire(row.id), checkout },
        ...request,
      } as Req<"checkout.read">),
    access: (
      row: (typeof rows)[number],
      checkout: "current" | "launch",
      request: Omit<Req<"checkout.access">, "target">
    ) =>
      peer().call("checkout.access", {
        target: { session: sessionFromWire(row.id), checkout },
        ...request,
      }),
    direct: (row: (typeof rows)[number]) =>
      peer().call("checkout.read", {
        target: { path: row.home as never },
        path: ".agents/owners.json",
        encoding: "utf8",
        maxBytes: null,
      }),
    close: async () => {
      await runner.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}
