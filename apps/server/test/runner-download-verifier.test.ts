import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRunnerDownloadVerifier,
  describeUnverifiable,
  MIN_GH_ATTESTATION_VERSION,
  probeGhAttestation,
  RECHECK_UNVERIFIABLE_MS,
  RECHECK_VERIFIABLE_MS,
  type RunnerDownloadCheck,
} from "../src/server/runner-download-verifier.js";

let temp: string;
let bin: string;

/** A stand-in `gh` that reports `version` and prints `help` for verify. */
async function fakeGh(version: string, help: string | null) {
  const body = [
    "#!/bin/sh",
    `[ "$1" = --version ] && { echo "gh version ${version} (2024-01-01)"; exit 0; }`,
    help === null
      ? `[ "$1" = attestation ] && { echo 'unknown command "attestation" for "gh"' >&2; exit 1; }`
      : `[ "$*" = "attestation verify --help" ] && { printf '%s\\n' '${help}'; exit 0; }`,
    "exit 3",
  ].join("\n");
  await writeFile(path.join(bin, "gh"), body);
  await chmod(path.join(bin, "gh"), 0o755);
}

beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "runner-download-verifier-"));
  bin = path.join(temp, "bin");
  await mkdir(bin);
  // Only the curated directory: the host's own gh never answers.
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

  it("reports a gh without attestation support as too old", async () => {
    await fakeGh("2.45.0", null);
    await expect(probeGhAttestation(undefined, at)).resolves.toEqual({
      verifiable: false,
      reason: "gh_too_old",
      ghVersion: "2.45.0",
      minimum: MIN_GH_ATTESTATION_VERSION,
      checkedAt,
    });
  });

  it("reports a gh whose verify lacks --hostname as too old", async () => {
    await fakeGh("2.52.0", "--bundle --repo --signer-workflow --owner");
    await expect(probeGhAttestation(undefined, at)).resolves.toMatchObject({
      verifiable: false,
      reason: "gh_too_old",
      ghVersion: "2.52.0",
    });
  });

  it("accepts a gh whose verify takes every flag the controller passes", async () => {
    await fakeGh(
      "2.57.0",
      "--bundle --hostname --repo --signer-workflow --custom-trusted-root"
    );
    await expect(probeGhAttestation(undefined, at)).resolves.toEqual({
      verifiable: true,
      ghVersion: "2.57.0",
      checkedAt,
    });
  });

  it("concludes nothing from a probe that fails some other way", async () => {
    await writeFile(path.join(bin, "gh"), "#!/bin/sh\nexit 3\n");
    await chmod(path.join(bin, "gh"), 0o755);
    await expect(probeGhAttestation(undefined, at)).resolves.toBeNull();
  });
});

describe("describeUnverifiable", () => {
  it("names the problem and the version to install", () => {
    const base = {
      verifiable: false as const,
      minimum: "2.57.0",
      checkedAt,
    };
    expect(
      describeUnverifiable({
        ...base,
        reason: "gh_too_old",
        ghVersion: "2.45.0",
      })
    ).toBe(
      "GitHub CLI 2.45.0 on the Dispatch machine is too old to verify runner downloads. Update it to 2.57.0 or newer."
    );
    expect(
      describeUnverifiable({ ...base, reason: "gh_too_old", ghVersion: null })
    ).toMatch(/^GitHub CLI on the Dispatch machine is too old/);
    expect(
      describeUnverifiable({ ...base, reason: "gh_missing", ghVersion: null })
    ).toBe(
      "The Dispatch machine has no GitHub CLI to verify runner downloads. Install GitHub CLI 2.57.0 or newer."
    );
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

  it("probes once on demand and shares a probe in flight", async () => {
    const probe = vi.fn(async () => tooOld);
    const verifier = createRunnerDownloadVerifier({ probe });
    const [first, second] = await Promise.all([
      verifier.ensure(),
      verifier.ensure(),
    ]);
    expect(first).toEqual(tooOld);
    expect(second).toEqual(tooOld);
    await verifier.ensure();
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
