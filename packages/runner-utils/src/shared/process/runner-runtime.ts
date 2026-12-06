import { tmpdir } from "node:os";
import { join } from "node:path";

/** Linux service and recovery helper must not choose paths from different envs.
 * Mac workers pin TMPDIR to Darwin's per-user directory before starting Bun.
 * No directory is created or repaired here: unsafe permissions must fail closed.
 */
export function runnerRuntimeDirectory(
  platform = process.platform,
  temporaryDirectory = tmpdir(),
  uid = process.getuid?.() ?? 0
): string {
  return join(
    platform === "linux" ? "/tmp" : temporaryDirectory,
    `runner-${uid}`
  );
}
