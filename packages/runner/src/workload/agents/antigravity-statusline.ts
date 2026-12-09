import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { childProcessEnv } from "../shared/process/child-environment.js";
import {
  killOwnedProcesses,
  ownedEnvironment,
} from "../shared/process/owned-processes.js";
import { ANTIGRAVITY_PROCESS_ENV } from "../../host/engine-spec.js";
import { loginShellCommand } from "../../host/host-command.js";

export type AntigravityQuotaBucket = {
  remainingFraction: number;
  resetsAt: string | null;
  label?: string;
};

export type AntigravityStatusLine = {
  email: string | null;
  planTier: string | null;
  agentState: string | null;
  quota: Record<string, AntigravityQuotaBucket>;
};

export type AntigravityStatusLineOptions = {
  bin: string;
  createStageDir?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  timeoutMs?: number;
  settleMs?: number;
  authSettleMs?: number;
  /**
   * Wrap the CLI invocation (the runner's setpriv drop). It receives the
   * terminal-wrapped invocation and stays outermost.
   */
  command?: (bin: string, args: string[]) => { bin: string; args: string[] };
  /** Test seam: give the invocation a terminal (default withTerminal). */
  terminal?: (command: { bin: string; args: string[] }) => {
    bin: string;
    args: string[];
  };
};

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SETTLE_MS = 1_000;
const DEFAULT_AUTH_SETTLE_MS = 4_000;
const POLL_INTERVAL_MS = 50;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Parse a JSON payload emitted by `agy`'s statusLine hook.
 * Returns null if the input is not a JSON object.
 */
export function parseAntigravityStatusLine(
  raw: string,
  now: Date = new Date()
): AntigravityStatusLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = object(parsed);
  if (!root) return null;

  const quota: Record<string, AntigravityQuotaBucket> = {};
  const rawQuota = object(root.quota);
  if (rawQuota) {
    for (const [key, value] of Object.entries(rawQuota)) {
      const bucket = object(value);
      if (!bucket) continue;
      const fraction = finiteNumber(bucket.remaining_fraction);
      if (fraction === null) continue;
      const remainingFraction = Math.max(0, Math.min(1, fraction));
      const resetTime = text(bucket.reset_time);
      const resetInSeconds = finiteNumber(bucket.reset_in_seconds);
      const parsedResetMs = resetTime ? Date.parse(resetTime) : NaN;
      // The CLI emits Unix epoch (1970-01-01T00:00:00Z) and 0s when a bucket has no active reset window.
      const resetsAt =
        Number.isFinite(parsedResetMs) && parsedResetMs > 0
          ? resetTime
          : resetInSeconds !== null && resetInSeconds > 0
            ? new Date(now.valueOf() + resetInSeconds * 1_000).toISOString()
            : null;
      const label =
        text(bucket.label) ?? text(bucket.display_name) ?? undefined;
      quota[key] = {
        remainingFraction,
        resetsAt,
        ...(label ? { label } : {}),
      };
    }
  }

  return {
    email: text(root.email),
    planTier: text(root.plan_tier),
    agentState: text(root.agent_state),
    quota,
  };
}

function defaultCommand(
  bin: string,
  args: string[]
): { bin: string; args: string[] } {
  const inner = [
    "/usr/bin/env",
    `AGY_CLI_DISABLE_AUTO_UPDATE=${ANTIGRAVITY_PROCESS_ENV.AGY_CLI_DISABLE_AUTO_UPDATE}`,
    "/bin/sh",
    "-c",
    'PATH="$PATH:$1"; shift; exec "$0" "$@"',
    bin,
    path.dirname(bin),
    ...args,
  ];
  return loginShellCommand(inner);
}

const SCRIPT = "/usr/bin/script";

function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * `agy` draws its status line only on a terminal: without one it writes a
 * first "authenticating" frame and exits, which read as signed out. Run it
 * under `script` (BSD on macOS, util-linux elsewhere) so it reaches its
 * account and quota; unchanged where there is no `script`.
 */
export function withTerminal(
  command: { bin: string; args: string[] },
  platform: NodeJS.Platform = process.platform,
  hasScript: () => boolean = () => existsSync(SCRIPT)
): { bin: string; args: string[] } {
  if (platform === "win32" || !hasScript()) return command;
  if (platform === "darwin")
    return {
      bin: SCRIPT,
      args: ["-q", "/dev/null", command.bin, ...command.args],
    };
  // util-linux runs -c through $SHELL: pin a POSIX one for the quoting.
  return {
    bin: "/usr/bin/env",
    args: [
      "SHELL=/bin/sh",
      SCRIPT,
      "-q",
      "-e",
      "-c",
      [command.bin, ...command.args].map(shellQuote).join(" "),
      "/dev/null",
    ],
  };
}

