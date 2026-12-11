import { RepositoryGit } from "./helpers/repository-git.js";
import { inferRepositoryUrl } from "../../runner/src/workload/agents/checkout-worker.js";
import { spawn } from "node:child_process";
import { runnerGitArgs } from "../../runner/src/workload/agents/remote/runner.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  realpath,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  RunnerRepositories,
  prepareScratchSession,
} from "../../runner/src/workload/agents/remote/session-storage.js";
import { type RepositoryCheckout } from "../../runner/src/workload/agents/remote/protocol.js";

import {
  parseRepository,
  repositoryUrl,
} from "../../runner-host/src/agents/remote/repository.js";

const execute = promisify(execFile);

async function git(...args: string[]) {
  return (
    await execute("git", args, {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    })
  ).stdout;
}

it("gives each session private scratch storage and reuses it when restarted", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "dispatch-runner-session-")
  );
  try {
    const uid = process.getuid!();
    const gid = process.getgid!();
    const first = await prepareScratchSession(root, "first", uid, gid);
    const second = await prepareScratchSession(root, "second", uid, gid);
    expect(first).not.toBe(second);
    expect((await stat(first)).mode & 0o777).toBe(0o700);
    await writeFile(path.join(first, "marker"), "session data");
    expect(await prepareScratchSession(root, "first", uid, gid)).toBe(first);
    expect(await readFile(path.join(first, "marker"), "utf8")).toBe(
      "session data"
    );
    await expect(readFile(path.join(second, "marker"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("sanitizes project origins and rejects unsupported transport or credentials", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dispatch-runner-origin-"));
  try {
    await git("init", root);
    await git(
      "-C",
      root,
      "remote",
      "add",
      "origin",
      "https://user:secret@example.test/fixture.git"
    );
    expect(await inferRepositoryUrl(root)).toBe(
      "https://example.test/fixture.git"
    );
    await git(
      "-C",
      root,
      "config",
      "--add",
      "remote.origin.url",
      "https://example.test/other.git"
    );
    await expect(inferRepositoryUrl(root)).rejects.toThrow(
      "no unambiguous HTTPS"
    );
    expect(repositoryUrl("git@example.test:owner/repo.git", true)).toBe(
      "https://example.test/owner/repo.git"
    );
    for (const value of [
      "/local/repo",
      "file:///tmp/repo",
      "ssh://example.test/repo",
      "ext::some-command",
      "https://user:secret@example.test/repo",
      "https://example.test/repo?token=secret",
    ])
      expect(() => repositoryUrl(value)).toThrow("credential-free HTTPS");
    expect(() =>
      parseRepository({ checkout: { kind: "branch", branch: "--force" } })
    ).toThrow("valid checkout branch");
    expect(() =>
      parseRepository({
        checkout: { kind: "pr", branch: "topic", number: "1" },
      })
    ).toThrow("positive integer");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

async function withRepositories(
  run: (fixture: {
    git: RepositoryGit;
    repository: RunnerRepositories;
    prepare: (key: string, checkout: RepositoryCheckout) => Promise<string>;
    remove: (key: string, checkout: RepositoryCheckout) => Promise<void>;
    restart: () => void;
    plans: Map<string, unknown>;
  }) => Promise<void>
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "repository-port-"));
  const git = new RepositoryGit(),
    plans = new Map<string, any>();
  const url = "https://example.test/fixture.git";
  let repository = new RunnerRepositories(
    path.join(root, "cache"),
    process.getuid!(),
    process.getgid!(),
    git.run,
    async () => "!fixture-gh auth git-credential"
  );
  const fixture = {
    git,
    get repository() {
      return repository;
    },
    plans,
    prepare: (key: string, checkout: RepositoryCheckout) =>
      repository.prepare(
        path.join(root, key),
        { url, checkout },
        {
          read: async () => plans.get(key) ?? null,
          write: async (plan) => {
            plans.set(key, plan);
          },
          clear: async () => {
            plans.delete(key);
          },
        }
      ),
    remove: (key: string, checkout: RepositoryCheckout) =>
      repository.remove(path.join(root, key), { url, checkout }),
    restart: () => {
      repository = new RunnerRepositories(
        path.join(root, "cache"),
        process.getuid!(),
        process.getgid!(),
        git.run
      );
    },
  };
  try {
    await run(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
it("resumes a reserved worktree after its review-base write is interrupted", () =>
  withRepositories(async (f) => {
    const checkout = { kind: "new", branch: "retry", base: "topic" } as const;
    f.git.failReviewBase = true;
    await expect(f.prepare("retry", checkout)).rejects.toThrow(
      "Could not update"
    );
    const reserved = [...f.git.worktrees.keys()][0];
    f.restart();
    await expect(f.prepare("retry", checkout)).resolves.toBe(reserved);
    expect(f.git.configs.get("branch.retry.runnerReviewBase")).toBe("topic");
    expect(f.plans.has("retry")).toBe(false);
  }));
it("isolates worktrees, refuses occupied/default branches, and preserves branches on removal", () =>
  withRepositories(async (f) => {
    const a = { kind: "new", branch: "work" } as const,
      b = { kind: "branch", branch: "topic" } as const;
    const [first, second] = await Promise.all([
      f.prepare("a", a),
      f.prepare("b", b),
    ]);
    expect(first).not.toBe(second);
    expect(f.git.worktrees.get(first)).toBe("work");
    expect(f.git.worktrees.get(second)).toBe("topic");
    await expect(f.prepare("a", a)).resolves.toBe(first);
    await expect(f.prepare("c", b)).rejects.toThrow("occupied");
    await expect(
      f.prepare("c", { kind: "branch", branch: "main" })
    ).rejects.toThrow("default branch");
    await expect(
      f.prepare("c", { kind: "new", branch: "topic" })
    ).rejects.toThrow("already exists");
    await f.remove("b", b);
    await f.remove("b", b);
    expect(f.git.refs.get("topic")).toBe("b".repeat(40));
    const allowed = {
      kind: "branch",
      branch: "main",
      allowDefault: true,
    } as const;
    await f.prepare("c", allowed);
    await expect(f.prepare("other", allowed)).rejects.toThrow("occupied");
  }));
it("refreshes PR heads, rejects mismatches and preserves divergent local work", () =>
  withRepositories(async (f) => {
    const pr = { kind: "pr", branch: "topic", number: 1 } as const;
    await f.prepare("pr", pr);
    await f.remove("pr", pr);
    const old = "b".repeat(40),
      updated = "c".repeat(40);
    f.git.remote.set("topic", updated);
    f.git.pulls.set(1, updated);
    f.git.ancestors.add(`${old}:${updated}`);
    await f.prepare("pr", pr);
    expect(f.git.refs.get("topic")).toBe(updated);
    expect(f.git.upstreams.get("topic")).toBe("refs/remotes/origin/topic");
    await f.remove("pr", pr);
    f.git.remote.set("topic", "d".repeat(40));
    await expect(
      f.prepare("pr", { kind: "branch", branch: "topic" })
    ).rejects.toThrow("has local work");
    expect(f.git.refs.get("topic")).toBe(updated);
    await expect(
      f.prepare("other", { kind: "pr", branch: "topic", number: 2 })
    ).rejects.toThrow("does not match");
  }));
it("pins an implicit default through occupied and interrupted tracking retries", () =>
  withRepositories(async (f) => {
    f.git.defaultBranch = "trunk";
    f.git.remote.set("trunk", "c".repeat(40));
    const checkout = { kind: "default" } as const;
    f.git.failTracking = true;
    await expect(f.prepare("implicit", checkout)).rejects.toThrow(
      "Could not update"
    );
    f.git.defaultBranch = "main";
    f.restart();
    await f.prepare("implicit", checkout);
    expect(f.git.upstreams.get("trunk")).toBe("refs/remotes/origin/trunk");
    // Busy retries keep the initially selected branch after HEAD moves.
    f.git.defaultBranch = "trunk";
    await expect(f.prepare("waiting", checkout)).rejects.toThrow("occupied");
    f.git.defaultBranch = "main";
    await f.remove("implicit", checkout);
    const recovered = await f.prepare("waiting", checkout);
    expect(f.git.worktrees.get(recovered)).toBe("trunk");
    await expect(f.prepare("waiting", checkout)).resolves.toBe(recovered);
  }));

it("uses only the runner GitHub helper for a private repository credential request", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "dispatch-runner-credential-")
  );
  try {
    const gh = path.join(root, "gh");
    const calls = path.join(root, "calls");
    const global = path.join(root, "gitconfig");
    await writeFile(
      gh,
      '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$FIXTURE_CALLS"\ncat >> "$FIXTURE_CALLS"\nprintf \'username=fixture\\npassword=synthetic-token\\n\'\n',
      { mode: 0o700 }
    );
    await writeFile(
      global,
      "[credential]\n  helper = !echo unsafe-helper >&2\n"
    );
    const args = runnerGitArgs.map((arg) => arg.replace("/usr/bin/gh", gh));
    const credential = (host: string) =>
      new Promise<{ status: number | null; out: string; err: string }>(
        (resolve, reject) => {
          const child = spawn(
            "git",
            [
              "-C",
              root,
              ...args,
              "-c",
              "credential.useHttpPath=true",
              "credential",
              "fill",
            ],
            {
              env: {
                PATH: process.env.PATH,
                HOME: root,
                GIT_CONFIG_GLOBAL: global,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_TERMINAL_PROMPT: "0",
                FIXTURE_CALLS: calls,
              },
            }
          );
          let out = "",
            err = "";
          child.stdout.on("data", (chunk) => (out += chunk));
          child.stderr.on("data", (chunk) => (err += chunk));
          child.once("error", reject);
          child.once("close", (status) => resolve({ status, out, err }));
          child.stdin.end(
            `protocol=https\nhost=${host}\npath=fixture/managed-private.git\n\n`
          );
        }
      );
    expect(await credential("github.com")).toMatchObject({
      status: 0,
      out: expect.stringContaining("password=synthetic-token"),
      err: "",
    });
    expect(await readFile(calls, "utf8")).toContain(
      "path=fixture/managed-private.git"
    );
    await rm(calls);
    const rejected = await credential("example.test");
    expect(rejected.status).not.toBe(0);
    expect(rejected.err).not.toContain("unsafe-helper");
    await expect(readFile(calls)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
