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

// Regression coverage for scripts/server-tests-isolated.sh:
//  - the old age-only `docker ps -a | ... | docker rm -f` survivor sweep is
//    gone (it had no ownership proof and left networks/volumes behind); the
//    only listing left is scripts/test-stack-sweep.mjs's label-filtered one;
//  - a Compose teardown failure is reported instead of swallowed by
//    `2>/dev/null || true`, and forces a run that otherwise passed to fail
//    (while a run that was already failing keeps its own exit code);
//  - a failing run captures Postgres diagnostics before teardown;
//  - a SIGTERM/SIGINT sent to the script is forwarded to the *whole* tree
//    the running vitest process owns — including a forked worker the
//    launcher itself never signals — waited on with a bounded escalation
//    to SIGKILL for a stubborn survivor, without ever touching an
//    unrelated process that happens to share the same pgid.
// A fake `docker` on PATH stands in for the daemon so none of this needs a
// real one; `bun` is faked too so the script's final `bun x vitest` never
// actually runs the real suite.

const script = path.resolve(
  import.meta.dirname,
  "../../../../scripts/server-tests-isolated.sh"
);
export const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export function fixture(
  opts: {
    up?: string;
    port?: string;
    down?: string;
    bun?: string;
    /** `project<TAB>owner` rows the sweep's `docker ps -a` listing returns. */
    listing?: string;
  } = {}
) {
  const dir = mkdtempSync("/tmp/dispatch-servertest-regression-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const tools = path.join(dir, "bin");
  mkdirSync(tools);
  const calls = path.join(dir, "docker-calls");
  // Subcommands (up/down/logs/ls) are matched as whole words anywhere in
  // the arg list, since -f/-p flags come before them in the real call.
  writeFileSync(
    path.join(tools, "docker"),
    `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
printf 'db-port=%s\\n' "$DISPATCH_DB_PORT" >> ${JSON.stringify(calls)}
printf 'owner=%s\\n' "$DISPATCH_TEST_STACK_OWNER" >> ${JSON.stringify(calls)}
case " $* " in
  *' ps -a --filter label=com.docker.compose.project '*) printf '%b' ${JSON.stringify(opts.listing ?? "")}; exit 0 ;;
  *' volume ls --filter label=com.docker.compose.project '*|*' network ls --filter label=com.docker.compose.project '*) exit 0 ;;
  *' ls '*) exit 0 ;;
  *' up '*) ${opts.up ?? "exit 0"} ;;
  *' down '*|*' down') ${opts.down ?? "exit 0"} ;;
  *' port '*) echo '${opts.port ?? "127.0.0.1:6543"}'; exit 0 ;;
  *' logs '*) echo 'fake postgres log line'; exit 0 ;;
  *' ps '*) echo "SWEEP STILL PRESENT: $*" >&2; exit 77 ;;
  *) echo "unexpected docker invocation: $*" >&2; exit 95 ;;
esac
`,
    { mode: 0o755 }
  );
  writeFileSync(
    path.join(tools, "bun"),
    `#!/bin/bash\n${opts.bun ?? "exit 0"}\n`,
    { mode: 0o755 }
  );

  const env = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    TEST_DATABASE_URL: "",
    // The sweep reads the CLI's context store; never inherit the machine's
    // (Docker Desktop and colima select named contexts).
    DOCKER_CONFIG: path.join(dir, "docker-config"),
    DOCKER_HOST: "",
    DOCKER_CONTEXT: "",
  };

  const run = (extraEnv: Record<string, string> = {}) =>
    spawnSync("/bin/bash", [script], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...env, ...extraEnv },
    });

  const runAsync = (extraEnv: Record<string, string> = {}) =>
    spawn("/bin/bash", [script], { env: { ...env, ...extraEnv } });

  return { run, runAsync, calls, dir };
}

export function readCalls(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}

export function isCall(line: string, subcommand: string): boolean {
  return ` ${line} `.includes(` ${subcommand} `);
}
