import { betaReleaseTag } from "@dispatch/shared";
import type {
  ReleaseJob,
  ReleaseProgress,
  ReleaseVersionType,
} from "@/hooks/use-release-stream";
import { formatBytes } from "../../../../server/src/shared/lib/format-bytes";

export { formatBytes };

export type AppVersionInfo = {
  updateOwner?: "macos-app";
  releaseTag: string | null;
  version: string | null;
  gitSha: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
};

export type GitHubRelease = {
  tag: string;
  publishedAt: string;
  isPrerelease: boolean;
  url: string;
};

export const UPDATE_PHASES = [
  "fetching",
  "deploying",
  "restarting",
  "done",
] as const;

export const CREATE_PHASES = [
  "preflight",
  "triggering",
  "watching",
  "done",
] as const;

/**
 * Predict the tag the release workflow will cut for a version bump.
 * Exact stable tags only — the workflow bumps from main's package
 * version, so a prerelease-suffixed base would predict the wrong tag;
 * better to show no preview than a false promise.
 */
export function bumpVersion(
  base: string | null,
  type: ReleaseVersionType
): string | null {
  if (!base) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(base);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (type === "major") return `v${major + 1}.0.0`;
  if (type === "minor") return `v${major}.${minor + 1}.0`;
  return `v${major}.${minor}.${patch + 1}`;
}

export function formatAgo(ts: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function cleanError(raw: string): string {
  const stderrMatch = raw.match(/stderr=(.+)$/s);
  if (stderrMatch) {
    const stderr = stderrMatch[1].trim();
    return stderr.replace(/^fatal:\s*/i, "");
  }
  return raw;
}

export function formatProgressLabel(job: ReleaseJob): string | null {
  const progress = job.progress;
  if (!progress) return null;

  if (
    progress.bytesReceived !== null &&
    progress.bytesReceived !== undefined &&
    progress.totalBytes !== null &&
    progress.totalBytes !== undefined &&
    progress.totalBytes > 0
  ) {
    const percent = Math.min(
      100,
      Math.round((progress.bytesReceived / progress.totalBytes) * 100)
    );
    return `${percent}% · ${formatBytes(progress.bytesReceived)} / ${formatBytes(
      progress.totalBytes
    )}`;
  }

  if (
    progress.bytesReceived !== null &&
    progress.bytesReceived !== undefined &&
    progress.bytesReceived > 0
  ) {
    return `${formatBytes(progress.bytesReceived)} downloaded`;
  }

  return null;
}

export function formatInlineProgress(
  progress: ReleaseProgress | null
): string | null {
  if (!progress) return null;

  const progressParts = [progress.label];
  if (
    progress.bytesReceived !== null &&
    progress.bytesReceived !== undefined &&
    progress.totalBytes !== null &&
    progress.totalBytes !== undefined &&
    progress.totalBytes > 0
  ) {
    const percent = Math.min(
      100,
      Math.round((progress.bytesReceived / progress.totalBytes) * 100)
    );
    progressParts.push(
      `${percent}% · ${formatBytes(progress.bytesReceived)} / ${formatBytes(
        progress.totalBytes
      )}`
    );
  } else if (
    progress.bytesReceived !== null &&
    progress.bytesReceived !== undefined &&
    progress.bytesReceived > 0
  ) {
    progressParts.push(`${formatBytes(progress.bytesReceived)} downloaded`);
  }

  return progressParts.join(" · ");
}

export function progressPercent(
  progress: ReleaseProgress | null
): number | null {
  if (
    !progress ||
    progress.bytesReceived === null ||
    progress.bytesReceived === undefined ||
    progress.totalBytes === null ||
    progress.totalBytes === undefined ||
    progress.totalBytes <= 0
  ) {
    return null;
  }
  return Math.min(100, (progress.bytesReceived / progress.totalBytes) * 100);
}

/** One line where v2 is chosen but not yet confirmed (the channel picker). */
export const v2UpdateWarning =
  "Migrates your database. Rolling back requires a backup.";

/** The confirmation's facts, one short row each. */
export const v2UpdateFacts = {
  database: "Migrates your database",
  projects: "Merges projects that share a repository",
  backup: "Rolling back requires the backup, kept 30 days",
} as const;

export function majorVersion(tag: string | null | undefined): number | null {
  const match = /^v?(\d+)\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/.exec(
    tag?.trim() ?? ""
  );
  return match ? Number(match[1]) : null;
}

/**
 * Whether installing `targetTag` moves this install onto a higher major
 * (1.x onto v2, 2.x onto v3). Never automatic: the person chooses it. A
 * running version we can't read counts as crossing onto any major from 2 up.
 */
export function isMajorCrossing(
  currentTag: string | null | undefined,
  targetTag: string | null | undefined
): boolean {
  const target = majorVersion(targetTag);
  if (target === null || target < 2) return false;
  const current = majorVersion(currentTag);
  return current === null || target > current;
}

/** `v2.1` from `v2.1.0-beta.3`; null when unreadable. */
export function shortReleaseLabel(
  tag: string | null | undefined
): string | null {
  const match = /^v?(\d+)\.(\d+)\.\d+/.exec(tag?.trim() ?? "");
  return match ? `v${match[1]}.${match[2]}` : null;
}

// Beta builds always follow v2, regardless of the saved preference.
export function effectiveReleaseChannel(
  version: string | null | undefined,
  channel: "stable" | "preview" | "v2"
): "stable" | "preview" | "v2" {
  return betaReleaseTag.test(`v${version}`) ? "v2" : channel;
}

/** `v2.0.0` and `2.0.0` name the same release. */
export function sameVersion(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const strip = (tag: string | null | undefined) =>
    tag?.trim().replace(/^v/, "") ?? "";
  return strip(a) !== "" && strip(a) === strip(b);
}
