import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Test runs must never touch a real installation's data. Every state, files,
 * recovery or media location defaults from `DISPATCH_STATE_DIR` (or the
 * home directory), so a test process gets a per-run temporary state dir and
 * fails loudly if any configured location still resolves into an install.
 */
const INSTALL_ROOTS = [".dispatch", ".dispatch-mac", ".dispatch-staging"];

/** `~/.dispatch`, `~/.dispatch-mac`, `~/.dispatch-staging` and their siblings
 * (`.recovery`, `-recovery`, `.staging`, …), by the real home directory. */
export function isInstallPath(candidate: string, home = os.homedir()): boolean {
  const resolved = path.resolve(candidate.replace(/^~(?=$|\/)/, home));
  return INSTALL_ROOTS.some((root) => {
    const base = path.join(home, root);
    return (
      resolved === base ||
      resolved.startsWith(`${base}/`) ||
      resolved.startsWith(`${base}.`) ||
      resolved.startsWith(`${base}-`)
    );
  });
}

/** Environment variables that name where Dispatch keeps data. */
const LOCATION = /^(DISPATCH_.*_(PATH|ROOT|DIR)|MEDIA_ROOT|CODEX_HOME)$/;

export function assertNoInstallPaths(
  env: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string | undefined> = {}
): void {
  const offending = [
    ...Object.entries(env).filter(([key]) => LOCATION.test(key)),
    ...Object.entries(extra),
  ].filter(([, value]) => value && isInstallPath(value));
  if (offending.length)
    throw new Error(
      `Test run would use a real Dispatch installation: ${offending
        .map(([key, value]) => `${key}=${value}`)
        .join(", ")}. Point it at a temporary directory.`
    );
}

/**
 * For a vitest setup file. An agent shell's own file-share directory is
 * never read by Dispatch code; drop it so it is not mistaken for config.
 */
export function isolateTestState(env: NodeJS.ProcessEnv = process.env): string {
  delete env.DISPATCH_FILES_DIR;
  if (!env.DISPATCH_STATE_DIR) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "dispatch-test-state-"));
    env.DISPATCH_STATE_DIR = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  assertNoInstallPaths(env);
  return env.DISPATCH_STATE_DIR!;
}
