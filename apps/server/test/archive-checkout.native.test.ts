/** Native Git observation/release edge cases; app policy lives in archive-policy.test.ts. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import {
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { finishCheckout, type ArchiveDeps } from "./helpers/archive.js";
import { startPublicRunner } from "./helpers/public-runner.js";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import {
  controllerPlacement,
  placementForRunner,
} from "./helpers/runner-host-public.js";
import { type EnrolledFixture as RemoteRunnerService } from "./helpers/runner-host-public.js";
import type { AgentRecord, WorktreeCleanupMode } from "../src/agents/types.js";

let fixture: string;
let repo: string;
let checkout: string;
let publicRunner: Awaited<ReturnType<typeof startPublicRunner>>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  fixture = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "archive-policy-"))
  );
  repo = path.join(fixture, "origin");
  checkout = path.join(fixture, "worktree");
  execFileSync("mkdir", [repo]);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "feature", checkout);
  publicRunner = await startPublicRunner({
    env: {
      HOME: fixture,
      PATH: process.env.PATH!,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    agents: [
      {
        id: "agent-fixture",
        cwd: checkout,
        worktreePath: checkout,
        workspacePath: null,
        worktreeBranch: "feature",
        baseBranch: "main",
      },
    ],
  });
  await publicRunner.lifecycle
    .connection()!
    .call("workspace.describe", { session: sessionFromWire("agent-fixture") });
});

afterEach(async () => {
  vi.useRealTimers();
  await publicRunner?.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

// The former tests pinned controller-side cleanup even when the child disowned
// a checkout. The common policy trusts runner ownership and never falls back to
// deleting the row's path. Both transports below use the real Git release port.
const clean = async () => ({
  ownership: "owned",
  owner: "agent-fixture",
  borrowers: [] as string[],
  checkout: (
    await publicRunner.lifecycle
      .connection()!
      .call("workspace.observe", { session: sessionFromWire("agent-fixture") })
  ).checkout,
});
function fixtureRunner(
  kind: "local" | "runner",
  options: {
    ownership?: "owned" | "external" | "borrowed" | "none";
    borrowers?: string[];
    observeError?: string;
    releaseError?: string;
    retireError?: string;
    retireHung?: boolean;
    ready?: boolean;
    coOwner?: boolean;
    stopped?: boolean;
  } = {}
) {
  let notifyRetirement!: () => void;
  const retirementStarted = new Promise<void>((resolve) => {
    notifyRetirement = resolve;
  });
  const calls: { op: string; input: any }[] = [];
  const call = vi.fn(async (op: string, input: any) => {
    calls.push({ op, input });
    if (op === "workspace.observe") {
      if (options.observeError)
        throw new RunnerCallError({
          code: options.observeError as never,
          message: "observe",
        });
      const observed = await clean();
      return {
        ...observed,
        ownership: options.ownership ?? "owned",
        owner:
          options.ownership === "external" || options.ownership === "none"
            ? null
            : options.ownership === "borrowed"
              ? "other"
              : "agent-fixture",
        borrowers: options.borrowers ?? [],
        ...(options.ownership &&
          options.ownership !== "owned" && { checkout: null }),
      };
    }
    if (op === "session.retire") {
      notifyRetirement();
      if (options.retireHung) return new Promise(() => {});
      if (options.retireError)
        throw new RunnerCallError({
          code: options.retireError as never,
          message: "retire",
        });
      return {};
    }
    if (op === "workspace.release") {
      if (options.releaseError)
        throw new RunnerCallError({
          code: options.releaseError as never,
          message: "release",
        });
      return publicRunner.lifecycle
        .connection()!
        .call("workspace.release", input);
    }
    throw new Error(`Unexpected archive operation ${op}`);
  });
  const pool = {
    query: vi.fn(async (sql: string) =>
      options.coOwner && sql.includes("SELECT id")
        ? { rows: [{ id: "other" }] }
        : { rows: [] }
    ),
  } as unknown as Pool;
  const logger = {
    warn: vi.fn(),
    info: vi.fn(),
  } as unknown as FastifyBaseLogger;
  const runtime = { clearDeliveryState: vi.fn() };
  const child = {
    call,
    connection: {
      state: options.ready === false ? "unavailable" : "ready",
      epoch: 1,
      onChange: () => () => {},
    },
  } as unknown as Runner;
  const remote = {
    call: (_id: string, op: string, input: any) => call(op, input),
    connectionEpoch: () => (options.ready === false ? undefined : 1),
  } as unknown as RemoteRunnerService;
  const agent = {
    id: "agent-fixture",
    cwd: repo,
    worktreePath: checkout,
    worktreeBranch: "feature",
    baseBranch: "main",
    placement:
      kind === "local" ? controllerPlacement() : placementForRunner("fixture"),
  } as AgentRecord;
  const deps = {
    pool,
    logger,
    runtime,
    localRunnerChild: () => child,
    remote,
  } as unknown as ArchiveDeps;
  return {
    retirementStarted,
    calls,
    call,
    pool,
    runtime,
    agent,
    run: (mode: WorktreeCleanupMode) =>
      finishCheckout(deps, agent, mode, options.stopped !== false, {}),
  };
}

describe("native archive Git facts", () => {
  const kind = "local" as const;
  it.each(["dirty", "unmerged"] as const)(
    "auto retains %s; force removes",
    async (state) => {
      writeFileSync(path.join(checkout, "draft.txt"), "draft");
      if (state === "unmerged") {
        git(checkout, "add", ".");
        git(checkout, "commit", "-qm", "unlanded");
      }
      const f = fixtureRunner(kind);
      expect(await f.run("auto")).toBe(false);
      expect(existsSync(checkout)).toBe(true);
      expect(f.calls.map((c) => c.op)).toEqual([
        "workspace.observe",
        "session.retire",
      ]);
      expect(await f.run("force")).toBe(false);
      expect(existsSync(checkout)).toBe(false);
    }
  );
  it("keeps a switched branch with unlanded work despite the recorded base", async () => {
    writeFileSync(path.join(checkout, "draft.txt"), "draft");
    git(checkout, "add", ".");
    git(checkout, "commit", "-qm", "unlanded");
    git(repo, "branch", "release", "feature");
    git(repo, "branch", "pre-existing", "release");
    git(checkout, "switch", "pre-existing");
    const f = fixtureRunner(kind);
    f.agent.baseBranch = "release";
    expect(await f.run("auto")).toBe(false);
    expect(existsSync(checkout)).toBe(true);
    expect(git(repo, "branch", "--list", "pre-existing")).toContain(
      "pre-existing"
    );
    expect(git(repo, "branch", "--list", "feature")).toContain("feature");
  });
  it.each(["missing base", "reverted diff"] as const)(
    "preserves automatic cleanup for %s",
    async (state) => {
      writeFileSync(path.join(checkout, "draft.txt"), "draft");
      git(checkout, "add", ".");
      git(checkout, "commit", "-qm", "unlanded");
      if (state === "missing base") git(repo, "branch", "-m", "main", "trunk");
      else {
        git(checkout, "rm", "draft.txt");
        git(checkout, "commit", "-qm", "revert");
      }
      const f = fixtureRunner(kind);
      expect(await f.run("auto")).toBe(false);
      expect(existsSync(checkout)).toBe(false);
      expect(git(repo, "branch", "--list", "feature")).toBe("");
    }
  );
  it.each(["metadata", "index", "index with commits"])(
    "retries unreadable %s without losing checkout or branch",
    async (state) => {
      if (state === "metadata")
        writeFileSync(path.join(checkout, ".git"), "invalid metadata");
      else {
        if (state === "index with commits") {
          writeFileSync(path.join(checkout, "draft.txt"), "draft");
          git(checkout, "add", ".");
          git(checkout, "commit", "-qm", "unlanded");
        }
        const index = path.resolve(
          checkout,
          git(checkout, "rev-parse", "--git-path", "index")
        );
        writeFileSync(index, Buffer.alloc(16, 7));
      }
      const f = fixtureRunner(kind);
      expect(await f.run("auto")).toBe(true);
      expect(existsSync(checkout)).toBe(true);
      expect(git(repo, "branch", "--list", "feature")).toContain("feature");
      expect(f.calls.some((c) => c.op === "workspace.release")).toBe(false);
    }
  );
  it("releases a checkout whose directory is already gone", async () => {
    rmSync(checkout, { recursive: true, force: true });
    const f = fixtureRunner(kind);
    expect(await f.run("auto")).toBe(false);
    expect(f.calls.map((c) => c.op)).toEqual([
      "workspace.observe",
      "workspace.release",
      "session.retire",
    ]);
  });
});
