import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  fixture,
  readCalls,
  isCall,
} from "./helpers/dispatch-dev-up-cleanup-fixture.js";
describe("dispatch-dev up: fresh-create Compose cleanup", () => {
  it("releases the container/network it just created when the database never comes up", () => {
    const { runSync, calls, state } = fixture();
    const result = runSync();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "Cleaning up Compose resources this run created"
    );

    const lines = readCalls(calls);
    const upIndex = lines.findIndex((l) => isCall(l, "up"));
    const downIndex = lines.findIndex((l) => isCall(l, "down"));
    expect(upIndex).toBeGreaterThanOrEqual(0);
    expect(downIndex).toBeGreaterThan(upIndex);
    // Only the container/network go — the named volume (and any data on it)
    // is never touched by a failed fresh create. (The worktree path itself
    // can contain the substring "-v", so check it as a discrete flag token.)
    expect(lines[downIndex]!.split(/\s+/)).not.toContain("-v");

    // No trackable state existed before, and the cleanup makes it moot:
    // nothing is left behind for `down` to find.
    expect(existsSync(state)).toBe(false);
  });

  it("surfaces a cleanup failure instead of silently discarding it, and saves retryable state", () => {
    const { runSync, state, suffix } = fixture({
      down: "echo 'daemon unavailable' >&2; exit 1",
    });
    const result = runSync();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "could not remove the container/network it started"
    );
    expect(result.stderr).toContain(
      `dispatch-dev down --suffix ${suffix}' can retry it`
    );
    // A failed cleanup is not the end of the story: unlike the happy-path
    // cleanup case above (nothing left to track), this one saves state so
    // a plain `down` afterward has something to find and retry against.
    expect(existsSync(state)).toBe(true);
    expect(readFileSync(state, "utf8")).toContain(
      `DEV_COMPOSE_PROJECT=dispatch-dev-${suffix}`
    );
  });

  it("does not touch Compose resources when a restart-driven recreate fails", () => {
    // RESTART_DB_PORT set is exactly how cmd_restart invokes cmd_up when
    // reusing an existing project; its own state-file backup/restore is the
    // recovery path, and this must never also run compose down underneath it.
    const { runSync, calls } = fixture();
    const result = runSync({ RESTART_DB_PORT: "54321" });

    expect(result.status).not.toBe(0);
    const lines = readCalls(calls);
    expect(lines.some((l) => isCall(l, "up"))).toBe(true);
    expect(lines.some((l) => isCall(l, "down"))).toBe(false);
  });

  it("lets a second fresh `up` for the same suffix proceed only after the first releases its lock", () => {
    // The first run fails fast (default fixture behavior) and must release
    // its create-lock as part of the same cleanup path, or a subsequent `up`
    // for the identical suffix would wedge for up to 30s waiting on it.
    const { runSync, lockDir } = fixture();
    const first = runSync();
    expect(first.status).not.toBe(0);
    expect(existsSync(lockDir)).toBe(false);

    const second = runSync();
    expect(second.status).not.toBe(0);
    expect(second.stderr).not.toContain("already creating the stack");
  });
});