function isComplete(status: AntigravityStatusLine): boolean {
  return Boolean(
    status.email && status.planTier && Object.keys(status.quota).length > 0
  );
}

/**
 * Probe `agy` at startup using session-only `--settings` so the user's
 * statusLine configuration is never modified and no model turn is sent.
 */
export async function probeAntigravityStatusLine(
  options: AntigravityStatusLineOptions
): Promise<AntigravityStatusLine | null> {
  const dir = await (options.createStageDir?.() ??
    mkdtemp(path.join(os.tmpdir(), "runner-agy-status-")));
  const partFile = path.join(dir, "statusline.part");
  const outFile = path.join(dir, "statusline.json");
  const settingsJson = JSON.stringify({
    statusLine: {
      type: "command",
      command:
        'cat > "$RUNNER_AGY_STATUS_PART" && mv -f "$RUNNER_AGY_STATUS_PART" "$RUNNER_AGY_STATUS_OUT"',
      enabled: true,
    },
  });

  const terminal = options.terminal ?? withTerminal;
  const probeArgs = ["--settings", settingsJson];
  // A caller's wrapper (the runner's setpriv drop) stays outermost, so the
  // terminal and its shell run as the account agy runs as.
  const command = options.command
    ? (() => {
        const inner = terminal({ bin: options.bin, args: probeArgs });
        return options.command(inner.bin, inner.args);
      })()
    : terminal(defaultCommand(options.bin, probeArgs));
  const owned = ownedEnvironment(childProcessEnv(options.env));
  const env: NodeJS.ProcessEnv = {
    ...owned.env,
    ...ANTIGRAVITY_PROCESS_ENV,
    RUNNER_AGY_STATUS_PART: partFile,
    RUNNER_AGY_STATUS_OUT: outFile,
  };

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const authSettleMs = options.authSettleMs ?? DEFAULT_AUTH_SETTLE_MS;

  let child: ChildProcess | null = null;
  let childExited = false;
  let resolveExit: (() => void) | null = null;
  const exitPromise = new Promise<void>((r) => {
    resolveExit = r;
  });
  let latest: AntigravityStatusLine | null = null;
  let settleTimer: NodeJS.Timeout | null = null;
  let authTimer: NodeJS.Timeout | null = null;
  let timeoutTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;
  let settled = false;

  try {
    return await new Promise<AntigravityStatusLine | null>((resolve) => {
      const done = (result: AntigravityStatusLine | null) => {
        if (settled) return;
        settled = true;
        if (settleTimer) clearTimeout(settleTimer);
        if (authTimer) clearTimeout(authTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (pollTimer) clearInterval(pollTimer);
        resolve(result);
      };

      const readOnce = async () => {
        if (settled) return;
        let raw: string;
        try {
          raw = await readFile(outFile, "utf8");
        } catch {
          return;
        }
        if (settled) return;
        const parsed = parseAntigravityStatusLine(raw, options.now);
        if (!parsed) return;
        latest = parsed;
        if (isComplete(parsed)) {
          done(parsed);
          return;
        }
        if (
          parsed.email ||
          Object.keys(parsed.quota).length > 0 ||
          (parsed.agentState && parsed.agentState !== "authenticating")
        ) {
          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = null;
          }
          if (!settleTimer) {
            settleTimer = setTimeout(() => done(latest), settleMs);
            settleTimer.unref?.();
          }
        } else if (parsed.agentState === "authenticating" && !authTimer) {
          authTimer = setTimeout(() => done(latest), authSettleMs);
          authTimer.unref?.();
        }
      };

      const checkFile = async (force = false) => {
        if (settled) return;
        if (inFlight) {
          if (!force) return;
          await inFlight;
          if (settled) return;
        }
        const run = readOnce();
        inFlight = run;
        try {
          await run;
        } finally {
          if (inFlight === run) inFlight = null;
        }
      };

      child = spawn(command.bin, command.args, {
        cwd: dir,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.resume();
      child.stderr?.resume();

      child.on("error", () => {
        childExited = true;
        resolveExit?.();
        done(latest);
      });
      child.on("exit", () => {
        childExited = true;
        resolveExit?.();
        void checkFile(true).finally(() => done(latest));
      });

      pollTimer = setInterval(() => {
        void checkFile();
      }, POLL_INTERVAL_MS);
      pollTimer.unref?.();

      timeoutTimer = setTimeout(() => done(latest), timeoutMs);
      timeoutTimer.unref?.();
    });
  } finally {
    const proc = child as ChildProcess | null;
    if (!childExited && proc?.pid) {
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
      await Promise.race([
        exitPromise,
        new Promise<void>((r) => {
          const t = setTimeout(r, 300);
          t.unref?.();
        }),
      ]);
    }
    try {
      killOwnedProcesses(owned.marker);
    } catch {
      // Best-effort cleanup if ps is unavailable.
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
