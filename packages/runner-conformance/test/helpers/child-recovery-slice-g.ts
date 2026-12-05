import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  writeFile,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { startTestLocalRunner } from "./local-runner-child.js";
export async function recoveryRepository() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "git-read-recovery-"))
  );
  const repo = join(root, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "--quiet", repo]);
  execFileSync("git", [
    "-C",
    repo,
    "config",
    "remote.origin.url",
    "https://example.com/repo.git",
  ]);
  return { root, repo };
}
export function killRecoveryProcess(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
export async function stopBlockedGit(marker: string) {
  const pid = Number(await readFile(marker, "utf8").catch(() => ""));
  if (pid > 0) killRecoveryProcess(pid);
}
export async function recoveryChild(
  root: string,
  name: string,
  env?: Record<string, string>
) {
  await mkdir(join(root, name));
  return startTestLocalRunner(
    join(root, name),
    env ? { backoffMs: 60_000, env } : {}
  );
}
export async function readyRecoveryChild(
  child: ReturnType<typeof startTestLocalRunner>
) {
  await vi.waitFor(() => expect(child.current()).not.toBeNull(), {
    timeout: 5_000,
  });
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5_000) }
  );
}
export async function blockingGit(
  root: string,
  marker: string,
  enable?: string
) {
  const bin = join(root, "bin");
  await mkdir(bin);
  const block = `printf '%s' "$$" > ${JSON.stringify(marker)}\nexec /bin/sleep 60\n`;
  await writeFile(
    join(bin, "git"),
    "#!/bin/sh\n" +
      (enable
        ? `if [ -f ${JSON.stringify(enable)} ]; then\n${block}fi\nexec /usr/bin/git "$@"\n`
        : block),
    { mode: 0o700 }
  );
  return { PATH: `${bin}:${process.env.PATH ?? ""}` };
}
