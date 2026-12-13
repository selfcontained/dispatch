import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertHostSurvivalOnRestart,
  createReleaseRuntime,
} from "../src/server/release-runtime.js";
import {
  verifyAndStageRuntime,
  verifyRecoveryCapability,
} from "../src/server/release-artifact.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function updateJob(tag = "v9.9.9") {
  return {
    jobType: "update" as const,
    versionType: null,
    phase: "fetching" as const,
    startedAt: new Date().toISOString(),
    log: [],
    runUrl: null,
    tag,
    error: null,
    progress: null,
  };
}

function fixtureArtifact(
  root: string,
  tag: string,
  contents: string,
  checksum?: string
) {
  const platform = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const binaryName = `dispatch-${tag.slice(1)}-bun-${platform}-${arch}`;
  const binaryPath = path.join(root, "dist", "bun", binaryName);
  mkdirSync(path.dirname(binaryPath), { recursive: true });
  writeFileSync(binaryPath, contents);
  chmodSync(binaryPath, 0o755);
  const digest = createHash("sha256").update(contents).digest("hex");
  writeFileSync(
    path.join(root, "dist", "bun", "SHA256SUMS.txt"),
    `${checksum ?? digest}  ${binaryName}\n`
  );
  const tarball = path.join(root, "release.tar.gz");
  execFileSync("tar", ["czf", tarball, "dist"], { cwd: root });
  return tarball;
}

function artifactMember(tag: string) {
  const platform = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `dist/bun/dispatch-${tag.slice(1)}-bun-${platform}-${arch}`;
}

function tarRunCommand(command: string, args: string[]) {
  return Promise.resolve({
    stdout: execFileSync(command, args, { encoding: "utf8" }),
    stderr: "",
    exitCode: 0,
  });
}

