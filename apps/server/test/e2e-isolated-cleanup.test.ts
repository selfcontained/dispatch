import { describe, expect, it } from "vitest";
import {
  fixture,
  readCalls,
  isCall,
  bin,
} from "./helpers/e2e-isolated-cleanup-fixture.js";
describe("e2e-isolated.sh teardown", () => {
  it("always runs core journeys with the fake ACP host despite inherited runtime settings", () => {
    const { run } = fixture({
      up: "exit 0",
      playwrightTest: `node -e 'const assert = require("node:assert/strict"); assert.equal(process.env.DISPATCH_AGENT_RUNTIME, "acp"); const command = JSON.parse(process.env.DISPATCH_ACP_ADAPTER_COMMAND); assert.equal(command.length, 1); assert.ok(command[0].endsWith("/e2e/fixtures/fake-acp-agent.mjs")); const { spawnSync } = require("node:child_process"); for (const key of ["DISPATCH_CODEX_BIN", "DISPATCH_CLAUDE_BIN", "DISPATCH_OPENCODE_BIN", "DISPATCH_ANTIGRAVITY_BIN"]) { const bin = process.env[key]; assert.ok(bin.endsWith("/e2e/fixtures/fake-engine-cli.sh")); assert.equal(spawnSync(bin, ["--version"]).status, 0); assert.equal(spawnSync(bin, ["login"]).status, 64); }'`,
    });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
  });

  it("targets this project's docker-compose.yml explicitly on both up and down, regardless of cwd assumptions", () => {
    const { run, calls } = fixture();
    const result = run();

    expect(result.status).not.toBe(0);
    const lines = readCalls(calls);
    const upLine = lines.find((l) => isCall(l, "up"));
    const downLine = lines.find((l) => isCall(l, "down"));
    expect(upLine).toContain("-f");
    expect(upLine).toContain("docker-compose.yml");
    expect(downLine).toContain("-f");
    expect(downLine).toContain("docker-compose.yml");
    // down still runs even though up failed — teardown is unconditional.
    expect(downLine).toBeDefined();
  });

  it("surfaces a Compose teardown failure instead of swallowing it, and fails a run that otherwise passed", () => {
    const { run } = fixture({
      up: "exit 0",
      down: "echo 'daemon unavailable' >&2; exit 1",
    });
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Warning: failed to tear down");
    expect(result.stderr).toContain("daemon unavailable");
    expect(result.stderr).toContain("Clean it up manually with");
    expect(result.stderr).toContain("the suite passed, but teardown did not");
  });

  it("preserves the original failing exit code when teardown ALSO fails", () => {
    const { run } = fixture({
      up: "exit 0",
      playwrightTest: "exit 7",
      down: "echo 'daemon unavailable' >&2; exit 1",
    });
    const result = run();

    expect(result.status).toBe(7);
    expect(result.stderr).toContain("Warning: failed to tear down");
    expect(result.stderr).not.toContain(
      "the suite passed, but teardown did not"
    );
  });

  it("captures Postgres diagnostics before teardown when the run fails", () => {
    const { run } = fixture();
    const result = run();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      `Run failed (exit ${result.status}); capturing Postgres diagnostics before teardown`
    );
    expect(result.stderr).toContain("fake postgres log line");
  });
});

describe("e2e-isolated.sh build reuse", () => {
  it("uses Docker's bound port for Playwright instead of a released probe", () => {
    const { run, calls } = fixture({
      up: "exit 0",
      playwrightTest: 'echo "$DATABASE_URL"',
    });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(readCalls(calls)).toContain("db-port=0");
    expect(result.stdout).toMatch(
      /postgres:\/\/dispatch:dispatch@127\.0\.0\.1:6543\/dispatch_e2e-/
    );
  });
  it("fails closed and cleans up when Docker returns an invalid port", () => {
    const { run, calls, pnpmCalls } = fixture({
      up: "exit 0",
      port: "invalid",
    });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No published PostgreSQL port");
    expect(readCalls(pnpmCalls)).not.toContain("exec playwright test");
    expect(readCalls(calls).some((l) => isCall(l, "down"))).toBe(true);
  });

  it("reuses an explicitly requested existing build and still runs Playwright", () => {
    const { run, pnpmCalls } = fixture({
      up: "exit 0",
      webBuild: "present",
      skipBuild: true,
    });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(readCalls(pnpmCalls)).not.toContain("run build:web");
    expect(readCalls(pnpmCalls)).toContain("exec playwright test");
  });
  it("fails closed and tears down if a reused build is missing", () => {
    const { run, calls, pnpmCalls } = fixture({
      up: "exit 0",
      webBuild: "missing",
      skipBuild: true,
    });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Missing web build");
    expect(readCalls(pnpmCalls)).not.toContain("exec playwright test");
    expect(readCalls(calls).some((line) => isCall(line, "down"))).toBe(true);
  });
  it("builds by default even when a previous build exists", () => {
    const { run, pnpmCalls } = fixture({ up: "exit 0", webBuild: "present" });
    expect(run().status).toBe(0);
    expect(readCalls(pnpmCalls)).toContain("run build:web");
  });
});
