import { describe, expect, it } from "vitest";
import {
  MAC_APP_UPDATE_STEPS,
  type MacAppUpdateRecovery,
  type MacAppUpdateSnapshot,
} from "@dispatch/shared";
import {
  deriveMacUpdateProgress,
  type MacUpdateAttempt,
} from "./mac-update-progress";

const attempt: MacUpdateAttempt = {
  target: "2.1.4",
  from: "2.1.2",
  installing: true,
  startedAt: 1000,
  offlineAt: 10000,
  transactionId: "new",
};
const recovery: MacAppUpdateRecovery = {
  id: "new",
  phase: "committed",
  oldBuild: "100",
  targetBuild: "101",
  error: null,
  serviceRestored: true,
};
const state: NonNullable<MacAppUpdateSnapshot["state"]> = {
  version: "2.1.2",
  phase: "installing",
  availableVersion: "2.1.4",
  checkedAt: null,
  error: null,
  automatic: true,
  progress: { step: "prepare", percent: null },
};
const derive = (
  snapshot: MacAppUpdateSnapshot,
  overrides: Partial<Parameters<typeof deriveMacUpdateProgress>[0]> = {}
) =>
  deriveMacUpdateProgress({
    snapshot,
    attempt,
    disconnected: false,
    now: 40000,
    serverVersion: "2.1.4",
    ...overrides,
  });

describe("update continuity", () => {
  it.each(MAC_APP_UPDATE_STEPS)(
    "replaces stale %s after disconnect",
    (step) => {
      const view = derive(
        {
          connected: true,
          state: { ...state, progress: { step, percent: 42 } },
        },
        { disconnected: true }
      );
      expect(view).toMatchObject({
        phase: "down",
        status: "Restarting · reconnecting",
        detail: "Offline 0:30",
      });
      expect(view?.percent).toBeUndefined();
      expect(view?.completedSteps).toBe(
        Math.min(4, MAC_APP_UPDATE_STEPS.indexOf(step))
      );
      expect(view?.detail).not.toContain("Step");
    }
  );
  it("uses the injected clock for long reconnects without inventing failure", () => {
    const snapshot = { connected: false, state };
    expect(derive(snapshot, { disconnected: true, now: 129999 })?.status).toBe(
      "Restarting · reconnecting"
    );
    expect(derive(snapshot, { disconnected: true, now: 130000 })).toMatchObject(
      {
        phase: "down",
        status: "Still reconnecting",
        detail: "Offline 2:00 · retrying",
      }
    );
  });
  it.each(["committed", "rolledBack", "aborted"] as const)(
    "requires matching service restoration for %s",
    (phase) => {
      expect(
        derive({
          connected: true,
          state,
          recovery: { ...recovery, phase, serviceRestored: false },
        })?.phase
      ).toBe("reconnected");
    }
  );
  it.each([
    ["committed", "success"],
    ["rolledBack", "rollback"],
    ["aborted", "failed"],
    ["recoveryRequired", "failed"],
  ] as const)("resolves %s from durable evidence", (phase, viewPhase) => {
    const view = derive({
      connected: true,
      state,
      recovery: { ...recovery, phase, error: "Readiness failed" },
    });
    expect(view?.phase).toBe(viewPhase);
    if (phase !== "committed")
      expect(view?.results.flat()).toContain("Readiness failed");
  });
  it("waits for the new server version rather than presenting old cached metadata as success", () => {
    expect(
      derive({ connected: true, state, recovery }, { serverVersion: "2.1.2" })
        ?.phase
    ).toBe("reconnected");
    expect(
      derive({ connected: true, state, recovery }, { serverVersion: "2.1.4" })
        ?.title
    ).toBe("Updated to 2.1.4");
  });
  it("does not claim success from a new version without a journal", () => {
    expect(
      derive({
        connected: true,
        state: { ...state, phase: "idle", version: "2.1.4" },
      })?.phase
    ).toBe("unknown");
  });
  it("ignores a previous transaction when the next install starts", () => {
    const next = { ...attempt, transactionId: undefined, previousId: "old" };
    expect(
      derive(
        { connected: true, state, recovery: { ...recovery, id: "old" } },
        { attempt: next }
      )?.phase
    ).toBe("prepare");
  });
  it("ignores unrelated outcomes after the attempt has bound its transaction", () => {
    expect(
      derive({ connected: true, state, recovery: { ...recovery, id: "other" } })
        ?.phase
    ).toBe("prepare");
  });
  it("acknowledges only the named completed result and exposes a newer result", () => {
    const snapshot = {
      connected: true,
      state: { ...state, phase: "idle" as const, version: "2.1.4" },
      recovery,
    };
    expect(derive(snapshot, { attempt: null, dismissedId: "new" })?.phase).toBe(
      "current"
    );
    expect(
      derive(
        { ...snapshot, recovery: { ...recovery, id: "later" } },
        { attempt: null, dismissedId: "new" }
      )?.phase
    ).toBe("success");
  });
  it("freezes completed elapsed time, not the clock of the next visit", () => {
    expect(
      derive(
        { connected: true, state, recovery },
        { attempt: { ...attempt, finishedAt: 30000 }, now: 999999 }
      )?.elapsed
    ).toBe("0:29");
  });
  it("shows reported download percent while connected", () => {
    expect(
      derive({
        connected: true,
        state: {
          ...state,
          phase: "downloading",
          progress: { step: "download", percent: 51 },
        },
      })
    ).toMatchObject({ phase: "download", percent: 51 });
  });
});