describe("agent host survival gate", () => {
  it("requires the loaded Linux user service to use KillMode=process", async () => {
    vi.stubEnv("DISPATCH_SERVICE_NAME", "dispatch-server");
    const runCommand = vi.fn().mockResolvedValue({
      stdout: "KillMode=process\n",
      stderr: "",
      exitCode: 0,
    });
    await expect(
      assertHostSurvivalOnRestart("linux", runCommand)
    ).resolves.toBeUndefined();
    expect(runCommand).toHaveBeenCalledWith("systemctl", [
      "--user",
      "show",
      "dispatch-server.service",
      "-p",
      "KillMode",
    ]);

    runCommand.mockResolvedValueOnce({
      stdout: "KillMode=control-group\n",
      stderr: "",
      exitCode: 0,
    });
    await expect(
      assertHostSurvivalOnRestart("linux", runCommand)
    ).rejects.toThrow(/unsafe for running agents/);
    runCommand.mockRejectedValueOnce(new Error("systemctl unavailable"));
    await expect(
      assertHostSurvivalOnRestart("linux", runCommand)
    ).rejects.toThrow(/Cannot verify/);
  });

  it("checks the unit the installer named, not the 0.x one", async () => {
    vi.stubEnv("DISPATCH_SERVICE_NAME", "dispatch-server");
    const runCommand = vi.fn().mockResolvedValue({
      stdout: "KillMode=process\n",
      stderr: "",
      exitCode: 0,
    });
    await assertHostSurvivalOnRestart("linux", runCommand);
    expect(runCommand).toHaveBeenCalledWith("systemctl", [
      "--user",
      "show",
      "dispatch-server.service",
      "-p",
      "KillMode",
    ]);
    vi.unstubAllEnvs();
  });

  it("leaves macOS launchd restarts to their detached process groups", async () => {
    const runCommand = vi.fn();
    await assertHostSurvivalOnRestart("darwin", runCommand);
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("release runtime stream targeting", () => {
  it("sends targeted release events only to the matching stream client", () => {
    const runtime = createReleaseRuntime({
      serverDir: "/tmp/dispatch",
      runCommand: vi.fn(),
      readReleaseStore: vi.fn(),
      writeReleaseStore: vi.fn(),
      ensureCachedTarball: vi.fn(),
      pruneCacheExcept: vi.fn(),
      unlinkCachedTarball: vi.fn(),
      createReleaseLogStreamProcessor: vi.fn(),
    });

    const writeA = vi.fn();
    const writeB = vi.fn();
    runtime.releaseUpdateStreamClients.add({
      clientId: "client-a",
      stream: { write: writeA } as never,
    });
    runtime.releaseCreateStreamClients.add({
      clientId: "client-b",
      stream: { write: writeB } as never,
    });

    runtime.sendReleaseEventToClient("client-b", {
      type: "info-progress",
      progress: {
        step: "downloading-release-package",
        label: "Downloading release package",
        bytesReceived: 32,
        totalBytes: 64,
      },
    });

    expect(writeA).not.toHaveBeenCalled();
    expect(writeB).toHaveBeenCalledTimes(1);
    expect(writeB.mock.calls[0]?.[0]).toContain('"type":"info-progress"');
  });
});

describe("artifact activation", () => {
  it.each([undefined, "", "   "])(
    "refuses missing service configuration before download or activation (%s)",
    async (value) => {
      vi.stubEnv("DISPATCH_SERVICE_NAME", value);
      const root = mkdtempSync(
        path.join(tmpdir(), "dispatch-missing-service-")
      );
      tempDirs.push(root);
      const livePath = path.join(root, "dispatch");
      writeFileSync(livePath, "old runtime");
      const ensureCachedTarball = vi.fn();
      const writeCandidate = vi.fn();
      const runCommand = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              tag_name: "v9.9.9",
              published_at: "2026-01-01T00:00:00Z",
              html_url: "https://example.test/releases/9.9.9",
            })
          )
        )
      );
      const runtime = createReleaseRuntime({
        serverDir: root,
        runCommand,
        readReleaseStore: vi.fn(),
        writeReleaseStore: vi.fn(),
        ensureCachedTarball,
        pruneCacheExcept: vi.fn(),
        unlinkCachedTarball: vi.fn(),
        createReleaseLogStreamProcessor: vi.fn(),
        writeReleaseCandidate: writeCandidate,
      });
      const job = updateJob();
      runtime.setActiveUpdateJob(job);
      await runtime.runUpdateJob(job);
      expect(job.phase).toBe("failed");
      expect(job.error).toContain("DISPATCH_SERVICE_NAME is missing");
      expect(ensureCachedTarball).not.toHaveBeenCalled();
      expect(runCommand).not.toHaveBeenCalled();
      expect(writeCandidate).not.toHaveBeenCalled();
      expect(readFileSync(livePath, "utf8")).toBe("old runtime");
    }
  );

  it("refuses an unsafe service restart before staging the executable", async () => {
    const tag = "v9.9.9";
    const ensureCachedTarball = vi.fn();
    const restartService = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tag_name: tag,
            published_at: "2026-01-01T00:00:00Z",
            html_url: "https://example.test/releases/9.9.9",
          }),
          { status: 200 }
        )
      )
    );
    const runtime = createReleaseRuntime({
      serverDir: "/tmp/dispatch",
      runCommand: vi.fn(),
      readReleaseStore: vi.fn(),
      writeReleaseStore: vi.fn(),
      ensureCachedTarball,
      pruneCacheExcept: vi.fn(),
      unlinkCachedTarball: vi.fn(),
      createReleaseLogStreamProcessor: vi.fn(),
      restartService,
      checkHostSurvival: vi
        .fn()
        .mockRejectedValue(new Error("unsafe for running agents")),
    });
    const job = updateJob(tag);
    runtime.setActiveUpdateJob(job);
    await runtime.runUpdateJob(job);
    expect(job.phase).toBe("failed");
    expect(job.error).toContain("unsafe for running agents");
    expect(ensureCachedTarball).not.toHaveBeenCalled();
    expect(restartService).not.toHaveBeenCalled();
  });

  it("verifies and atomically activates a release artifact directly", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "dispatch-artifact-"));
    tempDirs.push(root);
    const tag = "v9.9.9";
    const tarball = fixtureArtifact(root, tag, "new runtime");
    const livePath = path.join(root, "dispatch");
    writeFileSync(livePath, "old runtime");
    writeFileSync(path.join(root, ".dispatch.next.crashed"), "stale");

    await verifyAndStageRuntime({
      tarballPath: tarball,
      tag,
      livePath,
      runCommand: tarRunCommand,
    });

    expect(readFileSync(livePath, "utf8")).toBe("new runtime");
    expect(readFileSync(`${livePath}.previous`, "utf8")).toBe("old runtime");
    expect(() =>
      readFileSync(path.join(root, ".dispatch.next.crashed"))
    ).toThrow();
  });

  it("atomically promotes a verified runtime and retains one rollback file", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "dispatch-activate-"));
    tempDirs.push(root);
    const tag = "v9.9.9";
    const tarball = fixtureArtifact(root, tag, "new runtime");
    const livePath = path.join(root, "dispatch");
    writeFileSync(livePath, "old runtime");
    const restartService = vi.fn();
    const writeCandidate = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tag_name: tag,
            published_at: "2026-01-01T00:00:00Z",
            html_url: "https://example.test/releases/9.9.9",
          }),
          { status: 200 }
        )
      )
    );
    const runtime = createReleaseRuntime({
      serverDir: root,
      runCommand: tarRunCommand,
      readReleaseStore: vi
        .fn()
        .mockResolvedValue({ tag: "v9.9.8", deployedAt: "now" }),
      writeReleaseStore: vi.fn(),
      ensureCachedTarball: vi.fn().mockResolvedValue({ path: tarball }),
      pruneCacheExcept: vi.fn(),
      unlinkCachedTarball: vi.fn(),
      createReleaseLogStreamProcessor: vi.fn(),
      restartService,
      checkHostSurvival: vi.fn(),
      writeReleaseCandidate: writeCandidate,
    });
    const progressEvents: string[] = [];
    runtime.releaseUpdateStreamClients.add({
      clientId: "sequence-test",
      stream: {
        write: (event: string) => {
          progressEvents.push(event);
        },
      } as never,
    });
    const job = updateJob(tag);
    runtime.setActiveUpdateJob(job);
    await runtime.runUpdateJob(job);

    const steps = progressEvents.flatMap((event) => {
      const payload = JSON.parse(event.replace(/^data: /, "").trim());
      return payload.type === "progress" && payload.progress?.stepNumber
        ? [
            [
              payload.progress.step,
              payload.progress.stepNumber,
              payload.progress.totalSteps,
            ],
          ]
        : [];
    });
    expect(steps).toEqual([
      ["validating-artifact", 1, 5],
      ["extracting-artifact", 2, 5],
      ["verifying-runtime", 3, 5],
      ["recording-release", 4, 5],
      ["restarting-service", 5, 5],
    ]);
    expect(job.phase).toBe("restarting");
    expect(job.error).toBeNull();
    expect(restartService).toHaveBeenCalledOnce();
    expect(writeCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        tag,
        previousTag: "v9.9.8",
      })
    );
    expect(readFileSync(livePath, "utf8")).toBe("new runtime");
    expect(readFileSync(`${livePath}.previous`, "utf8")).toBe("old runtime");
  });

  it("rejects a bad checksum without replacing the live runtime", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "dispatch-activate-"));
    tempDirs.push(root);
    const tag = "v9.9.9";
    const tarball = fixtureArtifact(root, tag, "new runtime", "0".repeat(64));
    const livePath = path.join(root, "dispatch");
    writeFileSync(livePath, "old runtime");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tag_name: tag,
            published_at: "2026-01-01T00:00:00Z",
            html_url: "https://example.test",
          }),
          { status: 200 }
        )
      )
    );
    const unlinkCachedTarball = vi.fn();
    const runtime = createReleaseRuntime({
      serverDir: root,
      runCommand: tarRunCommand,
      readReleaseStore: vi.fn(),
      writeReleaseStore: vi.fn(),
      ensureCachedTarball: vi.fn().mockResolvedValue({ path: tarball }),
      pruneCacheExcept: vi.fn(),
      unlinkCachedTarball,
      createReleaseLogStreamProcessor: vi.fn(),
      restartService: vi.fn(),
      checkHostSurvival: vi.fn(),
      writeReleaseCandidate: vi.fn(),
    });
    const job = updateJob(tag);
    runtime.setActiveUpdateJob(job);
    await runtime.runUpdateJob(job);

    expect(job.phase).toBe("failed");
    expect(job.error).toContain("Checksum mismatch");
    expect(readFileSync(livePath, "utf8")).toBe("old runtime");
    expect(unlinkCachedTarball).toHaveBeenCalledWith(tag);
  });

  it.each(["duplicate", "symlink"] as const)(
    "rejects a %s runtime member before activation",
    async (kind) => {
      const root = mkdtempSync(path.join(tmpdir(), "dispatch-activate-"));
      tempDirs.push(root);
      const tag = "v9.9.9";
      const tarball = fixtureArtifact(root, tag, "new runtime");
      const member = artifactMember(tag);
      if (kind === "duplicate") {
        execFileSync(
          "tar",
          ["czf", tarball, member, member, "dist/bun/SHA256SUMS.txt"],
          { cwd: root }
        );
      } else {
        const binary = path.join(root, member);
        unlinkSync(binary);
        symlinkSync("elsewhere", binary);
        execFileSync("tar", ["czf", tarball, "dist"], { cwd: root });
      }
      const livePath = path.join(root, "dispatch");
      writeFileSync(livePath, "old runtime");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              tag_name: tag,
              published_at: "2026-01-01T00:00:00Z",
              html_url: "https://example.test",
            }),
            { status: 200 }
          )
        )
      );
      const restartService = vi.fn();
      const runtime = createReleaseRuntime({
        serverDir: root,
        runCommand: tarRunCommand,
        readReleaseStore: vi.fn(),
        writeReleaseStore: vi.fn(),
        ensureCachedTarball: vi.fn().mockResolvedValue({ path: tarball }),
        pruneCacheExcept: vi.fn(),
        unlinkCachedTarball: vi.fn(),
        createReleaseLogStreamProcessor: vi.fn(),
        restartService,
        checkHostSurvival: vi.fn(),
        writeReleaseCandidate: vi.fn(),
      });
      const job = updateJob(tag);
      runtime.setActiveUpdateJob(job);
      await runtime.runUpdateJob(job);

      expect(job.phase).toBe("failed");
      expect(readFileSync(livePath, "utf8")).toBe("old runtime");
      expect(restartService).not.toHaveBeenCalled();
    }
  );
});

