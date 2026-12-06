import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";

// Regression coverage for the gap where a fresh `dispatch-dev up` only
// writes its state file at the very end: a Compose or API failure (or an
// interrupt) before that point used to leave a container/network running
// with nothing for `down` to find. These tests fail a brand-new `up` before
// it ever reaches the API/Vite stages, using a fake `docker` on PATH so no
// real Docker, bun, or pnpm is needed.

export const bin = path.resolve(
  import.meta.dirname,
  "../../../../bin/dispatch-dev"
);
export const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export function fixture(opts: { up?: string; down?: string } = {}) {
  const dir = mkdtempSync("/tmp/dispatch-up-cleanup-regression-");
  const suffix = path.basename(dir).toLowerCase();
  const state = `/tmp/dispatch-dev-${suffix}.env`;
  const logDir = `/tmp/dispatch-dev-${suffix}`;
  const lockDir = `/tmp/dispatch-dev-${suffix}.create-lock`;
  cleanups.push(() => {
    for (const target of [dir, state, logDir, lockDir])
      rmSync(target, { recursive: true, force: true });
  });

  const tools = path.join(dir, "bin");
  mkdirSync(tools);
  const calls = path.join(dir, "docker-calls");
  // Flags (-f/-p) come before the subcommand in the real invocation
  // (`docker compose -f <file> -p <project> up -d --wait`), so the
  // subcommand is matched as a whole word anywhere in the arg list rather
  // than by position.
  writeFileSync(
    path.join(tools, "docker"),
    `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
case " $* " in
  *' version '*) exit 0 ;;
  *' up '*) ${opts.up ?? "echo 'generic docker failure' >&2; exit 1"} ;;
  *' down '*|*' down') ${opts.down ?? "exit 0"} ;;
  *) echo "unexpected docker invocation: $*" >&2; exit 95 ;;
esac
`,
    { mode: 0o755 }
  );
  // The preflight check only needs these to resolve, never to run real work.
  for (const name of ["pnpm", "bun"]) {
    writeFileSync(path.join(tools, name), "#!/bin/bash\nexit 0\n", {
      mode: 0o755,
    });
  }

  const env = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    DISPATCH_AGENT_ID: "",
    RESTART_API_PORT: "",
    RESTART_DB_PORT: "",
    RESTART_VITE_PORT: "",
  };

  const runSync = (extraEnv: Record<string, string> = {}) =>
    spawnSync("/bin/bash", [bin, "up", "--suffix", suffix], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
      env: { ...env, ...extraEnv },
    });

  const runAsync = (extraEnv: Record<string, string> = {}) =>
    spawn("/bin/bash", [bin, "up", "--suffix", suffix], {
      cwd: dir,
      env: { ...env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

  return { runSync, runAsync, calls, suffix, state, lockDir, dir, tools, env };
}

export function readCalls(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}

// The subcommand sits after the -f/-p flags (`compose -f <file> -p <project>
// up -d --wait`), so it is matched as a whole word rather than a prefix.
export function isCall(line: string, subcommand: string): boolean {
  return ` ${line} `.includes(` ${subcommand} `);
}
