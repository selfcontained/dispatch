const WORKTREE_LOCAL_CONFIG_FILES = [
  ".env",
  ".env.local",
  ".env.development.local",
  ".env.production.local",
  ".env.test.local",
  ".dev.vars",
  "local.settings.json",
  "terraform.tfvars",
  "terraform.tfvars.json",
];
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/workload/shared/lib/run-command.js", () => ({
  runCommand: vi.fn(),
}));

const {
  setupAgentWorkspace: setupWorkloadWorkspace,
  installWorkspaceDependencies,
} = await import("../src/workload/agents/workspace-prep.js");
const { withToolSearchPath } =
  await import("../src/workload/shared/lib/tool-environment.js");
const { runCommand } =
  await import("../src/workload/shared/lib/run-command.js");

const noopLogger = (() => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    silent: vi.fn(),
    level: "silent",
    child: () => logger,
  };
  return logger as unknown as import("fastify").FastifyBaseLogger;
})();

let tempRoot: string;
let originalCwd: string;
let worktreePath: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "worktree-setup-test-"));
  originalCwd = path.join(tempRoot, "src-repo");
  worktreePath = path.join(tempRoot, "wt");
  await mkdir(originalCwd, { recursive: true });
  await mkdir(worktreePath, { recursive: true });
  vi.mocked(runCommand).mockReset();
  // Default: any package-manager invocation succeeds with empty output.
  vi.mocked(runCommand).mockResolvedValue({
    exitCode: 0,
    stdout: "",
    stderr: "",
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tempRoot, { recursive: true, force: true });
});

describe("setupAgentWorkspace — local config copy", () => {
  it("copies .env from the source repo into the worktree when present", async () => {
    await writeFile(path.join(originalCwd, ".env"), "FOO=bar\nBAZ=qux\n");
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);

    const copied = await readFile(path.join(worktreePath, ".env"), "utf-8");
    expect(copied).toBe("FOO=bar\nBAZ=qux\n");
  });

  it("does not error when the source .env is missing (best-effort)", async () => {
    await expect(
      setupAgentWorkspace(originalCwd, worktreePath, noopLogger)
    ).resolves.toBeUndefined();
    // Confirm no .env was created in the worktree.
    await expect(readFile(path.join(worktreePath, ".env"))).rejects.toThrow();
  });
});

