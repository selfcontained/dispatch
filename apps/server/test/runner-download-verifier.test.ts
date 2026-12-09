import Fastify from "fastify";
import { registerRunnerArtifacts } from "../src/routes/runner-artifacts.js";
import { createRunnerArtifactSourceProvider } from "../src/server/runner-artifacts.js";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runnerInstallScript } from "../src/routes/runner-installer.js";
import { publicRunnerDownloads } from "../src/routes/system.js";
import {
  embeddedGhVersionCheck,
  GH_VERSION_CHECK_SH,
} from "../src/server/gh-version-check.js";
import {
  createRunnerDownloadVerifier,
  describeRunnerDownloadProblem,
  MIN_GH_ATTESTATION_VERSION,
  probeGhAttestation,
  RECHECK_UNVERIFIABLE_MS,
  RECHECK_VERIFIABLE_MS,
  type RunnerDownloadCheck,
} from "../src/server/runner-download-verifier.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
let temp: string;
let bin: string;

/** A stand-in `gh` that reports `version` (or nothing) for `--version`. */
async function fakeGh(version: string | null, exitCode = 0) {
  await writeFile(
    path.join(bin, "gh"),
    `#!/bin/sh\n[ "$1" = --version ] && ${version ? `echo "gh version ${version} (2024-01-01)"` : "true"}\nexit ${exitCode}\n`
  );
  await chmod(path.join(bin, "gh"), 0o755);
}

beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "runner-download-verifier-"));
  bin = path.join(temp, "bin");
  await mkdir(bin);
  // Only the curated directory, plus the tools the shared check uses: the
  // host's own gh never answers.
  for (const tool of ["sed", "sort"])
    await symlink(
      execFileSync("/bin/sh", ["-c", `command -v ${tool}`])
        .toString()
        .trim(),
      path.join(bin, tool)
    );
  vi.stubEnv("PATH", bin);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(temp, { recursive: true, force: true });
});

const at = () => 0;
const checkedAt = new Date(0).toISOString();

describe("probeGhAttestation", () => {
  it("reports a missing gh", async () => {
    await expect(probeGhAttestation(undefined, at)).resolves.toEqual({
      verifiable: false,
      reason: "gh_missing",
      ghVersion: null,
      minimum: MIN_GH_ATTESTATION_VERSION,
      checkedAt,
    });
  });

  it.each(["2.45.0", "2.52.0", "2.56.9"])(
    "reports gh %s as too old, with the version found",
    async (version) => {
      await fakeGh(version);
      await expect(probeGhAttestation(undefined, at)).resolves.toEqual({
        verifiable: false,
        reason: "gh_too_old",
        ghVersion: version,
        minimum: MIN_GH_ATTESTATION_VERSION,
        checkedAt,
      });
    }
  );

  it.each(["2.57.0", "2.60.1", "3.0.0", "10.0.0"])(
    "accepts gh %s",
    async (version) => {
      await fakeGh(version);
      await expect(probeGhAttestation(undefined, at)).resolves.toEqual({
        verifiable: true,
        ghVersion: version,
        checkedAt,
      });
    }
  );

  it("finds the version line after other output", async () => {
    await writeFile(
      path.join(bin, "gh"),
      '#!/bin/sh\necho "Welcome to the build host"\necho "gh version 2.60.0 (2024-10-24)"\necho "https://github.com/cli/cli/releases/tag/v2.60.0"\n'
    );
    await chmod(path.join(bin, "gh"), 0o755);
    await expect(probeGhAttestation(undefined, at)).resolves.toMatchObject({
      verifiable: true,
      ghVersion: "2.60.0",
    });
  });

  it("treats a gh that reports no version as too old", async () => {
    await fakeGh(null, 1);
    await expect(probeGhAttestation(undefined, at)).resolves.toMatchObject({
      verifiable: false,
      reason: "gh_too_old",
      ghVersion: null,
    });
  });

  it("concludes nothing when the check itself cannot run", async () => {
    const run = vi.fn().mockRejectedValue(new Error("timed out"));
    await expect(probeGhAttestation(run, at)).resolves.toBeNull();
  });
});

describe("one gh version rule", () => {
  it.each(["bin/install-dispatch-runner.sh", "bin/install-dispatch.sh"])(
    "%s carries the controller's check byte for byte",
    async (script) => {
      const text = await readFile(path.join(REPO_ROOT, script), "utf8");
      expect(embeddedGhVersionCheck(text)).toBe(GH_VERSION_CHECK_SH);
    }
  );

  it("is in the generated install script", () => {
    const script = runnerInstallScript({
      origin: "https://192.0.2.1:7443",
      revision: "abcdef1",
      version: "2.0.0",
      command: "curl -fsSk https://192.0.2.1:7443/install | sudo bash",
    });
    expect(embeddedGhVersionCheck(script)).toBe(GH_VERSION_CHECK_SH);
  });
});

describe("describeRunnerDownloadProblem", () => {
  it("names the problem and the version to install", () => {
    const base = {
      verifiable: false as const,
      minimum: "2.57.0",
      checkedAt,
    };
    expect(
      describeRunnerDownloadProblem({
        ...base,
        reason: "gh_too_old",
        ghVersion: "2.45.0",
      })
    ).toBe(
      "GitHub CLI 2.45.0 on the Dispatch machine is too old to verify runner downloads. Update it to 2.57.0 or newer."
    );
    expect(
      describeRunnerDownloadProblem({
        ...base,
        reason: "gh_too_old",
        ghVersion: null,
      })
    ).toMatch(/^GitHub CLI on the Dispatch machine is too old/);
    expect(
      describeRunnerDownloadProblem({
        ...base,
        reason: "gh_missing",
        ghVersion: null,
      })
    ).toBe(
      "The Dispatch machine has no GitHub CLI to verify runner downloads. Install GitHub CLI 2.57.0 or newer."
    );
    // A failed verification never blames this machine's gh.
    const failed = describeRunnerDownloadProblem({
      reason: "verification_failed",
    });
    expect(failed).toContain("could not fetch and verify");
    expect(failed).not.toMatch(/GitHub CLI|gh /);
  });
});

