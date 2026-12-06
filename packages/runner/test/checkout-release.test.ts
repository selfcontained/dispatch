import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BindingStore } from "../src/local/bindings.js";
import { workspaceHandlers } from "../src/core/workspace.js";
import { workspaceWorkload } from "../src/workload/agents/checkout-worker.js";
import {
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
let scratch: string;
let fixture: string;
let repo: string;
let checkout: string;
let bin: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function put(root: string, file: string, content: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

beforeAll(() => {
  scratch = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "dispatch-checkout-inspection-"))
  );
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeEach(() => {
  fixture = mkdtempSync(path.join(scratch, "repo-"));
  repo = path.join(fixture, "origin");
  checkout = path.join(fixture, "linked worktree");
  bin = path.join(fixture, "bin");
  mkdirSync(bin);
  mkdirSync(repo);
  vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Checkout test");
  git(repo, "config", "commit.gpgsign", "false");
  put(repo, "rename source.txt", "rename");
  put(repo, "cancel.txt", "original");
  put(repo, "deleted.txt", "delete");
  put(repo, "unstaged.txt", "before");
  put(repo, ".gitignore", "ignore.me\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  git(repo, "worktree", "add", "-b", "feature", checkout);
  git(repo, "remote", "add", "origin", repo);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

/** Explicit child core fixture for this row's workspace operations. */
async function localSession(row: {
  id: string;
  worktreePath: string;
  worktreeBranch: string;
  baseBranch: string;
}) {
  const state = path.join(fixture, "runner-state");
  const store = new BindingStore(state);
  await store.import([
    {
      session: row.id,
      path: row.worktreePath,
      currentPath: null,
      worktree: {
        path: row.worktreePath,
        branch: row.worktreeBranch,
        base: row.baseBranch,
      },
    },
  ]);
  const calls = workspaceHandlers(state, store, workspaceWorkload);
  const child = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    async call(op: string, request: any) {
      const handler = calls[op as keyof typeof calls];
      if (!handler) throw new Error(`Unexpected ${op}`);
      return handler(request, {
        emit: () => {},
        receiveBlob: async () => {
          throw new Error("No blobs in this fixture");
        },
      });
    },
  } as unknown as Runner;
  return child;
}

async function observeThrough(runner: Runner, id: string) {
  return runner.call("workspace.observe", { session: sessionFromWire(id) });
}

async function releaseThrough(
  runner: Runner,
  row: { id: string; worktreeBranch: string; baseBranch: string }
) {
  const { removed } = await runner.call("workspace.release", {
    session: sessionFromWire(row.id),
    deleteBranch: row.worktreeBranch !== row.baseBranch,
    originalBranch: row.worktreeBranch,
  });
  return removed ? ("released" as const) : ("retained" as const);
}

describe("native runner checkout release", () => {
  async function adapter() {
    const binding = {
      id: "agent-fixture",
      worktreePath: checkout,
      worktreeBranch: "feature",
      baseBranch: "main",
    };
    const runner = await localSession(binding);
    return {
      observe: () => observeThrough(runner, binding.id),
      release: (_expectedState: string) => releaseThrough(runner, binding),
    };
  }

  it("removes a clean switched worktree and deletes the pre-existing current branch", async () => {
    git(repo, "branch", "user-owned", "main");
    git(checkout, "switch", "user-owned");
    const runner = await adapter();
    const { checkout: observed } = await runner.observe();
    expect(observed).toMatchObject({
      branch: "user-owned",
      unmerged: false,
      uncommittedFiles: [],
    });
    expect(await runner.release(observed!.stateId)).toBe("released");
    expect(existsSync(checkout)).toBe(false);
    expect(git(repo, "branch", "--list", "user-owned")).toBe("");
    expect(await runner.release(observed!.stateId)).toBe("released");
  });

  it("removes the owned branch when it is still checked out", async () => {
    const runner = await adapter();
    const { checkout: observed } = await runner.observe();
    expect(observed?.branch).toBe("feature");
    expect(await runner.release(observed!.stateId)).toBe("released");
    expect(existsSync(checkout)).toBe(false);
    expect(git(repo, "branch", "--list", "feature")).toBe("");
  });

  it.each([
    [
      "an untracked nested repository",
      () => {
        put(checkout, "nested/inner.txt", "nested work");
        git(path.join(checkout, "nested"), "init", "-q");
      },
    ],
    [
      "an untracked file above 16 MiB",
      () => put(checkout, "big.bin", "x".repeat(16 * 1024 * 1024 + 1)),
    ],
    [
      "more than 10,000 dirty files",
      () => {
        const uncommittedFiles = Array.from(
          { length: 10_001 },
          (_, i) => `?? many/${i}.txt`
        );
        vi.spyOn(workspaceWorkload, "observe").mockResolvedValue({
          path: checkout,
          branch: "feature",
          stateId: "large-inventory",
          unmerged: false,
          changedFiles: [],
          uncommittedFiles,
        });
      },
    ],
  ])("observes and removes a worktree with %s", async (_name, dirty) => {
    dirty();
    const runner = await adapter();
    const { checkout: observed } = await runner.observe();
    expect(observed?.uncommittedFiles.length).toBeGreaterThan(0);
    if (_name === "more than 10,000 dirty files")
      expect(observed?.uncommittedFiles).toHaveLength(10_001);
    expect(await runner.release(observed!.stateId)).toBe("released");
    expect(existsSync(checkout)).toBe(false);
    expect(git(repo, "branch", "--list", "feature")).toBe("");
  });

  it("removes a native checkout edited after the runner observed it", async () => {
    put(checkout, "draft.txt", "first version");
    const runner = await adapter();
    const { checkout: observed } = await runner.observe();
    expect(observed?.uncommittedFiles).toEqual(["?? draft.txt"]);
    put(checkout, "draft.txt", "second version");
    expect(await runner.release(observed!.stateId)).toBe("released");
    expect(existsSync(checkout)).toBe(false);
    expect(git(repo, "branch", "--list", "feature")).toBe("");
  });
});
