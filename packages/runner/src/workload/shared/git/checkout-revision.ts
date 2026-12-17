import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { runCommand, type CommandRunner } from "../lib/run-command.js";

const GIT_TIMEOUT_MS = 5_000;
/** Past this many listed files, their names alone stand for the state. */
const STAT_LIMIT = 2_000;

/**
 * A digest that changes whenever this checkout's own state does: its HEAD
 * and branch, and every changed, untracked or ignored file, each with its
 * metadata so a second edit to an already-dirty file counts. Ignored
 * directories stay collapsed, so dependency trees are never walked, and no
 * index lock is taken against whoever is working in the checkout.
 *
 * Refs are left out on purpose: a linked worktree shares them with every
 * other checkout of the repository, so a sibling's commit or a fetch would
 * read as a change here. `revisionAgainst` adds the one that matters.
 *
 * Undefined when Git cannot answer; callers then compare totals instead.
 */
export async function checkoutRevision(
  directory: string,
  run: CommandRunner = runCommand
): Promise<string | undefined> {
  try {
    const status = await run(
      "git",
      [
        "--no-optional-locks",
        "-C",
        directory,
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
      ],
      { allowedExitCodes: [0], timeoutMs: GIT_TIMEOUT_MS }
    );
    const entries = await Promise.all(
      listedFiles(status.stdout)
        .slice(0, STAT_LIMIT)
        .map(async (file) => {
          const entry = await lstat(path.join(directory, file)).catch(
            () => null
          );
          return entry
            ? `${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`
            : "";
        })
    );
    return digest(ownState(status.stdout), entries.join("\n"));
  } catch {
    return undefined;
  }
}

/**
 * The status listing without its upstream lines. Where the branch stands
 * against its upstream moves whenever someone else commits to that upstream,
 * which is not a change to this checkout.
 */
function ownState(status: string): string {
  return status
    .split("\0")
    .filter(
      (record) =>
        !record.startsWith("# branch.upstream ") &&
        !record.startsWith("# branch.ab ")
    )
    .join("\0");
}

/**
 * The revision of a checkout as compared against `mergeBase`: the views
 * change when the comparison point does, and at no other ref's movement.
 */
export function revisionAgainst(
  revision: string,
  mergeBase: string | undefined
): string {
  return digest(revision, mergeBase ?? "");
}

function digest(...parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex").slice(0, 32);
}

/** Fields that precede the path in each `--porcelain=v2` record kind. */
const FIELDS_BEFORE_PATH: Record<string, number> = {
  "?": 1,
  "!": 1,
  "1": 8,
  "2": 9,
  u: 10,
};

/** Files a `status --porcelain=v2 -z` listing names; collapsed directories are skipped. */
export function listedFiles(status: string): string[] {
  const files: string[] = [];
  const records = status.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    const fields = FIELDS_BEFORE_PATH[record[0] ?? ""];
    if (!fields || record[1] !== " ") continue;
    // A rename's original path follows as a record of its own.
    if (record[0] === "2") index++;
    const file = record.split(" ").slice(fields).join(" ");
    if (file && !file.endsWith("/")) files.push(file);
  }
  return files;
}