describe("protected target capability", () => {
  it.each(["v9.9.9", "v2.0.0-beta.12"])(
    "authenticates %s capability metadata with the separately published package digest",
    async (tag) => {
      const root = mkdtempSync(path.join(tmpdir(), "dispatch-capability-"));
      tempDirs.push(root);
      const tarball = fixtureArtifact(root, tag, "trial-aware executable");
      const digest = () =>
        createHash("sha256").update(readFileSync(tarball)).digest("hex");
      await expect(
        verifyRecoveryCapability({
          tarballPath: tarball,
          tag,
          expectedTarballSha256: digest(),
        })
      ).rejects.toThrow("cannot be trialled safely");
      const targetHash = createHash("sha256")
        .update("trial-aware executable")
        .digest("hex");
      writeFileSync(
        path.join(root, "dist/bun/RECOVERY_CAPABILITIES.json"),
        JSON.stringify({
          formatVersion: 1,
          artifacts: {
            [artifactMember(tag).split("/").pop()!]: {
              protocol: 1,
              sha256: targetHash,
            },
          },
        })
      );
      execFileSync("tar", ["czf", tarball, "dist"], { cwd: root });
      await expect(
        verifyRecoveryCapability({
          tarballPath: tarball,
          tag,
          expectedTarballSha256: "0".repeat(64),
        })
      ).rejects.toThrow("published asset digest");
      await expect(
        verifyRecoveryCapability({
          tarballPath: tarball,
          tag,
          expectedTarballSha256: digest(),
        })
      ).resolves.toEqual({ protocol: 1, sha256: targetHash });
      writeFileSync(
        path.join(root, "dist/bun/RECOVERY_CAPABILITIES.json"),
        JSON.stringify({
          formatVersion: 1,
          artifacts: {
            [artifactMember(tag).split("/").pop()!]: {
              protocol: 0,
              sha256: targetHash,
            },
          },
        })
      );
      execFileSync("tar", ["czf", tarball, "dist"], { cwd: root });
      await expect(
        verifyRecoveryCapability({
          tarballPath: tarball,
          tag,
          expectedTarballSha256: digest(),
        })
      ).rejects.toThrow("cannot be trialled safely");
    }
  );
});

