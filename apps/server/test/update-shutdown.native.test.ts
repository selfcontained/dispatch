import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getTestDatabaseUrl, setupTestDb, teardownTestDb } from "./db/setup.js";
import { nativeDeadline } from "./helpers/native-process-exits.js";

beforeAll(async () => {
  await setupTestDb();
});
afterAll(teardownTestDb);

it("exits cleanly on SIGTERM while a browser event stream is connected", async () => {
  const state = await mkdtemp(path.join(tmpdir(), "dispatch-shutdown-test-"));
  const env = { ...process.env };
  for (const key of [
    "TLS_CERT",
    "TLS_KEY",
    "DISPATCH_LOCAL_TLS",
    "DISPATCH_LISTEN_HOSTS",
    "DISPATCH_UPDATE_OWNER",
    "SKIP_MIGRATIONS",
  ])
    delete env[key];
  const child = spawn("bun", ["src/main.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...env,
      HOME: state,
      CODEX_HOME: path.join(state, "codex"),
      CLAUDE_CONFIG_DIR: path.join(state, "claude"),
      GH_CONFIG_DIR: path.join(state, "gh"),
      XDG_CONFIG_HOME: path.join(state, "config"),
      DISPATCH_CODEX_BIN: path.join(state, "missing-codex"),
      DISPATCH_CLAUDE_BIN: path.join(state, "missing-claude"),
      DISPATCH_OPENCODE_BIN: path.join(state, "missing-opencode"),
      DISPATCH_ANTIGRAVITY_BIN: path.join(state, "missing-antigravity"),
      DATABASE_URL: getTestDatabaseUrl(),
      DISPATCH_PORT: "0",
      DISPATCH_HOST: "127.0.0.1",
      DISPATCH_AGENT_RUNTIME: "inert",
      DISPATCH_STATE_DIR: state,
      DISPATCH_FILES_ROOT: path.join(state, "files"),
      DISPATCH_AGENT_STATE_ROOT: path.join(state, "agents"),
      DISPATCH_RELEASE_STORE_PATH: path.join(state, "release.json"),
      DISPATCH_RELEASE_CANDIDATE_STORE_PATH: path.join(state, "candidate.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const controller = new AbortController();
  const deadline = nativeDeadline();
  let output = "";
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });
  try {
    const origin = await deadline.wait(
      new Promise<string>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => reject(new Error(`Server exited: ${output}`)));
        child.stdout.on("data", (chunk) => {
          output += String(chunk);
          const address = output.match(
            /Server listening at (http:\/\/127\.0\.0\.1:\d+)/
          )?.[1];
          if (address) {
            resolve(address);
          }
        });
      })
    );
    const response = await fetch(`${origin}/api/v1/events`, {
      signal: AbortSignal.any([controller.signal, deadline.signal]),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const snapshot = await deadline.wait(response.body!.getReader().read());
    expect(new TextDecoder().decode(snapshot.value)).toContain(
      '"type":"snapshot"'
    );
    child.kill("SIGTERM");
    const result = await deadline.wait(exited);
    expect(result).toEqual([0, null]);
    expect(output).toContain('"stage":"http","msg":"Shutdown stage completed"');
  } finally {
    controller.abort();
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited.catch(() => {});
    await rm(state, { recursive: true, force: true });
    deadline.close();
  }
});
