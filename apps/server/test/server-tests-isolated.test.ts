import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  fixture,
  readCalls,
  isCall,
  bin,
} from "./helpers/server-tests-isolated-fixture.js";
describe("server-tests-isolated.sh", () => {
  it("lets Docker bind the database port and passes its actual mapping to Vitest", () => {
    const { run, calls } = fixture({ bun: 'echo "$TEST_DATABASE_URL"' });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(readCalls(calls)).toContain("db-port=0");
    expect(result.stdout).toContain(
      "postgres://dispatch:dispatch@127.0.0.1:6543/postgres"
    );
  });
  it("fails closed and tears down if Docker supplies no usable published port", () => {
    const { run, calls } = fixture({ port: "", bun: "echo TESTS_STARTED" });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No published PostgreSQL port");
    expect(result.stdout).not.toContain("TESTS_STARTED");
    expect(readCalls(calls).some((l) => isCall(l, "down"))).toBe(true);
  });

  it("never runs a host-wide age-based docker ps sweep", () => {
    const { run, calls } = fixture();
    const result = run();

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("SWEEP STILL PRESENT");
    const lines = readCalls(calls);
    const listings = lines.filter((l) => isCall(l, "ps"));
    // Only the owner sweep's listing, scoped to Compose projects.
    expect(listings).toHaveLength(1);
    expect(listings[0]).toContain("--filter label=com.docker.compose.project");
    expect(lines.some((l) => isCall(l, "rm"))).toBe(false);
  });

  it("removes a dead run's stack at startup, keeps a live one, and labels its own", () => {
    // pid_max on Linux is at most 2^22, so this pid cannot be running.
    const dead = "dispatch-servertest-999999999-1700000000";
    const live = `dispatch-servertest-${process.pid}-${Math.floor(Date.now() / 1000)}`;
    const other = "dispatch-dev-agt_x";
    const { run, calls } = fixture({
      listing: `${dead}\\t\\n${live}\\t\\n${other}\\t\\n`,
    });
    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`stale test stack ${dead} (owner exited)`);
    const downs = readCalls(calls).filter((l) => isCall(l, "down"));
    expect(downs.some((l) => l.includes(`-p ${dead} `))).toBe(true);
    expect(downs.find((l) => l.includes(`-p ${dead} `))).toContain("down -v");
    expect(downs.some((l) => l.includes(live))).toBe(false);
    expect(downs.some((l) => l.includes(other))).toBe(false);
    const up = readCalls(calls).find((l) => isCall(l, "up"));
    expect(up).toContain("test-stack-owner.compose.yml");
    const ownerLine = readCalls(calls)[readCalls(calls).indexOf(up!) + 2];
    expect(ownerLine).toMatch(/^owner=v2\|[^|]+\|/);
  });

  it("surfaces a Compose teardown failure instead of swallowing it, and fails a run that otherwise passed", () => {
    const { run } = fixture({
      down: "echo 'daemon unavailable' >&2; exit 1",
    });
    const result = run();

    // A passing suite must not report success while it leaked a container —
    // the teardown failure is reported AND forces the run to fail.
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Warning: failed to tear down");
    expect(result.stderr).toContain("daemon unavailable");
    expect(result.stderr).toContain("Clean it up manually with");
    expect(result.stderr).toContain("the suite passed, but teardown did not");
  });

  it("preserves the original failing exit code when teardown ALSO fails", () => {
    const { run } = fixture({
      bun: "exit 7",
      down: "echo 'daemon unavailable' >&2; exit 1",
    });
    const result = run();

    // The suite's own failure is the one that matters; it must not be
    // masked by the secondary teardown failure's own exit status.
    expect(result.status).toBe(7);
    expect(result.stderr).toContain("Warning: failed to tear down");
    expect(result.stderr).not.toContain(
      "the suite passed, but teardown did not"
    );
  });

  it("bypasses Docker entirely when TEST_DATABASE_URL is already set", () => {
    const { run, calls } = fixture();
    const result = run({ TEST_DATABASE_URL: "postgres://example/db" });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Using TEST_DATABASE_URL");
    expect(existsSync(calls)).toBe(false);
  });

  it("captures Postgres diagnostics before teardown when the test run fails", () => {
    const { run } = fixture({ bun: "exit 1" });
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Run failed (exit 1); capturing Postgres diagnostics before teardown"
    );
    expect(result.stderr).toContain("fake postgres log line");
    expect(result.stdout).toContain("Tearing down isolated Postgres");
  });
});
