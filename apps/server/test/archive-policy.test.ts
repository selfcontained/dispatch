/** App archive policy consumes runner facts. Native Git observation/release is covered in runner-conformance. */
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import {
  pathFromWire,
  RunnerCallError,
  type Res,
} from "@dispatch/runner-protocol/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishCheckout, type ArchiveDeps } from "./helpers/archive.js";
import { fakeRunner } from "./helpers/fake-runner.js";
import {
  controllerPlacement,
  placementForRunner,
  type EnrolledFixture as RemoteRunnerService,
} from "./helpers/runner-host-public.js";
import type { AgentRecord, WorktreeCleanupMode } from "../src/agents/types.js";
const repo = "/fixture/repository";
const checkout = "/fixture/checkout";
let observation: Res<"workspace.observe">;
beforeEach(() => {
  observation = {
    ownership: "owned",
    owner: "agent-fixture",
    borrowers: [],
    checkout: {
      path: pathFromWire(checkout),
      branch: "feature",
      stateId: "a".repeat(64),
      unmerged: false,
      changedFiles: [],
      uncommittedFiles: [],
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function fixtureRunner(
  kind: "local" | "runner",
  options: {
    ownership?: "owned" | "external" | "borrowed" | "none";
    borrowers?: string[];
    observeError?: string;
    releaseError?: string;
    retireError?: string;
    retireHung?: boolean;
    ready?: boolean;
    coOwner?: boolean;
    stopped?: boolean;
  } = {}
) {
  let notifyRetirement!: () => void;
  const retirementStarted = new Promise<void>((resolve) => {
    notifyRetirement = resolve;
  });
  const fake = fakeRunner({ now: () => 0 });
  const calls = fake.calls;
  fake.on("workspace.observe", async () => {
    if (options.observeError)
      throw new RunnerCallError({
        code: options.observeError as never,
        message: "observe",
      });
    return {
      ...observation,
      ownership: options.ownership ?? "owned",
      owner:
        options.ownership === "borrowed"
          ? "other"
          : options.ownership === "external" || options.ownership === "none"
            ? null
            : "agent-fixture",
      borrowers: options.borrowers ?? [],
      ...(options.ownership &&
        options.ownership !== "owned" && { checkout: null }),
    };
  });
  fake.on("workspace.release", async () => {
    if (options.releaseError)
      throw new RunnerCallError({
        code: options.releaseError as never,
        message: "release",
      });
    return { removed: true };
  });
  fake.on("session.retire", async () => {
    notifyRetirement();
    if (options.retireHung) return new Promise(() => {});
    if (options.retireError)
      throw new RunnerCallError({
        code: options.retireError as never,
        message: "retire",
      });
    return {};
  });
  const call = vi.fn(fake.runner.call.bind(fake.runner));
  const pool = {
    query: vi.fn(async (sql: string) =>
      options.coOwner && sql.includes("SELECT id")
        ? { rows: [{ id: "other" }] }
        : { rows: [] }
    ),
  } as unknown as Pool;
  const logger = {
    warn: vi.fn(),
    info: vi.fn(),
  } as unknown as FastifyBaseLogger;
  const runtime = { clearDeliveryState: vi.fn() };
  if (options.ready === false) fake.state("unavailable");
  const child = { ...fake.runner, call };
  const remote = {
    call: (_id: string, op: string, input: any) => call(op as never, input),
    connectionEpoch: () => (options.ready === false ? undefined : 1),
  } as unknown as RemoteRunnerService;
  const agent = {
    id: "agent-fixture",
    cwd: repo,
    worktreePath: checkout,
    worktreeBranch: "feature",
    baseBranch: "main",
    placement:
      kind === "local" ? controllerPlacement() : placementForRunner("fixture"),
  } as AgentRecord;
  const deps = {
    pool,
    logger,
    runtime,
    localRunnerChild: () => child,
    remote,
  } as unknown as ArchiveDeps;
  return {
    retirementStarted,
    calls,
    call,
    pool,
    runtime,
    agent,
    run: (mode: WorktreeCleanupMode) =>
      finishCheckout(deps, agent, mode, options.stopped !== false, {}),
  };
}

describe.each(["local", "runner"] as const)(
  "%s observed archive policy",
  (kind) => {
    it.each(["auto", "keep", "force"] as const)(
      "%s clean checkout and branch",
      async (mode) => {
        const f = fixtureRunner(kind);
        expect(await f.run(mode)).toBe(false);
        expect(
          f.calls.filter((c) => c.op === "workspace.release")
        ).toHaveLength(mode === "keep" ? 0 : 1);
        expect(f.calls.at(-1)).toMatchObject({
          op: "session.retire",
          input: { session: "agent-fixture" },
        });
        expect(f.runtime.clearDeliveryState).toHaveBeenCalledWith(
          "agent-fixture"
        );
      }
    );
    it.each(["dirty", "unmerged"] as const)(
      "auto retains %s; force removes",
      async (state) => {
        if (state === "dirty")
          observation.checkout!.uncommittedFiles = ["draft.txt"];
        else observation.checkout!.unmerged = true;
        const f = fixtureRunner(kind);
        expect(await f.run("auto")).toBe(false);
        expect(f.calls.map((c) => c.op)).toEqual([
          "workspace.observe",
          "session.retire",
        ]);
        expect(await f.run("force")).toBe(false);
        expect(
          f.calls.filter((c) => c.op === "workspace.release")
        ).toHaveLength(1);
      }
    );
    it.each(["external", "borrowed"] as const)(
      "never releases %s ownership, including force",
      async (ownership) => {
        const f = fixtureRunner(kind, { ownership });
        expect(await f.run("force")).toBe(false);
        expect(f.calls.some((c) => c.op === "workspace.release")).toBe(false);
        expect(f.calls.at(-1)?.op).toBe("session.retire");
      }
    );
    it("observes ownership without a Git status read for force", async () => {
      const f = fixtureRunner(kind);
      expect(await f.run("force")).toBe(false);
      expect(f.calls[0]).toMatchObject({
        op: "workspace.observe",
        input: { session: "agent-fixture", policy: "ownership" },
      });
    });
    it.each(["borrower", "co-owner"] as const)(
      "defers removal for a live %s, but retires host state",
      async (hold) => {
        const f = fixtureRunner(
          kind,
          hold === "borrower" ? { borrowers: ["child"] } : { coOwner: true }
        );
        expect(await f.run("force")).toBe(true);
        expect(f.calls.map((c) => c.op)).toEqual([
          "workspace.observe",
          "session.retire",
        ]);
        expect(f.calls.at(-1)?.input).toMatchObject({ checkoutPending: true });
        expect(f.runtime.clearDeliveryState).not.toHaveBeenCalled();
      }
    );
    it.each([
      "failed",
      "timeout",
      "unavailable",
      "not_found",
      "unknown_outcome",
    ])(
      "observation %s remains pending, never becomes keep",
      async (observeError) => {
        const f = fixtureRunner(kind, { observeError });
        expect(await f.run("auto")).toBe(true);
        expect(f.calls.map((c) => c.op)).toEqual([
          "workspace.observe",
          "session.retire",
        ]);
        expect(f.pool.query).not.toHaveBeenCalledWith(
          expect.stringContaining("archive_cleanup_mode = 'keep'"),
          expect.anything()
        );
      }
    );
    it.each(["failed", "unknown_outcome", "fenced"])(
      "release %s is not retried or rerun in the controller",
      async (releaseError) => {
        const f = fixtureRunner(kind, { releaseError });
        expect(await f.run("force")).toBe(true);
        expect(
          f.calls.filter((c) => c.op === "workspace.release")
        ).toHaveLength(1);
        expect(f.calls.at(-1)?.input).toMatchObject({ checkoutPending: true });
      }
    );
    it("bounds a hung host retirement and retains delivery state for retry", async () => {
      vi.useFakeTimers();
      const f = fixtureRunner(kind, { retireHung: true });
      const flight = f.run("force");
      await f.retirementStarted;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(await flight).toBe(true);
      expect(f.runtime.clearDeliveryState).not.toHaveBeenCalled();
    });
    it("retries host retirement after checkout release completes", async () => {
      const f = fixtureRunner(kind, { retireError: "unavailable" });
      expect(await f.run("force")).toBe(true);
      expect(f.calls.filter((c) => c.op === "workspace.release")).toHaveLength(
        1
      );
      expect(f.runtime.clearDeliveryState).not.toHaveBeenCalled();
    });
    it.each([false, true])(
      "does not release before the host stops (ready=%s)",
      async (ready) => {
        const f = fixtureRunner(kind, { ready, stopped: false });
        expect(await f.run("force")).toBe(true);
        expect(f.calls).toEqual([]);
      }
    );
    it("keeps a switched branch with unlanded work despite the recorded base", async () => {
      observation.checkout!.branch = "pre-existing";
      observation.checkout!.unmerged = true;
      const f = fixtureRunner(kind);
      f.agent.baseBranch = "release";
      expect(await f.run("auto")).toBe(false);
      expect(f.calls.some((c) => c.op === "workspace.release")).toBe(false);
    });
    it.each(["missing base", "reverted diff"])(
      "releases a clean runner observation for %s",
      async () => {
        const f = fixtureRunner(kind);
        expect(await f.run("auto")).toBe(false);
        expect(
          f.calls.filter((c) => c.op === "workspace.release")
        ).toHaveLength(1);
      }
    );
    it.each(["metadata", "index", "index with commits"])(
      "retries unreadable %s without releasing",
      async () => {
        const f = fixtureRunner(kind, { observeError: "failed" });
        expect(await f.run("auto")).toBe(true);
        expect(f.calls.some((c) => c.op === "workspace.release")).toBe(false);
      }
    );
    it("releases a checkout whose directory is already gone", async () => {
      observation.checkout = null;
      const f = fixtureRunner(kind);
      expect(await f.run("auto")).toBe(false);
      expect(f.calls.map((c) => c.op)).toEqual([
        "workspace.observe",
        "workspace.release",
        "session.retire",
      ]);
    });
  }
);
