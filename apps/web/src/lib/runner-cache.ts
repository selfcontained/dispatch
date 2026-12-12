import type { QueryClient } from "@tanstack/react-query";
import type { RunnerSnapshotKind } from "@dispatch/shared";

const runnerQueryPrefixes = [
  "runners",
  "launch-targets",
  "runner-engines",
  "engine-status",
  "engine-auth",
  "engine-login",
  "plugin",
  "runner-github-account",
  "runner-connect-instructions",
  "runner-pairing-requests",
  "runner-installer",
  "codex-auto-reset",
];

/**
 * The queries that read each runner report. The runner list carries every
 * report but pull requests (`lastKnown`), so it rereads on all of them.
 */
const snapshotQueryPrefixes: Record<RunnerSnapshotKind, readonly string[]> = {
  // A held or failed download announces neither its start nor its expiry;
  // the open installer dialog learns of both with each health sample.
  health: ["runners", "launch-targets", "runner-installer"],
  engines: [
    "runners",
    "launch-targets",
    "runner-engines",
    "engine-auth",
    "engine-status",
  ],
  "engine-status": ["runners", "launch-targets", "engine-status"],
  "engine-logins": ["runners", "engine-login"],
  plugins: ["runners", "plugin"],
  github: ["runners", "runner-github-account"],
  "github-login": ["runners", "runner-github-account"],
  "model-catalogs": ["runners", "launch-targets"],
  // Kept per agent and announced by its own event.
  "pull-requests": [],
};

/**
 * Reread runner queries. With the report that changed, only the queries that
 * show it; without one, all of them.
 */
export function refreshRunnerQueries(
  queryClient: QueryClient,
  snapshot?: RunnerSnapshotKind
) {
  const prefixes =
    snapshot === undefined
      ? runnerQueryPrefixes
      : (snapshotQueryPrefixes[snapshot] ?? runnerQueryPrefixes);
  return Promise.all(
    prefixes.map((key) => queryClient.invalidateQueries({ queryKey: [key] }))
  );
}
