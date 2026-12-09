import { runCommand as defaultRunCommand } from "../shared/lib/run-command.js";
import {
  GH_VERSION_CHECK_SH,
  MIN_GH_ATTESTATION_VERSION,
} from "./gh-version-check.js";
import type { RunCommand } from "./release-helpers.js";

export { MIN_GH_ATTESTATION_VERSION };

/** This machine's gh, as release verification needs it. */
export type RunnerDownloadCheck =
  | { verifiable: true; ghVersion: string | null; checkedAt: string }
  | {
      verifiable: false;
      reason: "gh_missing" | "gh_too_old";
      ghVersion: string | null;
      minimum: string;
      checkedAt: string;
    };
export type UnverifiableRunnerDownloads = Extract<
  RunnerDownloadCheck,
  { verifiable: false }
>;

/**
 * Why a release download is not served. A capable gh whose verification
 * still failed is its own case: a network failure and a real signature or
 * digest mismatch look alike from here, and neither is the machine's gh.
 */
export type RunnerDownloadProblem =
  | Pick<UnverifiableRunnerDownloads, "reason" | "ghVersion" | "minimum">
  | { reason: "verification_failed" };

export function describeRunnerDownloadProblem(problem: RunnerDownloadProblem) {
  switch (problem.reason) {
    case "gh_missing":
      return `The Dispatch machine has no GitHub CLI to verify runner downloads. Install GitHub CLI ${problem.minimum} or newer.`;
    case "gh_too_old":
      return `GitHub CLI${problem.ghVersion ? ` ${problem.ghVersion}` : ""} on the Dispatch machine is too old to verify runner downloads. Update it to ${problem.minimum} or newer.`;
    case "verification_failed":
      return "Dispatch could not fetch and verify this runner download, so it will not serve it. Try again in a minute; if it keeps failing, check the controller logs.";
  }
}

/** The one typed failure for a runner download Dispatch will not serve. */
export class RunnerDownloadsUnverifiable extends Error {
  readonly code = "runner_downloads_unverifiable";
  readonly problem: RunnerDownloadProblem;
  constructor(problem: RunnerDownloadProblem, options?: { cause?: unknown }) {
    super(describeRunnerDownloadProblem(problem), options);
    this.problem =
      problem.reason === "verification_failed"
        ? { reason: problem.reason }
        : {
            reason: problem.reason,
            ghVersion: problem.ghVersion,
            minimum: problem.minimum,
          };
  }
}

/**
 * One cheap look at this machine's gh through the shared version rule. Null
 * when the look itself failed (a timeout, say), which proves nothing.
 */
export async function probeGhAttestation(
  run: RunCommand = defaultRunCommand,
  now: () => number = Date.now
): Promise<RunnerDownloadCheck | null> {
  const checkedAt = new Date(now()).toISOString();
  const minimum = MIN_GH_ATTESTATION_VERSION;
  let result: { exitCode: number; stdout: string };
  try {
    result = await run(
      "/bin/sh",
      [
        "-c",
        `${GH_VERSION_CHECK_SH}\ncommand -v gh > /dev/null || exit 127\ndispatch_gh_version_ok gh`,
      ],
      { timeoutMs: 15_000, allowedExitCodes: [0, 1, 127] }
    );
  } catch {
    return null;
  }
  const ghVersion = result.stdout.trim() || null;
  if (result.exitCode === 127)
    return {
      verifiable: false,
      reason: "gh_missing",
      ghVersion: null,
      minimum,
      checkedAt,
    };
  if (result.exitCode === 0) return { verifiable: true, ghVersion, checkedAt };
  return {
    verifiable: false,
    reason: "gh_too_old",
    ghVersion,
    minimum,
    checkedAt,
  };
}

/** While downloads cannot be verified, look again soon; otherwise rarely. */
export const RECHECK_UNVERIFIABLE_MS = 60_000;
export const RECHECK_VERIFIABLE_MS = 10 * 60_000;

/**
 * The controller's standing answer to "can my gh verify runner downloads?":
 * checked at startup and refreshed on a timer, so screens read it instead of
 * probing when they open. A download attempt rechecks a failing answer, so a
 * fixed gh is noticed at once.
 */
export function createRunnerDownloadVerifier(
  options: {
    changed?: () => void;
    probe?: () => Promise<RunnerDownloadCheck | null>;
    log?: { warn(obj: unknown, msg: string): void };
  } = {}
) {
  const probe = options.probe ?? (() => probeGhAttestation());
  let current: RunnerDownloadCheck | undefined;
  let pending: Promise<RunnerDownloadCheck | undefined> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let stopped = false;

  function check() {
    pending ??= probe()
      .then((result) => {
        if (result) {
          if (
            !result.verifiable &&
            (current === undefined || current.verifiable)
          )
            options.log?.warn(
              { check: result },
              "Runner downloads cannot be verified on this machine"
            );
          const changed =
            current?.verifiable !== result.verifiable ||
            current?.ghVersion !== result.ghVersion ||
            (current && !current.verifiable ? current.reason : undefined) !==
              (!result.verifiable ? result.reason : undefined);
          current = result;
          if (changed) options.changed?.();
        }
        return current;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(
      () => void check().finally(schedule),
      current?.verifiable === false
        ? RECHECK_UNVERIFIABLE_MS
        : RECHECK_VERIFIABLE_MS
    );
    timer.unref?.();
  }

  return {
    /** The last conclusive check, if any. */
    current: () => current,
    /**
     * For a download attempt: the stored answer when it was good, otherwise
     * a fresh one, so neither an unchecked nor a fixed gh is held back.
     */
    async forAttempt() {
      return current?.verifiable ? current : await check();
    },
    /** Probe now, e.g. after a verification failed. */
    check,
    start() {
      if (started || stopped) return;
      started = true;
      void check().finally(schedule);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

export type RunnerDownloadVerifier = ReturnType<
  typeof createRunnerDownloadVerifier
>;
