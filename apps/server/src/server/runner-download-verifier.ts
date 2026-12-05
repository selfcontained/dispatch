import { runCommand as defaultRunCommand } from "../shared/lib/run-command.js";
import type { RunCommand } from "./release-helpers.js";

/**
 * The oldest GitHub CLI whose `gh attestation verify` takes every flag the
 * controller and the runner installer pass: `--signer-workflow` arrived in
 * 2.51.0 and `--hostname` in 2.57.0. Verifying a public repository's bundle
 * needs no sign-in.
 */
export const MIN_GH_ATTESTATION_VERSION = "2.57.0";
const REQUIRED_FLAGS = ["--bundle", "--signer-workflow", "--hostname"];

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

export function describeUnverifiable(check: UnverifiableRunnerDownloads) {
  return check.reason === "gh_missing"
    ? `The Dispatch machine has no GitHub CLI to verify runner downloads. Install GitHub CLI ${check.minimum} or newer.`
    : `GitHub CLI${check.ghVersion ? ` ${check.ghVersion}` : ""} on the Dispatch machine is too old to verify runner downloads. Update it to ${check.minimum} or newer.`;
}

/** Why the controller cannot serve verified runner downloads right now. */
export class RunnerDownloadsUnverifiable extends Error {
  readonly code = "runner_downloads_unverifiable";
  constructor(readonly check: UnverifiableRunnerDownloads) {
    super(describeUnverifiable(check));
  }
}

function missingExecutable(error: unknown) {
  const { code, message } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
  };
  return (
    code === "ENOENT" ||
    (typeof message === "string" && /not found in \$PATH|ENOENT/.test(message))
  );
}

/**
 * One cheap look at this machine's `gh`: its version, and whether its
 * `attestation verify` takes the flags release verification uses. Null when
 * the look itself failed (a timeout, say), which proves nothing either way.
 */
export async function probeGhAttestation(
  run: RunCommand = defaultRunCommand,
  now: () => number = Date.now
): Promise<RunnerDownloadCheck | null> {
  const checkedAt = new Date(now()).toISOString();
  const minimum = MIN_GH_ATTESTATION_VERSION;
  let help: string;
  try {
    // An old gh answers an unknown subcommand with exit 1.
    const result = await run("gh", ["attestation", "verify", "--help"], {
      timeoutMs: 15_000,
      allowedExitCodes: [0, 1],
    });
    help = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    if (missingExecutable(error))
      return {
        verifiable: false,
        reason: "gh_missing",
        ghVersion: null,
        minimum,
        checkedAt,
      };
    return null;
  }
  const ghVersion = await run("gh", ["--version"], { timeoutMs: 15_000 })
    .then(
      ({ stdout }) => stdout.match(/gh version (\d+\.\d+\.\d+\S*)/)?.[1] ?? null
    )
    .catch(() => null);
  const flags = new Set(help.match(/--[a-z-]+/g) ?? []);
  if (REQUIRED_FLAGS.every((flag) => flags.has(flag)))
    return { verifiable: true, ghVersion, checkedAt };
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
 * The controller's standing answer to "can I verify runner downloads?":
 * checked at startup and refreshed on a timer, so screens read it instead of
 * probing when they open.
 */
export function createRunnerDownloadVerifier(
  options: {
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
          current = result;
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
    /** The last check, probing first if none has concluded yet. */
    async ensure() {
      return current ?? (await check());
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