describe("createRunnerDownloadVerifier", () => {
  const tooOld: RunnerDownloadCheck = {
    verifiable: false,
    reason: "gh_too_old",
    ghVersion: "2.45.0",
    minimum: "2.57.0",
    checkedAt,
  };
  const ready: RunnerDownloadCheck = {
    verifiable: true,
    ghVersion: "2.60.0",
    checkedAt,
  };

  it("checks at start, then often while unverifiable and rarely once fixed", async () => {
    vi.useFakeTimers();
    const answers = [tooOld, tooOld, ready, ready];
    const probe = vi.fn(async () => answers.shift() ?? ready);
    const warn = vi.fn();
    const verifier = createRunnerDownloadVerifier({ probe, log: { warn } });
    expect(verifier.current()).toBeUndefined();
    verifier.start();
    verifier.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(verifier.current()).toEqual(tooOld);
    expect(warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RECHECK_UNVERIFIABLE_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    // Still broken: logged once, not on every check.
    expect(warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RECHECK_UNVERIFIABLE_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(verifier.current()).toEqual(ready);

    await vi.advanceTimersByTimeAsync(RECHECK_UNVERIFIABLE_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(
      RECHECK_VERIFIABLE_MS - RECHECK_UNVERIFIABLE_MS
    );
    expect(probe).toHaveBeenCalledTimes(4);

    verifier.stop();
    await vi.advanceTimersByTimeAsync(RECHECK_VERIFIABLE_MS * 2);
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it("keeps the last conclusive answer when a probe is inconclusive", async () => {
    const answers: (RunnerDownloadCheck | null)[] = [ready, null];
    const verifier = createRunnerDownloadVerifier({
      probe: async () => answers.shift() ?? null,
    });
    await verifier.check();
    await verifier.check();
    expect(verifier.current()).toEqual(ready);
  });

  it("rechecks a failing answer for each attempt, and shares a probe in flight", async () => {
    const answers = [tooOld, tooOld, ready];
    const probe = vi.fn(async () => answers.shift() ?? ready);
    const verifier = createRunnerDownloadVerifier({ probe });
    const [first, second] = await Promise.all([
      verifier.forAttempt(),
      verifier.forAttempt(),
    ]);
    expect(first).toEqual(tooOld);
    expect(second).toEqual(tooOld);
    expect(probe).toHaveBeenCalledTimes(1);
    // Still failing: the next attempt looks again.
    expect(await verifier.forAttempt()).toEqual(tooOld);
    // Fixed: noticed at the next attempt, then held without probing.
    expect(await verifier.forAttempt()).toEqual(ready);
    expect(await verifier.forAttempt()).toEqual(ready);
    expect(probe).toHaveBeenCalledTimes(3);
  });
});

describe("public health", () => {
  it("says only whether and why, never versions or times", () => {
    expect(
      publicRunnerDownloads({
        verifiable: false,
        reason: "gh_too_old",
        ghVersion: "2.45.0",
        minimum: "2.57.0",
        checkedAt,
      })
    ).toStrictEqual({ verifiable: false, reason: "gh_too_old" });
    expect(
      publicRunnerDownloads({
        verifiable: true,
        ghVersion: "2.60.0",
        checkedAt,
      })
    ).toStrictEqual({ verifiable: true });
  });
});
it("notifies UI subscribers when verification readiness changes", async () => {
  let result: RunnerDownloadCheck = {
    verifiable: true,
    ghVersion: "2.60.0",
    checkedAt: new Date().toISOString(),
  };
  const changed = vi.fn();
  const verifier = createRunnerDownloadVerifier({
    probe: async () => result,
    changed,
  });
  await verifier.check();
  result = { ...result, checkedAt: new Date(Date.now() + 1000).toISOString() };
  await verifier.check();
  expect(changed).toHaveBeenCalledTimes(1);
  result = {
    verifiable: false,
    reason: "gh_missing",
    ghVersion: null,
    minimum: "2.57.0",
    checkedAt: new Date().toISOString(),
  };
  await verifier.check();
  expect(changed).toHaveBeenCalledTimes(2);
  verifier.stop();
});

it("shares the configured verifier when API routes initialize before the runner listener", async () => {
  const changed = vi.fn();
  const warn = vi.fn();
  const verifier = createRunnerDownloadVerifier({
    probe: async () => ({
      verifiable: false,
      reason: "gh_missing",
      ghVersion: null,
      minimum: "2.57.0",
      checkedAt,
    }),
    changed,
    log: { warn },
  });
  vi.stubEnv("DISPATCH_RUNNER_ARTIFACT_DEV_DIR", "");
  const build = { revision: "fixture", version: "2.0.0", compiled: true };
  const getSource = createRunnerArtifactSourceProvider(
    build,
    undefined,
    verifier
  );
  const app = Fastify();
  try {
    const routesSource = registerRunnerArtifacts(
      app,
      build,
      undefined,
      getSource()
    );
    routesSource.startDownloadChecks();
    await verifier.check();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(routesSource).toBe(getSource());
    expect(getSource().downloadCheck()).toMatchObject({ reason: "gh_missing" });
  } finally {
    verifier.stop();
    await app.close();
  }
});