it("makes a protected admission failure terminal and frees the update slot", async () => {
  const tag = "v9.9.9";
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          tag_name: tag,
          published_at: "2026-01-01T00:00:00Z",
          html_url: "https://example.test/release",
          assets: [
            {
              name: "dispatch-server.tar.gz",
              digest: `sha256:${"a".repeat(64)}`,
            },
          ],
        }),
        { status: 200 }
      )
    )
  );
  const runtime = createReleaseRuntime({
    serverDir: "/tmp/dispatch",
    runCommand: vi.fn(),
    readReleaseStore: vi.fn(),
    writeReleaseStore: vi.fn(),
    ensureCachedTarball: vi.fn().mockResolvedValue({ path: "/tmp/artifact" }),
    pruneCacheExcept: vi.fn(),
    unlinkCachedTarball: vi.fn(),
    createReleaseLogStreamProcessor: vi.fn(),
    applyProtectedUpdate: async () => {
      throw new Error(
        "Update deferred: active work must finish before retrying"
      );
    },
  });
  const job = updateJob(tag);
  runtime.setActiveUpdateJob(job);
  await runtime.runUpdateJob(job);
  expect(job.phase).toBe("failed");
  expect(job.error).toContain("deferred");
  expect(runtime.hasActiveUpdateJob()).toBe(false);
});
