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

// Regression coverage for scripts/e2e-isolated.sh's teardown:
//  - compose up/down both now target this project's docker-compose.yml
//    explicitly, instead of relying on the caller's cwd to contain one;
//  - a Compose teardown failure is reported instead of swallowed by
//    `2>/dev/null || true`, and forces a run that otherwise passed to fail
//    (while a run that was already failing keeps its own exit code);
//  - a failing run captures Postgres diagnostics before teardown;
//  - a SIGTERM/SIGINT sent to the script is forwarded to the *whole* tree
//    the running Playwright process owns — including a forked worker the
//    launcher itself never signals — waited on with a bounded escalation
//    to SIGKILL for a stubborn survivor, without ever touching an
//    unrelated process that happens to share the same pgid.
// A fake `docker` on PATH stands in for the daemon; a fake `pnpm` makes the
// `playwright install chromium` step and `build:web` no-ops and lets the
// final Playwright invocation be controlled directly.

const script = path.resolve(
  import.meta.dirname,
  "../../../../scripts/e2e-isolated.sh"
);
const repoRoot = path.resolve(import.meta.dirname, "../../../..");
export const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export function fixture(
  opts: {
    up?: string;
    port?: string;
    down?: string;
    playwrightTest?: string;
    webBuild?: "present" | "missing";
    skipBuild?: boolean;
  } = {}
) {
  const dir = mkdtempSync("/tmp/dispatch-e2e-isolated-regression-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  let scriptToRun = script;
  if (opts.webBuild) {
    mkdirSync(path.join(dir, "scripts"));
    scriptToRun = path.join(dir, "scripts/e2e-isolated.sh");
    writeFileSync(scriptToRun, readFileSync(script));
    // The copy's startup sweep and owner labels live beside it.
    for (const sibling of [
      "test-stack-sweep.mjs",
      "test-stack-owner.compose.yml",
    ])
      writeFileSync(
        path.join(dir, "scripts", sibling),
        readFileSync(path.join(repoRoot, "scripts", sibling))
      );
    if (opts.webBuild === "present") {
      mkdirSync(path.join(dir, "apps/web/dist"), { recursive: true });
      writeFileSync(path.join(dir, "apps/web/dist/index.html"), "fixture");
    }
  }
  const pnpmCalls = path.join(dir, "pnpm-calls");
  const tools = path.join(dir, "bin");
  mkdirSync(tools);
  const calls = path.join(dir, "docker-calls");
  writeFileSync(
    path.join(tools, "docker"),
    `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
printf 'db-port=%s\\n' "$DISPATCH_DB_PORT" >> ${JSON.stringify(calls)}
case " $* " in
  *' version '*) exit 0 ;;
  *' ps -a --filter label=com.docker.compose.project '*|*' volume ls --filter label=com.docker.compose.project '*|*' network ls --filter label=com.docker.compose.project '*) exit 0 ;;
  *' up '*) ${opts.up ?? "echo 'generic docker failure' >&2; exit 1"} ;;
  *' down '*|*' down') ${opts.down ?? "exit 0"} ;;
  *' port '*) echo '${opts.port ?? "127.0.0.1:6543"}'; exit 0 ;;
  *' logs '*) echo 'fake postgres log line'; exit 0 ;;
  *) echo "unexpected docker invocation: $*" >&2; exit 95 ;;
esac
`,
    { mode: 0o755 }
  );
  writeFileSync(
    path.join(tools, "pnpm"),
    `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(pnpmCalls)}
case "$*" in
  "exec playwright test"*) ${opts.playwrightTest ?? "exit 0"} ;;
  *) exit 0 ;;
esac
`,
    { mode: 0o755 }
  );

  const env = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    // The sweep reads the CLI's context store; never inherit the machine's
    // (Docker Desktop and colima select named contexts).
    DOCKER_CONFIG: path.join(dir, "docker-config"),
    DOCKER_HOST: "",
    DOCKER_CONTEXT: "",
    E2E_SKIP_WEB_BUILD: opts.skipBuild ? "1" : "0",
    DISPATCH_AGENT_RUNTIME: "inert",
    E2E_AGENT_RUNTIME: "inert",
    DISPATCH_ACP_ADAPTER_COMMAND: "must-not-inherit-provider",
    DISPATCH_CODEX_BIN: "/missing/real-provider",
    DISPATCH_CLAUDE_BIN: "/missing/real-provider",
    DISPATCH_OPENCODE_BIN: "/missing/real-provider",
    DISPATCH_ANTIGRAVITY_BIN: "/missing/real-provider",
  };

  const run = () =>
    spawnSync("/bin/bash", [scriptToRun], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15_000,
      env,
    });

  const runAsync = (extraEnv: Record<string, string> = {}) =>
    spawn("/bin/bash", [scriptToRun], {
      cwd: repoRoot,
      env: { ...env, ...extraEnv },
    });

  return { run, runAsync, calls, pnpmCalls };
}

export function readCalls(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}

export function isCall(line: string, subcommand: string): boolean {
  return ` ${line} `.includes(` ${subcommand} `);
}