describe("setupAgentWorkspace — auto deps install", () => {
  it("runs pnpm install with the service PATH fallback and no CI when a lockfile is present", async () => {
    vi.stubEnv("HOME", path.join(tempRoot, "home"));
    vi.stubEnv("PATH", "/service/bin");
    vi.stubEnv("CI", undefined);
    await writeFile(
      path.join(worktreePath, "pnpm-lock.yaml"),
      "lockfileVersion: 6\n"
    );
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);

    const installCall = vi
      .mocked(runCommand)
      .mock.calls.find(([cmd]) => cmd === "pnpm");
    expect(installCall).toBeDefined();
    expect(installCall?.[1]).toEqual(["install"]);
    expect(installCall?.[2]?.cwd).toBe(worktreePath);
    expect(installCall?.[2]?.env).toEqual(withToolSearchPath());
    expect(installCall?.[2]?.env?.CI).toBeUndefined();
    expect(installCall?.[2]?.env?.PATH?.split(path.delimiter)).toContain(
      path.join(tempRoot, "home/.local/bin")
    );
  });

  it("falls through the priority order — pnpm > yarn > npm > bun", async () => {
    // Both pnpm and yarn lockfiles present; pnpm wins.
    await writeFile(path.join(worktreePath, "pnpm-lock.yaml"), "");
    await writeFile(path.join(worktreePath, "yarn.lock"), "");
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);

    const calls = vi.mocked(runCommand).mock.calls.map(([cmd]) => cmd);
    expect(calls).toContain("pnpm");
    expect(calls).not.toContain("yarn");
  });

  it("runs npm install when only package-lock.json is present", async () => {
    await writeFile(path.join(worktreePath, "package-lock.json"), "{}");
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);

    const installCall = vi
      .mocked(runCommand)
      .mock.calls.find(([cmd]) => cmd === "npm");
    expect(installCall).toBeDefined();
    expect(installCall?.[1]).toEqual(["install"]);
  });

  it("runs bun install when only bun.lockb is present", async () => {
    await writeFile(path.join(worktreePath, "bun.lockb"), "");
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);

    const installCall = vi
      .mocked(runCommand)
      .mock.calls.find(([cmd]) => cmd === "bun");
    expect(installCall).toBeDefined();
  });

  it("supports current Bun text lockfiles", async () => {
    await writeFile(path.join(worktreePath, "bun.lock"), "");
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);
    expect(vi.mocked(runCommand).mock.calls[0]?.[0]).toBe("bun");
  });

  it("reports ordered phases and the actual install failure while continuing", async () => {
    await writeFile(path.join(worktreePath, "pnpm-lock.yaml"), "");
    vi.mocked(runCommand).mockRejectedValue(new Error("spawn pnpm ENOENT"));
    const onProgress = vi.fn().mockResolvedValue(undefined);
    await setupAgentWorkspace(
      originalCwd,
      worktreePath,
      noopLogger,
      onProgress
    );
    expect(onProgress.mock.calls.map(([step]) => step)).toEqual([
      { phase: "env" },
      { phase: "deps" },
      {
        phase: "deps",
        status: "failed",
        detail: expect.stringContaining("spawn pnpm ENOENT"),
      },
    ]);
  });

  it("invokes no install command when no lockfile is present", async () => {
    await setupAgentWorkspace(originalCwd, worktreePath, noopLogger);

    const calls = vi.mocked(runCommand).mock.calls;
    expect(calls).toEqual([]);
  });

  it("survives a failing install (logs warn, does not propagate)", async () => {
    const warnSpy = vi.fn();
    const logger = {
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
      debug: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      silent: vi.fn(),
      level: "silent",
      child: () => logger,
    } as unknown as import("fastify").FastifyBaseLogger;

    await writeFile(path.join(worktreePath, "pnpm-lock.yaml"), "");
    vi.mocked(runCommand).mockRejectedValue(new Error("install crashed"));

    await expect(
      setupAgentWorkspace(originalCwd, worktreePath, logger)
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[1]).toBe("Dependency install failed.");
    expect(
      JSON.parse(JSON.stringify(warnSpy.mock.calls[0]?.[0]))
    ).toMatchObject({
      err: { name: "Error", message: "install crashed" },
      packageManager: "pnpm",
      worktreePath,
    });
  });

  it.each([
    { timedOut: true, timeoutMs: 120_000, stderrTail: "fetching packages" },
    { timedOut: false, exitCode: 42, stderrTail: "install denied" },
  ])("logs serializable command diagnostics: %j", async (diagnostics) => {
    await writeFile(path.join(worktreePath, "pnpm-lock.yaml"), "");
    vi.mocked(runCommand).mockRejectedValue(
      Object.assign(new Error("pnpm install failed"), diagnostics)
    );
    const logger = { info: vi.fn(), warn: vi.fn() };
    await setupAgentWorkspace(originalCwd, worktreePath, logger);
    expect(
      JSON.parse(JSON.stringify(logger.warn.mock.calls[0]?.[0]))
    ).toMatchObject({
      err: { message: "pnpm install failed", ...diagnostics },
    });
    expect(vi.mocked(runCommand).mock.calls[0]?.[2]?.timeoutMs).toBe(120_000);
  });
});

function setupAgentWorkspace(
  ...[source, destination, logger, progress]: [
    string,
    string,
    Parameters<typeof setupWorkloadWorkspace>[2],
    Parameters<typeof setupWorkloadWorkspace>[4]?,
  ]
) {
  return setupWorkloadWorkspace(
    source,
    destination,
    logger,
    WORKTREE_LOCAL_CONFIG_FILES,
    progress
  );
}

it("passes an explicitly supplied install deadline without changing the default", async () => {
  await writeFile(path.join(worktreePath, "package-lock.json"), "{}");
  await installWorkspaceDependencies(
    worktreePath,
    noopLogger,
    undefined,
    1_000
  );
  expect(vi.mocked(runCommand).mock.calls[0]?.[2]?.timeoutMs).toBe(1_000);
  await installWorkspaceDependencies(worktreePath, noopLogger);
  expect(vi.mocked(runCommand).mock.calls[1]?.[2]?.timeoutMs).toBe(120_000);
});
