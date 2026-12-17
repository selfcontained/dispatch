import { describe, expect, it } from "vitest";
import {
  MAC_APP_UPDATE_STEPS,
  type MacAppUpdateRecovery,
  type MacAppUpdateSnapshot,
} from "@dispatch/shared";
import {
  deriveMacUpdateProgress,
  advanceMacUpdateAttempt,
  recoveryResultKey,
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
      derive(
        { connected: true, state, recovery },
        { serverVersion: "2.1.2", versionRefreshing: true }
      )?.phase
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
    expect(
      derive(snapshot, {
        attempt: null,
        dismissedId: recoveryResultKey(recovery),
      })
    ).toBeNull();
    expect(
      derive(
        { ...snapshot, recovery: { ...recovery, id: "later" } },
        { attempt: null, dismissedId: recoveryResultKey(recovery) }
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

it("does not create an attempt for maintenance without reported progress", () => {
  const maintenance = { connected: true, state: { ...state, progress: null } };
  expect(
    advanceMacUpdateAttempt(maintenance, null, "connected", 100)
  ).toBeNull();
  expect(derive(maintenance, { attempt: null })).toBeNull();
});
it("records a new automatic download while a previous restored journal remains", () => {
  const next = {
    connected: true,
    state: {
      ...state,
      phase: "downloading" as const,
      availableVersion: "2.1.5",
      progress: { step: "download" as const, percent: 41 },
    },
    recovery,
  };
  const observed = advanceMacUpdateAttempt(next, null, "connected", 100);
  expect(observed).toMatchObject({ target: "2.1.5", previousId: "new" });
  expect(observed?.transactionId).toBeUndefined();
  expect(
    derive(next, {
      attempt: observed,
      dismissedId: recoveryResultKey(recovery),
    })?.phase
  ).toBe("download");
});
it("keeps an unknown observed target distinct and fills it when reported", () => {
  const observed = advanceMacUpdateAttempt(
    { connected: true, state: { ...state, availableVersion: null } },
    null,
    "connected",
    100
  )!;
  expect(observed.target).toBeNull();
  expect(
    advanceMacUpdateAttempt(
      { connected: true, state },
      observed,
      "connected",
      200
    )?.target
  ).toBe("2.1.4");
  expect(
    derive(
      {
        connected: true,
        state: {
          ...state,
          phase: "idle",
          version: "2.1.4",
          availableVersion: null,
        },
        recovery,
      },
      { attempt: observed }
    )?.phase
  ).toBe("success");
});
it("turns a rehydrated unobserved attempt into a dismissible unknown", () => {
  const pending = {
    ...attempt,
    transactionId: undefined,
    installing: false,
    started: false,
  };
  const idle = {
    connected: true,
    state: { ...state, phase: "idle" as const, progress: null },
  };
  expect(derive(idle, { attempt: pending, requestLive: true })?.phase).toBe(
    "check"
  );
  expect(derive(idle, { attempt: pending, requestLive: false })?.phase).toBe(
    "unknown"
  );
});
it("surfaces unhandled restoration errors then settles a later handled event", () => {
  const errored = {
    connected: true,
    state: {
      ...state,
      phase: "recovery" as const,
      error: "Backup preservation failed",
    },
    recovery: { ...recovery, serviceRestored: false },
  };
  expect(derive(errored)).toMatchObject({
    phase: "failed",
    detail: "Choose Retry Update Recovery on the Mac",
  });
  expect(derive({ ...errored, recovery })?.phase).toBe("success");
});
it("does not conceal fresh native errors after acknowledgement", () => {
  const snapshot = {
    connected: true,
    state: { ...state, phase: "error" as const, error: "New network error" },
    recovery,
  };
  expect(
    derive(snapshot, {
      attempt: null,
      dismissedId: recoveryResultKey(recovery),
    })
  ).toBeNull();
});
it("shows same-ID recovery retry and changed outcome after Done", () => {
  const required = {
    ...recovery,
    phase: "recoveryRequired" as const,
    serviceRestored: false,
  };
  const overrides = { attempt: null, dismissedId: recoveryResultKey(required) };
  const snapshot = { connected: false, state: null, recovery: required };
  expect(derive(snapshot, overrides)).toBeNull();
  expect(
    derive(
      { ...snapshot, recovery: { ...required, phase: "restoring" } },
      overrides
    )?.phase
  ).toBe("reconnected");
  expect(
    derive(
      {
        ...snapshot,
        recovery: { ...required, phase: "rolledBack", serviceRestored: true },
      },
      overrides
    )?.phase
  ).toBe("rollback");
});
it("measures each outage separately and retains a verified result on disconnect", () => {
  const snapshot = { connected: true, state };
  const first = advanceMacUpdateAttempt(
    snapshot,
    { ...attempt, offlineAt: undefined },
    "disconnected",
    1000
  )!;
  const connected = advanceMacUpdateAttempt(
    snapshot,
    first,
    "connected",
    2000
  )!;
  expect(connected.offlineAt).toBeUndefined();
  const second = advanceMacUpdateAttempt(
    snapshot,
    connected,
    "disconnected",
    200000
  )!;
  expect(second.offlineAt).toBe(200000);
  expect(
    derive(snapshot, { attempt: second, disconnected: true, now: 201000 })
      ?.detail
  ).toBe("Offline 0:01");
  expect(derive({ ...snapshot, recovery }, { disconnected: true })?.phase).toBe(
    "success"
  );
});
it("marks only a specifically reported failed segment, not a generic abort", () => {
  expect(
    derive({
      connected: true,
      state: {
        ...state,
        phase: "error",
        error: "Download interrupted",
        progress: { step: "download", percent: null },
      },
    })?.failedSegment
  ).toBe("download");
  expect(
    derive({
      connected: true,
      state,
      recovery: {
        ...recovery,
        phase: "aborted",
        error: "Backup verification failed",
      },
    })?.failedSegment
  ).toBeUndefined();
  expect(
    derive({ connected: true, state: null })?.completedSteps
  ).toBeUndefined();
});

it("keeps an accepted attempt in progress during a live check, then permits an idle unknown", () => {
  const pending = {
    ...attempt,
    transactionId: undefined,
    installing: false,
    started: false,
  };
  expect(
    derive(
      {
        connected: true,
        state: { ...state, phase: "checking", progress: null },
      },
      { attempt: pending, requestLive: false }
    )?.phase
  ).toBe("check");
  expect(
    derive(
      { connected: true, state: { ...state, phase: "idle", progress: null } },
      { attempt: pending, requestLive: false }
    )?.phase
  ).toBe("unknown");
});

it("does not turn cached metadata into success when version refetch fails", () => {
  const snapshot = {
    connected: true,
    state: {
      ...state,
      phase: "idle" as const,
      version: "2.1.6",
      availableVersion: null,
    },
    recovery,
  };
  const unknown = { ...attempt, target: null };
  const failed = derive(snapshot, {
    attempt: unknown,
    serverVersion: "2.1.4",
    versionError: true,
    versionRefreshing: false,
  });
  expect(failed).toMatchObject({
    phase: "unknown",
    title: "Update result unconfirmed",
    status: "Version not confirmed",
  });
  expect(failed?.results).toContainEqual([
    "info",
    "Running version unconfirmed",
  ]);
  expect(
    derive(snapshot, {
      attempt: unknown,
      serverVersion: "2.1.6",
      versionError: false,
    })?.title
  ).toBe("Updated to 2.1.6");
});
