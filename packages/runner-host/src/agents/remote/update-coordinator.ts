import {
  UPDATE_SETTLING_MS,
  UPDATE_SWITCHING_MS,
  UPDATE_CONFIRMING_MS,
} from "@dispatch/runner-protocol";
import type { PrivateStatePort } from "../../ports.js";
import { randomUUID } from "node:crypto";
import {
  RUNNER_UPDATE_PREPARATION_REASONS,
  RUNNER_UPDATE_RESULT_REASONS,
  type RunnerUpdateAction,
  type RunnerUpdatePreparationReason,
  type RunnerUpdateResultReason,
  type RunnerUpdateView,
} from "@dispatch/runner-protocol";
import type { RunnerArch } from "@dispatch/runner-protocol/update-format";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

import type { RunnerArtifactSource, CoordinatorAgents } from "../../ports.js";
import {
  runnerResumeAgentSchema,
  type RunnerResumeAgent,
} from "../../resume-schema.js";

import {
  endsUpdateAttempt,
  type RetainedSession,
  type RunnerHealth,
  type RunnerUpdateCancelReason,
  type RunnerUpdateTarget,
  type SelfUpdateAdvert,
} from "@dispatch/runner-protocol";
import {
  RunnerRequestError,
  type RunnerAdministration,
  type RunnerUpdateEvent,
} from "../../runners/management.js";
import type { RunnerHoldOutcome, RunnerUpdateHolds } from "./update-hold.js";
import { privateStateFile } from "./update-state-file.js";
import { compareRunnerVersions } from "@dispatch/runner-protocol/update-format";

/*
 * Dispatch's side of a runner update. One attempt per
 * runner. Dispatch first readies every file the runner will download, and
 * shows that as `preparing` without saving an attempt:
 *
 *   (preparing) ─ready→ staging ─ready→ settling ─fence_ready→ switching ─trial→ confirming
 *      └───────────────┴──────────────┴─────────────────┴──→ cancelling
 *
 * Incompatible hosts drain before settling with an empty retained set. An
 * operator's force replaces that wait, or is asked for at the start:
 *
 *   staging | draining ─force→ interrupting ─no hosts→ settling
 *
 * Interrupting saves each host's receipt entry, interrupts the turns it
 * saved, and stops every host. Once the runner reports an outcome, Dispatch
 * resumes the stopped hosts and tells the agents it interrupted to continue,
 * both before releasing held work. Work goes on during staging, and is held
 * before the first fence. The runner owns the swap and its rollback.
 */

/** Phase budgets. Each is saved as a deadline and never extended by a restart. */
export const UPDATE_TIMING = {
  stagingMs: 5 * 60_000,
  /** The runner's drain and its own six-minute fence expiry. */
  settlingMs: UPDATE_SETTLING_MS,
  /** Retained hosts must be attached before the switch may happen. */
  attachMs: 30_000,
  /** The runner's four-minute trial, the swap before it and the restore. */
  switchingMs: UPDATE_SWITCHING_MS,
  /** Give up inside the trial, so the runner records why it rolled back. */
  confirmingMs: UPDATE_CONFIRMING_MS,
  cancelMs: 15_000,
  rollbackMs: 60_000,
  confirmRetryMs: 5_000,
  /** How often a waiting drain asks about the hosts it isn't attached to. */
  drainProbeMs: 10_000,
  /** A forced update has this long to empty the runner. */
  interruptingMs: 3 * 60_000,
  /** For every host to attach and report its turn. */
  snapshotMs: 15_000,
  /** For interrupted turns to settle before their hosts are stopped anyway. */
  interruptMs: 30_000,
  /** A session that still won't resume after this is a failed start. */
  resumeRetryMs: 5 * 60_000,
  /**
   * For all of recovery: the 20 minutes a hold allows for switch, rollback
   * and recovery, and one whole retry after that. Past it the reconciler
   * has the agents, however unreachable the runner is.
   */
  resumingMs: 25 * 60_000,
  tickMs: 1_000,
  automaticSettleMs: 15_000,
  automaticSpacingMs: 5_000,
  /**
   * Between automatic attempts after each consecutive transient failure. An
   * attempt that held the runner skips the first. After the last, the build
   * waits for an operator.
   */
  automaticRetryMs: [60_000, 5 * 60_000, 30 * 60_000],
} as const;

/** The task-5 hold outlasts every phase it covers. */
export const UPDATE_HOLD_BOUND_MS = 20 * 60_000;
const DRAIN_WAIT_MS = 2 * 60 * 60_000;
const DRAIN_HOLD_BOUND_MS = DRAIN_WAIT_MS + UPDATE_HOLD_BOUND_MS;

const targetSchema = z.object({
  version: z.string(),
  os: z.literal("linux"),
  arch: z.enum(["x64", "arm64"]),
  sha256: z.string(),
  revision: z.string(),
});

// Not an enum: an unknown reason must not make the whole file unreadable.
const reasonSchema = z.custom<RunnerUpdateResultReason>(
  (value) => typeof value === "string"
);

const outcomeSchema = z.object({
  state: z.enum(["updated", "rolled_back", "deferred", "needs_idle"]),
  reason: reasonSchema.optional(),
  floorVersion: z.string().optional(),
});

const attemptSchema = z.object({
  id: z.string().uuid(),
  /** Absent only for a runner's attempt that Dispatch has no record of. */
  target: targetSchema.optional(),
  retry: z.boolean(),
  automatic: z.literal(true).optional(),
  /** An operator asked to interrupt rather than wait. Never set otherwise. */
  force: z.literal(true).optional(),
  phase: z.enum([
    "staging",
    "settling",
    "draining",
    "interrupting",
    "resuming",
    "switching",
    "confirming",
    "cancelling",
  ]),
  deadline: z.number(),
  confirmBy: z.number().optional(),
  /** The runner's authoritative set from `fence_ready`. */
  retained: z
    .array(z.object({ sessionId: z.string(), instanceId: z.string() }))
    .max(1024)
    .optional(),
  /** Activation was requested: the runner's updater now owns recovery. */
  activated: z.boolean().optional(),
  /** Why Dispatch cancelled. */
  reason: reasonSchema.optional(),
  outcome: outcomeSchema.optional(),
  drain: z
    .object({
      retainedIds: z.array(z.string()).max(1024),
      waiting: z.number().int().nonnegative().optional(),
      agents: z.array(runnerResumeAgentSchema).max(10_000),
      force: z
        .object({
          snapshotBy: z.number(),
          /** Set with the snapshot, so before any turn is interrupted. */
          interruptBy: z.number().optional(),
        })
        .optional(),
      result: outcomeSchema.optional(),
    })
    .optional(),
});
type Attempt = z.infer<typeof attemptSchema>;
type Outcome = NonNullable<Attempt["outcome"]>;

const runnerState = z.object({
  runnerId: z.string().min(1).max(256),
  attempt: attemptSchema,
  /** The last confirmed target: host recycling resumes towards it. */
  confirmed: z
    .object({
      attemptId: z.string().uuid(),
      revision: z.string(),
      sha256: z.string(),
    })
    .optional(),
  /** A build the runner suppresses until an explicit retry. */
  failed: z.object({ version: z.string(), revision: z.string() }).optional(),
  /** A same-build pause, permanent unless a transient failure set a retry time. */
  automaticBlocked: z
    .object({
      version: z.string(),
      revision: z.string(),
      retryAt: z.number().optional(),
      /** Consecutive transient failures, and the attempt last counted. */
      failures: z.number().int().positive().optional(),
      attemptId: z.string().optional(),
    })
    .optional(),
});
export type RunnerUpdateRecord = z.infer<typeof runnerState>;

const stateFile = z.object({
  format: z.literal(1),
  runners: z.array(runnerState).max(1000),
});

export type RunnerUpdateStore = {
  read(): Promise<RunnerUpdateRecord[]>;
  write(records: RunnerUpdateRecord[]): Promise<void>;
};

/**
 * Beside `holds.json`. Recover the most recent set-aside receipt if it is
 * still actionable. Without a receipt, startup reconciles missing hosts.
 */
export function fileRunnerUpdateStore(
  file: string,
  logger: Pick<FastifyBaseLogger, "warn"> | undefined,
  io: PrivateStatePort
): RunnerUpdateStore {
  const state = privateStateFile({
    io,
    file,
    schema: stateFile,
    unreadable:
      "Runner update attempt state is unreadable; normal agent reconciliation applies",
    recoverRejected: ({ runners }) =>
      runners.some(
        ({ attempt }) =>
          !attempt.outcome &&
          attempt.deadline > Date.now() &&
          Boolean(attempt.drain?.agents.length)
      ),
    logger,
  });
  return {
    read: async () => (await state.read())?.runners ?? [],
    write: (runners) => state.write({ format: 1, runners }),
  };
}

/**
 * What a deferral means for automatic updates of that build, whoever started
 * the attempt.
 *
 * - `pause`: skip it until an operator's Update. Only an operator's cancel or
 *   timeout, or a refusal that would repeat.
 * - `back_off`: a glitch, retried on `automaticRetryMs` and then paused.
 * - `none`: nothing to record. Eligibility or the runner's suppression
 *   already decides.
 */
const DEFERRAL: Record<
  RunnerUpdateResultReason,
  "pause" | "back_off" | "none"
> = {
  drain_cancelled: "pause",
  automatic_drain_cancelled: "pause",
  drain_timeout: "pause",
  verify_failed: "pause",
  downgrade: "pause",
  suppressed: "none",
  automatic_disabled: "none",
  dispatch_changed: "none",
  runner_newer: "none",
  revoked: "none",
  attach_unavailable: "back_off",
  boot_failed: "back_off",
  cancelled: "back_off",
  confirm_timeout: "back_off",
  download_failed: "back_off",
  force_timeout: "back_off",
  hold_lost: "back_off",
  identity_mismatch: "back_off",
  incompatible_handoff: "back_off",
  interrupted: "back_off",
  no_response: "back_off",
  operations_pending: "back_off",
  reattach_failed: "back_off",
  settle_timeout: "back_off",
  staging_timeout: "back_off",
  state_unsaved: "back_off",
  switch_timeout: "back_off",
  trial_interrupted: "back_off",
  unsupported: "back_off",
};

const INELIGIBLE = {
  stale_drain: "This drain is no longer waiting.",
  not_ready: "Dispatch is still starting. Try again in a moment.",
  offline: "The runner is offline.",
  unsupported:
    "This runner can’t update itself. Use the update command on the runner.",
  update_in_progress: "An update is already running on this runner.",
  no_artifact:
    "Dispatch has no signed build for this runner’s architecture. Use the update command on the runner.",
  downloads_unverifiable:
    "Dispatch can’t verify runner downloads. Update the GitHub CLI on the Dispatch machine.",
  download_unverified:
    "Dispatch couldn’t fetch and verify this runner build, so it won’t install it. Try again in a minute.",
  preparation_failed:
    "Dispatch couldn’t prepare this runner build. Try again in a minute.",
  runner_newer:
    "The runner is newer than Dispatch. Dispatch doesn’t downgrade runners.",
  up_to_date: "The runner is already up to date.",
  same_version:
    "The runner has a different build of the same version. Use the update command on the runner.",
  needs_retry: "This build failed on this runner. Use Retry to try it again.",
} as const;
type IneligibleCode = keyof typeof INELIGIBLE;

/**
 * Why a signed build could not be prepared: this controller's gh, a failed
 * verification (never blamed on gh), or no build at all.
 */
function downloadRefusal(
  error: unknown,
  artifacts: { downloadsUnverifiable?(): boolean } | undefined
): RunnerUpdatePreparationReason {
  const reason = (error as { problem?: { reason?: unknown } } | null)?.problem
    ?.reason;
  if (reason === "verification_failed") return "download_unverified";
  if (
    reason === "gh_missing" ||
    reason === "gh_too_old" ||
    artifacts?.downloadsUnverifiable?.()
  )
    return "downloads_unverifiable";
  return "no_artifact";
}

export class RunnerUpdateIneligible extends RunnerRequestError {
  constructor(
    readonly code: IneligibleCode | "not_found",
    /** The attempt in the way, for `update_in_progress`. */
    readonly attemptId?: string
  ) {
    super(
      code === "not_found" ? 404 : 409,
      code === "not_found" ? "Runner not found." : INELIGIBLE[code]
    );
  }
}

type CoordinatorService = Pick<
  RunnerAdministration,
  | "activateUpdate"
  | "automaticUpdates"
  | "setAutomaticUpdates"
  | "cancelUpdate"
  | "confirmUpdate"
  | "connectedRunnerIds"
  | "connectionEpoch"
  | "fenceUpdate"
  | "isRegistered"
  | "offerUpdate"
  | "onConnectionChange"
  | "onUpdateStatus"
  | "updateIdle"
  | "selfUpdate"
>;

/** An operator's or automatic request, accepted while its build is readied. */
type Begun = {
  attemptId: string;
  /** Settles once the offer is sent, or with why it can't be. */
  opened: Promise<{ attemptId: string }>;
};

export class RunnerUpdateCoordinator {
  private readonly records = new Map<string, RunnerUpdateRecord>();
  /** Work for one runner runs in arrival order. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly requests = new Map<string, Promise<Begun>>();
  /** Accepted requests whose build is still being readied, by runner. */
  private readonly preparing = new Map<string, { id: string }>();
  /** Why the last operator request's build couldn't be readied. */
  private readonly preparationFailures = new Map<
    string,
    {
      reason: RunnerUpdatePreparationReason | "interrupted";
      version: string;
    }
  >();
  /** The connection each runner was last reconciled on. */
  private readonly resumed = new Map<string, number>();
  /** The connection that reported `activating/trial`. */
  private readonly trials = new Map<string, number>();
  private readonly confirms = new Map<string, number>();
  private readonly waiting = new Map<string, number>();
  /** What a waiting drain was last told about hosts it isn't attached to. */
  private readonly probes = new Map<
    string,
    { epoch: number; at: number; answers: Map<string, boolean> }
  >();
  /** Cancelled or forced: their drain stops no more hosts. */
  private readonly endingDrains = new Set<string>();
  private readonly attaching = new Set<string>();
  private readonly ticking = new Set<string>();
  /** Between stopping a recycling pass and the attempt that replaces it. */
  private readonly opening = new Set<string>();
  private writes: Promise<void> = Promise.resolve();
  private readonly unsubscribe: Array<() => unknown>;
  private timer?: ReturnType<typeof setInterval>;
  private nextAutomaticAt = 0;
  private schedulingAutomatic = false;
  private readonly checkAutomaticAfter = new Map<string, number>();
  private started = false;
  private closed = false;
  private markStarted!: () => void;
  /** Frames that arrive while Dispatch boots wait for the loaded state. */
  private readonly whenStarted = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });
  private readonly now: () => number;

  constructor(
    private readonly options: {
      service: CoordinatorService;
      holds: Pick<
        RunnerUpdateHolds,
        "begin" | "current" | "endBy" | "release" | "setStopPhase"
      >;
      agents: CoordinatorAgents;
      store: RunnerUpdateStore;
      /** This controller's signed update builds, by architecture. */
      artifacts: () =>
        | Pick<
            RunnerArtifactSource,
            | "getUpdate"
            | "prepareUpdate"
            | "updateEnabled"
            | "updateUnavailable"
            | "downloadsUnverifiable"
            | "recheckDownloads"
          >
        | undefined;
      /** This controller's own build, the only one it offers or confirms. */
      build: { version: string; revision: string | null };
      logger: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
      now?: () => number;
      /** A view changed without a saved attempt (preparation ended). */
      changed?: () => void;
    }
  ) {
    this.now = options.now ?? Date.now;
    this.unsubscribe = [
      options.service.onConnectionChange((runnerId) => {
        this.background(runnerId, () => this.reconnected(runnerId));
        if (options.service.selfUpdate(runnerId)?.updateRequired)
          void this.scheduleAutomatic();
      }),
      options.service.onUpdateStatus((event) =>
        this.background(event.runnerId, () => this.received(event))
      ),
      options.agents.onRunnerResumeEnded((id) => this.endResume(id)),
    ];
  }

  async load(): Promise<void> {
    for (const record of await this.options.store.read()) {
      this.records.set(record.runnerId, record);
      this.syncReceipt(record);
    }
  }

  /**
   * After boot recovery, so released work reaches a started service. Frames
   * and connections that arrived meanwhile are handled only after it.
   */
  async start(): Promise<void> {
    if (this.started) return;
    for (const [runnerId, { attempt }] of [...this.records]) {
      if (attempt.outcome)
        // Dispatch stopped between saving an outcome and releasing its hold.
        this.release(runnerId, attempt.id, holdOutcome(attempt.outcome));
      else if (
        attempt.phase !== "cancelling" &&
        attempt.phase !== "resuming" &&
        !this.isOwnBuild(attempt.target)
      )
        // Never offer or confirm another Dispatch build's target. Without a
        // confirmation the runner's updater restores its previous binary.
        await this.record(
          runnerId,
          this.cancelling(attempt, "dispatch_changed")
        );
    }
    if (this.closed) return;
    this.started = true;
    this.nextAutomaticAt = this.now() + UPDATE_TIMING.automaticSettleMs;
    this.markStarted();
    for (const runnerId of new Set([
      ...this.records.keys(),
      ...this.options.service.connectedRunnerIds(),
    ]))
      this.background(runnerId, () => this.reconnected(runnerId));
    if (
      this.options.service
        .connectedRunnerIds()
        .some((id) => this.options.service.selfUpdate(id)?.updateRequired)
    )
      void this.scheduleAutomatic();
    this.timer = setInterval(() => void this.tick(), UPDATE_TIMING.tickMs);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.markStarted();
  }

  /**
   * Start one attempt. Simultaneous requests for a runner share it. With
   * `hold`, answer once the request is accepted: the offer follows when the
   * build is ready, and the view shows `preparing` until then.
   */
  request(
    runnerId: string,
    action: RunnerUpdateAction | "force",
    options?: { hold?: boolean }
  ): Promise<{ attemptId: string }> {
    // A force never shares a plain update's attempt, nor the other way.
    const key = action === "force" ? `${runnerId}/force` : runnerId;
    let begun = this.requests.get(key);
    if (!begun) {
      const started = this.begin(runnerId, action);
      begun = started;
      this.requests.set(key, started);
      const forget = () => {
        if (this.requests.get(key) === started) this.requests.delete(key);
      };
      started.then(({ opened }) => opened).then(forget, forget);
    }
    return options?.hold
      ? begun.then(({ attemptId }) => ({ attemptId }))
      : begun.then(({ opened }) => opened);
  }

  /**
   * Update now: start a forced update, or stop waiting in a drain. Only an
   * operator's request gets here.
   */
  async forceUpdate(
    runnerId: string,
    attemptId?: string,
    options?: { hold?: boolean }
  ) {
    if (!this.options.service.isRegistered(runnerId))
      throw new RunnerUpdateIneligible("not_found");
    if (!this.started) throw new RunnerUpdateIneligible("not_ready");
    const asked = this.active(runnerId);
    if (!asked && !attemptId) return this.request(runnerId, "force", options);
    const valid = (attempt: Attempt | undefined): attempt is Attempt =>
      attempt !== undefined &&
      attempt.id === (attemptId ?? asked?.id) &&
      // The second is a repeat of the same click.
      (attempt.phase === "draining" || attempt.phase === "interrupting");
    const refuse = () =>
      attemptId
        ? new RunnerUpdateIneligible("stale_drain")
        : new RunnerUpdateIneligible("update_in_progress", asked?.id);
    if (!valid(asked)) throw refuse();
    this.endingDrains.add(asked.id);
    try {
      return await this.enqueue(runnerId, async () => {
        const attempt = this.active(runnerId);
        if (!valid(attempt)) throw refuse();
        if (!attempt.force) {
          await this.save({
            ...this.records.get(runnerId),
            runnerId,
            attempt: this.interrupting({ ...attempt, automatic: undefined }),
          });
          this.options.logger.info(
            { runnerId, attemptId: attempt.id },
            "runner update forced"
          );
        }
        return { attemptId: attempt.id };
      });
    } finally {
      this.endingDrains.delete(asked.id);
    }
  }

  async cancelDrain(runnerId: string, attemptId: string) {
    if (!this.options.service.isRegistered(runnerId))
      throw new RunnerUpdateIneligible("not_found");
    if (!this.started) throw new RunnerUpdateIneligible("not_ready");
    const valid = (attempt: Attempt | undefined): attempt is Attempt =>
      attempt?.id === attemptId && attempt.phase === "draining";
    if (!valid(this.active(runnerId)))
      throw new RunnerUpdateIneligible("stale_drain");
    this.endingDrains.add(attemptId);
    try {
      return await this.enqueue(runnerId, async () => {
        const attempt = this.active(runnerId);
        if (!valid(attempt)) throw new RunnerUpdateIneligible("stale_drain");
        // The incompatible fence was released before the waiting phase.
        await this.finish(runnerId, attempt, {
          state: "deferred",
          reason: attempt.automatic
            ? "automatic_drain_cancelled"
            : "drain_cancelled",
        });
        return { attemptId };
      });
    } finally {
      this.endingDrains.delete(attemptId);
    }
  }

  async setAutomatic(runnerId: string, automatic: boolean): Promise<void> {
    if (!this.started) throw new RunnerUpdateIneligible("not_ready");
    return this.enqueue(runnerId, async () => {
      await this.options.service.setAutomaticUpdates(runnerId, automatic);
      this.checkAutomaticAfter.delete(runnerId);
      const attempt = this.active(runnerId);
      if (attempt && !automatic) await this.recheckAutomatic(runnerId, attempt);
    });
  }

  view(
    runnerId: string,
    offlineBuild?: Pick<RunnerHealth, "version" | "revision">
  ): RunnerUpdateView | undefined {
    const { service, agents, artifacts, build } = this.options;
    const artifactSource = artifacts();
    const record = this.records.get(runnerId);
    const advert = service.selfUpdate(runnerId)?.advert;
    const attempt = this.active(runnerId);
    if (attempt)
      return {
        attempt: {
          id: attempt.id,
          phase: attempt.phase,
          ...(attempt.phase === "draining" && {
            agents:
              this.waiting.get(runnerId) ??
              attempt.drain!.waiting ??
              attempt.drain!.retainedIds.length,
          }),
          ...(attempt.phase === "interrupting" && {
            agents: this.waiting.get(runnerId) ?? attempt.drain!.waiting,
          }),
          ...(attempt.phase === "resuming" && {
            agents: attempt.drain!.agents.length,
          }),
          ...(attempt.target && { version: attempt.target.version }),
          ...(this.options.holds.current(runnerId)?.attemptId ===
            attempt.id && { held: true }),
        },
      };
    const preparing = this.preparing.get(runnerId);
    if (preparing)
      return {
        attempt: {
          id: preparing.id,
          phase: "preparing",
          version: build.version,
        },
      };

    const view: RunnerUpdateView = {};
    const last = record?.attempt;
    if (
      last?.outcome &&
      last.outcome.state !== "needs_idle" &&
      this.showsResult(last, last.outcome, advert, offlineBuild)
    )
      view.result = {
        ...last.outcome,
        ...(last.target && { version: last.target.version }),
        ...(last.outcome.state === "deferred" &&
          // The floor would refuse an operator's Update as well.
          last.outcome.reason !== "downgrade" &&
          this.skipsBuild(runnerId) && { automaticSkipped: true }),
      };
    if (
      advert &&
      build.revision &&
      !advert.pendingAttemptId &&
      artifactSource?.updateEnabled &&
      !artifactSource.updateUnavailable?.(advert.arch) &&
      versionOrder(build.version, advert.version) === 1
    )
      view.available = {
        version: build.version,
        action: this.suppressed(runnerId) ? "retry" : "update",
      };
    // Newer than any saved result, and moot once the runner has this build.
    // Not gated on `available`: a failed preparation itself hides that.
    const failure = this.preparationFailures.get(runnerId);
    if (
      failure &&
      failure.version === build.version &&
      build.revision &&
      artifactSource?.updateEnabled &&
      advert &&
      !advert.pendingAttemptId &&
      versionOrder(build.version, advert.version) === 1
    )
      view.result = {
        state: "deferred",
        reason: failure.reason,
        version: failure.version,
      };
    // The existing result vocabulary explains rollback skew without offering
    // a downgrade. Admission still reports online/updateRequired independently.
    if (
      !view.result &&
      service.selfUpdate(runnerId)?.updateRequired &&
      advert &&
      versionOrder(build.version, advert.version) === -1
    )
      view.result = { state: "deferred", reason: "runner_newer" };
    const oldBuild = agents.runnerHostRecycleProgress(runnerId)?.oldBuild;
    if (oldBuild) view.previousBuildAgents = oldBuild;
    return Object.keys(view).length ? view : undefined;
  }

  /** One pass over the live attempts: evidence, then deadlines. */
  async tick(): Promise<void> {
    if (!this.started || this.closed) return;
    await Promise.all([
      this.scheduleAutomatic(),
      ...[...this.records.keys()].map(async (runnerId) => {
        const attempt = this.active(runnerId);
        if (!attempt) return;
        // Beside the pass, which can spend minutes on one launch.
        if (attempt.phase === "resuming")
          await this.dropEndedResumes(runnerId, attempt);
        if (this.ticking.has(runnerId)) return;
        this.ticking.add(runnerId);
        try {
          await this.enqueue(runnerId, () => this.advance(runnerId));
        } catch (error) {
          this.options.logger.error(
            { err: error, runnerId },
            "runner update check failed"
          );
        } finally {
          this.ticking.delete(runnerId);
        }
      }),
    ]);
  }

  private async scheduleAutomatic(): Promise<void> {
    const now = this.now();
    if (
      !this.started ||
      this.closed ||
      this.schedulingAutomatic ||
      [...this.records.values()].some(
        ({ attempt }) => attempt.automatic && !attempt.outcome
      )
    )
      return;
    this.schedulingAutomatic = true;
    try {
      for (const runnerId of this.options.service.connectedRunnerIds()) {
        if (
          now < this.nextAutomaticAt &&
          !this.options.service.selfUpdate(runnerId)?.updateRequired
        )
          continue;
        if (
          this.requests.has(runnerId) ||
          this.preparing.has(runnerId) ||
          this.active(runnerId)
        )
          continue;
        if (now < (this.checkAutomaticAfter.get(runnerId) ?? 0)) continue;
        try {
          const live = this.eligible(runnerId, "automatic");
          // Waiting for a running turn is not an update failure. Do it before
          // creating an attempt, hold, fence or bounded attach deadline.
          if (
            live.updateRequired &&
            !(await this.options.service.updateIdle(runnerId, live.epoch))
          )
            continue;
          await (
            await this.begin(runnerId, "automatic")
          ).opened;
          this.nextAutomaticAt = this.now() + UPDATE_TIMING.automaticSpacingMs;
          return;
        } catch (error) {
          if (!(error instanceof RunnerUpdateIneligible))
            this.options.logger.warn(
              { err: error, runnerId },
              "Automatic runner offer failed"
            );
          // Avoid repeatedly preparing an unavailable artifact. A ready event
          // or policy change resets this check for just the affected runner.
          this.checkAutomaticAfter.set(
            runnerId,
            now + UPDATE_TIMING.automaticSpacingMs
          );
        }
      }
    } finally {
      this.schedulingAutomatic = false;
    }
  }

  /** Compatibility recovery is mandatory; ordinary updates retain the preference. */
  private automaticAllowed(runnerId: string): boolean {
    return Boolean(
      this.options.service.selfUpdate(runnerId)?.updateRequired ||
      this.options.service.automaticUpdates(runnerId)
    );
  }

  /** Before activation, abandon automatic work that is no longer wanted. */
  private async recheckAutomatic(
    runnerId: string,
    attempt: Attempt
  ): Promise<boolean> {
    if (
      !attempt.automatic ||
      attempt.activated ||
      attempt.phase === "cancelling" ||
      attempt.phase === "resuming"
    )
      return true;
    const reason = !this.isOwnBuild(attempt.target)
      ? "dispatch_changed"
      : !this.automaticAllowed(runnerId)
        ? "automatic_disabled"
        : undefined;
    if (!reason) return true;
    // A waiting drain has no fence. Release it even if the runner is offline.
    if (attempt.phase === "draining")
      await this.finish(runnerId, attempt, { state: "deferred", reason });
    else await this.cancel(runnerId, attempt, reason);
    return false;
  }

  // --- Requests ---

  /**
   * Accept a request: refuse what can be refused now, then ready the build
   * and send the offer once every file the runner fetches can be served.
   */
  private async begin(
    runnerId: string,
    action: RunnerUpdateAction | "force" | "automatic"
  ): Promise<Begun> {
    const { service, artifacts } = this.options;
    if (!service.isRegistered(runnerId))
      throw new RunnerUpdateIneligible("not_found");
    if (!this.started) throw new RunnerUpdateIneligible("not_ready");
    // An operator's Update looks at a failing gh again, so a fixed one
    // counts at once rather than at the next timed check.
    if (action !== "automatic") await artifacts()?.recheckDownloads?.();
    const preparing = this.preparing.get(runnerId);
    if (preparing)
      throw new RunnerUpdateIneligible("update_in_progress", preparing.id);
    const { arch } = this.eligible(runnerId, action).advert;
    const attemptId = randomUUID();
    this.preparing.set(runnerId, { id: attemptId });
    if (action !== "automatic") this.preparationFailures.delete(runnerId);
    const opened = this.prepare(runnerId, arch, action)
      .then((manifest) =>
        this.open(runnerId, action, attemptId, arch, manifest)
      )
      .finally(() => {
        if (this.preparing.get(runnerId)?.id === attemptId)
          this.preparing.delete(runnerId);
      })
      // A saved attempt publishes itself. Without one, the view still changed.
      .catch((error: unknown) => {
        this.notStarted(runnerId, action, attemptId, error);
        this.options.changed?.();
        throw error;
      });
    // A held request's caller has already been answered.
    opened.catch(() => {});
    return { attemptId, opened };
  }

  /**
   * A held request has already been answered, so say why it ended without
   * an attempt: in the log, and for an operator on the runner's row.
   */
  private notStarted(
    runnerId: string,
    action: RunnerUpdateAction | "force" | "automatic",
    attemptId: string,
    error: unknown
  ) {
    const code =
      error instanceof RunnerUpdateIneligible ? error.code : undefined;
    this.options.logger.warn(
      { err: error, runnerId, action, attemptId },
      "runner update could not be started"
    );
    if (
      action === "automatic" ||
      this.preparationFailures.has(runnerId) ||
      this.records.get(runnerId)?.attempt.id === attemptId
    )
      return;
    this.preparationFailures.set(runnerId, {
      reason: RUNNER_UPDATE_PREPARATION_REASONS.find((known) => known === code)
        ? (code as RunnerUpdatePreparationReason)
        : code
          ? // Refused once ready, such as a runner that went offline.
            "interrupted"
          : "preparation_failed",
      version: this.options.build.version,
    });
  }

  /** The signed build, once every file a runner downloads for it is ready. */
  private async prepare(
    runnerId: string,
    arch: RunnerArch,
    action: RunnerUpdateAction | "force" | "automatic"
  ): Promise<{ sha256: string; version: string }> {
    const { artifacts, logger } = this.options;
    const fail = (reason: RunnerUpdatePreparationReason) => {
      if (action !== "automatic") {
        this.preparationFailures.set(runnerId, {
          reason,
          version: this.options.build.version,
        });
      }
      return new RunnerUpdateIneligible(reason);
    };
    const source = artifacts()!;
    let manifest: { sha256: string; version: string };
    try {
      ({ manifest } = await source.getUpdate(arch));
    } catch (error) {
      logger.warn(
        { err: error, runnerId, arch },
        "no signed runner update build"
      );
      throw fail(downloadRefusal(error, artifacts()));
    }
    try {
      await source.prepareUpdate?.(arch);
    } catch (error) {
      logger.warn(
        { err: error, runnerId, arch },
        "runner update build could not be prepared"
      );
      throw fail("preparation_failed");
    }
    return manifest;
  }

  /** Ready runners waiting for this build, before anyone selects Update. */
  private warm(runnerId: string) {
    const { artifacts, build, logger, service } = this.options;
    const advert = service.selfUpdate(runnerId)?.advert;
    const source = artifacts();
    if (
      !advert ||
      !build.revision ||
      !source?.prepareUpdate ||
      !source.updateEnabled ||
      source.updateUnavailable?.(advert.arch) ||
      versionOrder(build.version, advert.version) !== 1
    )
      return;
    source
      .prepareUpdate(advert.arch)
      .catch((error: unknown) =>
        logger.warn(
          { err: error, runnerId, arch: advert.arch },
          "runner update build could not be prepared ahead"
        )
      );
  }

  private async open(
    runnerId: string,
    action: RunnerUpdateAction | "force" | "automatic",
    attemptId: string,
    arch: RunnerArch,
    manifest: { sha256: string; version: string }
  ): Promise<{ attemptId: string }> {
    const { agents, build, logger } = this.options;
    const { sha256, version: signedVersion } = manifest;
    const target: RunnerUpdateTarget = {
      version: build.version,
      os: "linux",
      arch,
      sha256,
      revision: build.revision!,
    };
    // A restart already past host shutdown must finish before the attempt
    // starts, or it could meet the hold at `ready` with its agent down.
    this.opening.add(runnerId);
    try {
      await agents.settleRunnerHostRecycling(runnerId);
      return await this.enqueue(runnerId, async () => {
        const { advert, epoch } = this.eligible(runnerId, action);
        if (
          action === "automatic" &&
          (!this.isOwnBuild(target) || signedVersion !== build.version)
        )
          throw new RunnerUpdateIneligible("no_artifact");
        const attempt: Attempt = {
          id: attemptId,
          ...(action === "automatic" && { automatic: true }),
          target,
          retry: action === "retry",
          ...(action === "force" && { force: true }),
          phase: "staging",
          deadline: this.now() + UPDATE_TIMING.stagingMs,
        };
        const record = this.records.get(runnerId);
        await this.save({
          ...record,
          runnerId,
          attempt,
          // Automatic retries of a build share a count. An operator resets it.
          automaticBlocked:
            action === "automatic" && this.isOwnBuild(record?.automaticBlocked)
              ? record?.automaticBlocked
              : undefined,
        });
        this.preparationFailures.delete(runnerId);
        this.resumed.set(runnerId, epoch);
        this.forgetTrial(runnerId);
        logger.info(
          { runnerId, attemptId: attempt.id, target, action },
          "runner update requested"
        );
        this.sendOffer(runnerId, attempt, advert, epoch);
        return { attemptId: attempt.id };
      });
    } finally {
      this.opening.delete(runnerId);
      this.resumeRecycling(runnerId);
    }
  }

  private eligible(
    runnerId: string,
    action: RunnerUpdateAction | "force" | "automatic"
  ) {
    const { service, artifacts, build } = this.options;
    const refuse = (code: IneligibleCode, attemptId?: string) =>
      new RunnerUpdateIneligible(code, attemptId);
    const blocked = this.records.get(runnerId)?.automaticBlocked;
    if (
      action === "automatic" &&
      (!this.automaticAllowed(runnerId) ||
        (blocked &&
          this.isOwnBuild(blocked) &&
          (blocked.retryAt === undefined || this.now() < blocked.retryAt)))
    )
      throw refuse("not_ready");
    const running = this.active(runnerId);
    if (running) throw refuse("update_in_progress", running.id);
    if (service.connectionEpoch(runnerId) === undefined)
      throw refuse("offline");
    const live = service.selfUpdate(runnerId);
    if (!live) throw refuse("unsupported");
    const { advert } = live;
    if (advert.pendingAttemptId)
      throw refuse("update_in_progress", advert.pendingAttemptId);
    const artifactSource = artifacts();
    if (artifactSource?.downloadsUnverifiable?.())
      throw refuse("downloads_unverifiable");
    if (
      !build.revision ||
      !artifactSource?.updateEnabled ||
      (action === "automatic" &&
        artifactSource.updateUnavailable?.(advert.arch))
    )
      throw refuse("no_artifact");
    const order = versionOrder(build.version, advert.version);
    if (order === undefined) throw refuse("unsupported");
    if (order < 0) throw refuse("runner_newer");
    if (order === 0)
      throw refuse(
        advert.revision === build.revision ? "up_to_date" : "same_version"
      );
    if (action !== "retry" && this.suppressed(runnerId))
      throw refuse("needs_retry");
    return live;
  }

  // --- Connections ---

  private async reconnected(runnerId: string): Promise<void> {
    const { service, agents, holds } = this.options;
    const epoch = service.connectionEpoch(runnerId);
    if (epoch === undefined) {
      if (!service.isRegistered(runnerId))
        agents.stopRunnerHostRecycling(runnerId);
      return;
    }
    if (this.resumed.get(runnerId) === epoch) return;
    this.resumed.set(runnerId, epoch);
    this.checkAutomaticAfter.delete(runnerId);
    this.forgetTrial(runnerId);
    if (!this.active(runnerId)) this.warm(runnerId);
    const advert = service.selfUpdate(runnerId)?.advert;
    const pending = advert?.pendingAttemptId;
    let attempt = this.active(runnerId);
    if (attempt && !(await this.recheckAutomatic(runnerId, attempt))) return;

    if (attempt?.phase === "resuming") {
      if (pending && pending !== attempt.id)
        this.sendCancel(runnerId, { ...attempt, id: pending }, epoch);
      return this.advance(runnerId);
    }
    if (
      (attempt?.phase === "draining" || attempt?.phase === "interrupting") &&
      !pending
    )
      return this.advance(runnerId);
    if (attempt && !advert) {
      await this.finish(runnerId, attempt, {
        state: "deferred",
        reason: "unsupported",
      });
      return;
    }
    if (attempt && pending && pending !== attempt.id) {
      await this.finish(runnerId, attempt, {
        state: "deferred",
        reason: "interrupted",
      });
      attempt = this.active(runnerId);
      // Adopting would replace the receipt. The other fence only needs to go.
      if (attempt?.phase === "resuming")
        return this.sendCancel(runnerId, { ...attempt, id: pending }, epoch);
    }
    if (!attempt) {
      if (pending) return this.adopt(runnerId, pending, epoch);
      const stray = holds.current(runnerId);
      if (stray) this.release(runnerId, stray.attemptId, "fence_released");
      this.resumeRecycling(runnerId);
      return;
    }

    // Nothing waits on an attempt the runner is not fenced for and was not
    // asked to fence.
    if (
      pending ||
      attempt.phase === "settling" ||
      attempt.activated ||
      attempt.drain
    ) {
      if (!(await this.holdOrCancel(runnerId, attempt))) return;
    } else {
      this.releaseOther(runnerId, attempt.id);
    }
    switch (attempt.phase) {
      case "draining":
      case "interrupting":
        // An earlier fence might still be unwinding on this connection.
        await this.cancel(runnerId, attempt, "interrupted");
        return;
      case "cancelling":
        return this.sendCancel(runnerId, attempt, epoch);
      case "staging":
      case "settling":
        if (attempt.retained) {
          // A new connection needs a fresh `fence_ready`.
          attempt = { ...attempt, retained: undefined };
          await this.record(runnerId, attempt);
        }
        if (
          !pending &&
          advert!.installedSha256 !== attempt.target!.sha256 &&
          versionOrder(attempt.target!.version, advert!.version) !== 1
        )
          return this.cancel(runnerId, attempt, "runner_newer");
        return this.sendOffer(runnerId, attempt, advert!, epoch);
      case "switching":
      case "confirming":
        // A fenced runner answers a repeated offer with where it is. One
        // without a fence has ended: a cancel only replays its outcome,
        // while an offer would start staging again.
        if (pending) this.sendOffer(runnerId, attempt, advert!, epoch);
        else this.sendCancel(runnerId, attempt, epoch);
    }
  }

  /** The runner is fenced for an attempt this Dispatch is not running. */
  private async adopt(runnerId: string, id: string, epoch: number) {
    const record = this.records.get(runnerId);
    const known = record?.attempt.id === id ? record.attempt : undefined;
    const activated = known ? known.activated : true;
    const attempt: Attempt = {
      id,
      ...(known?.target && { target: known.target }),
      retry: false,
      phase: "cancelling",
      deadline: this.now() + UPDATE_TIMING.rollbackMs,
      ...(activated && { activated }),
      reason: known?.outcome?.reason ?? "interrupted",
    };
    await this.record(runnerId, attempt);
    try {
      await this.holdFor(runnerId, id);
    } catch (error) {
      this.options.logger.error(
        { err: error, runnerId },
        "could not hold a runner for its pending update"
      );
    }
    this.sendCancel(runnerId, attempt, epoch);
  }

  // --- Statuses ---

  private async received({ runnerId, epoch, status }: RunnerUpdateEvent) {
    const live = this.options.service.selfUpdate(runnerId);
    if (live?.epoch !== epoch) return;
    const attempt = this.records.get(runnerId)?.attempt;
    if (attempt?.id !== status.attemptId || attempt.phase === "resuming")
      return;
    const ended = endsUpdateAttempt(status);
    const { target, outcome } = attempt;
    if (!outcome && !ended && !(await this.recheckAutomatic(runnerId, attempt)))
      return;

    if (status.phase === "confirmed") {
      if (
        target &&
        (status.installed.sha256 !== target.sha256 ||
          status.installed.revision !== target.revision)
      )
        return;
      if (outcome?.state === "updated") return;
      return this.finish(
        runnerId,
        {
          ...attempt,
          target: target ?? {
            ...status.installed,
            os: "linux",
            arch: live.advert.arch,
          },
        },
        { state: "updated" }
      );
    }
    if (outcome) {
      // Dispatch may have given up before the runner's last word.
      if (
        !ended ||
        outcome.state === "updated" ||
        outcome.state === "rolled_back" ||
        (status.phase === "deferred" && outcome.reason !== "no_response")
      )
        return;
    } else if (!ended) {
      return this.progressed(runnerId, attempt, live.advert, epoch, status);
    }

    if (status.fenceCleared && !outcome && attempt.phase === "staging")
      return this.sendOffer(runnerId, attempt, live.advert, epoch);
    if (
      status.phase === "deferred" &&
      (status.reason === "incompatible_handoff" || status.requiresQuiescence) &&
      (attempt.phase === "staging" || attempt.phase === "settling") &&
      !attempt.drain
    ) {
      const hold = await this.options.holds.begin(runnerId, attempt.id, {
        boundMs: DRAIN_HOLD_BOUND_MS,
        draining: true,
      });
      const retainedIds = [
        ...new Set(status.retained?.map((host) => host.sessionId)),
      ];
      const waiting: Attempt = {
        ...attempt,
        phase: "draining",
        retained: undefined,
        deadline: Date.parse(hold.beganAt) + DRAIN_WAIT_MS,
        drain: { retainedIds, agents: [] },
      };
      if (!(await this.step(runnerId, attempt, waiting))) return;
      return this.advance(runnerId);
    }
    if (
      (attempt.phase === "draining" || attempt.phase === "interrupting") &&
      status.phase === "deferred" &&
      status.reason === "incompatible_handoff"
    )
      return;
    // The runner's reason wins, unless it only echoes Dispatch's own cancel.
    const reason: RunnerUpdateResultReason =
      attempt.reason &&
      (!status.reason ||
        status.reason === "cancelled" ||
        status.reason === "reattach_failed")
        ? attempt.reason
        : status.downloadFailed
          ? "download_failed"
          : // A progress reason cannot explain an ending.
            (RUNNER_UPDATE_RESULT_REASONS.find(
              (known) => known === status.reason
            ) ?? "cancelled");
    return this.finish(runnerId, attempt, {
      state: status.phase === "rolled_back" ? "rolled_back" : "deferred",
      reason,
      ...(status.floorVersion && { floorVersion: status.floorVersion }),
    });
  }

  private async progressed(
    runnerId: string,
    attempt: Attempt,
    advert: SelfUpdateAdvert,
    epoch: number,
    status: RunnerUpdateEvent["status"]
  ): Promise<void> {
    const { phase, target } = attempt;
    if (
      phase === "cancelling" ||
      phase === "draining" ||
      phase === "interrupting" ||
      !target
    )
      return;
    const { service } = this.options;

    if (status.phase === "activating") {
      if (phase !== "switching" && phase !== "confirming")
        return this.cancel(runnerId, attempt, "interrupted");
      if (status.reason !== "trial") return;
      const isTarget = (build: {
        version: string;
        revision: string;
        sha256: string;
      }) =>
        build.version === target.version &&
        build.revision === target.revision &&
        build.sha256 === target.sha256;
      if (
        !isTarget(status.installed) ||
        !isTarget({ ...advert, sha256: advert.installedSha256 }) ||
        !sameSessions(status.retained, attempt.retained)
      )
        return this.cancel(runnerId, attempt, "identity_mismatch");
      if (phase === "switching")
        await this.record(runnerId, {
          ...attempt,
          phase: "confirming",
          confirmBy: this.now() + UPDATE_TIMING.confirmingMs,
        });
      this.trials.set(runnerId, epoch);
      return this.advance(runnerId);
    }

    switch (status.reason) {
      case "ready": {
        if (attempt.retained) return;
        if (phase === "staging" && attempt.force && !attempt.automatic)
          return this.startInterrupting(runnerId, attempt);
        if (phase === "staging") {
          const settling: Attempt = {
            ...attempt,
            phase: "settling",
            deadline: this.now() + UPDATE_TIMING.settlingMs,
          };
          if (!(await this.step(runnerId, attempt, settling))) return;
        } else if (phase !== "settling") return;
        // Staged: work waits from here, before anything can be refused.
        if (!(await this.holdOrCancel(runnerId, attempt))) return;
        this.send(runnerId, () =>
          service.fenceUpdate(runnerId, attempt.id, !attempt.drain, epoch)
        );
        return;
      }
      case "fence_ready": {
        if (phase === "switching") {
          if (!sameSessions(status.retained, attempt.retained))
            return this.cancel(runnerId, attempt, "identity_mismatch");
          this.send(runnerId, () =>
            service.activateUpdate(runnerId, attempt.id, epoch)
          );
          return;
        }
        if (phase !== "settling") return;
        if (!status.retained || (attempt.drain && status.retained.length))
          return this.cancel(runnerId, attempt, "interrupted");
        const fenced: Attempt = {
          ...attempt,
          retained: status.retained,
          deadline: Math.min(
            attempt.deadline,
            this.now() + UPDATE_TIMING.attachMs
          ),
        };
        if (!(await this.step(runnerId, attempt, fenced))) return;
        return this.advance(runnerId);
      }
    }
  }

  // --- Evidence and deadlines ---

  private async advance(runnerId: string): Promise<void> {
    const attempt = this.active(runnerId);
    if (!attempt) return;
    const { service } = this.options;
    if (!(await this.recheckAutomatic(runnerId, attempt))) return;
    if (attempt.phase === "resuming")
      return this.resumeDrain(runnerId, attempt);
    if (!service.isRegistered(runnerId))
      return this.finish(runnerId, attempt, {
        state: "deferred",
        reason: "revoked",
      });
    const now = this.now();
    const live = service.selfUpdate(runnerId);
    const { phase } = attempt;
    if (
      (phase === "draining" || phase === "interrupting") &&
      this.options.holds.current(runnerId)?.attemptId !== attempt.id
    )
      // Whatever the clock says, nobody waited this out.
      return this.finish(runnerId, attempt, {
        state: "deferred",
        reason: "hold_lost",
      });
    if (phase === "draining") {
      if (now >= attempt.deadline)
        return this.finish(runnerId, attempt, {
          state: "deferred",
          reason: "drain_timeout",
        });
      if (live) await this.drain(runnerId, attempt, live.advert, live.epoch);
      return;
    }
    if (phase === "interrupting") {
      if (now >= attempt.deadline)
        return this.finish(runnerId, attempt, {
          state: "deferred",
          reason: "force_timeout",
        });
      if (live)
        await this.interrupt(runnerId, attempt, live.advert, live.epoch);
      return;
    }
    if (now >= attempt.deadline) {
      if (phase === "cancelling" || !live)
        return this.finish(runnerId, attempt, {
          state: "deferred",
          reason:
            attempt.activated || !attempt.reason
              ? "no_response"
              : attempt.reason,
        });
      return this.cancel(runnerId, attempt, timeoutReason(attempt));
    }
    if (!live) return;
    const { epoch } = live;

    if (phase === "settling" && attempt.retained) {
      if (!this.allAttached(runnerId, attempt.retained, epoch)) return;
      // The hold and update-only admission already prevent new prompts. Wait
      // for existing turns, preserving parked sessions and their replay proof.
      if (
        attempt.automatic &&
        live.updateRequired &&
        !(await service.updateIdle(runnerId, epoch))
      )
        return;
      const switching: Attempt = {
        ...attempt,
        phase: "switching",
        activated: true,
        deadline: now + UPDATE_TIMING.switchingMs,
      };
      if (!(await this.step(runnerId, attempt, switching))) return;
      this.send(runnerId, () =>
        service.activateUpdate(runnerId, attempt.id, epoch)
      );
      return;
    }
    if (phase !== "confirming") return;
    if (attempt.confirmBy !== undefined && now >= attempt.confirmBy)
      return this.cancel(
        runnerId,
        attempt,
        this.confirms.has(runnerId) ? "confirm_timeout" : "reattach_failed"
      );
    if (this.trials.get(runnerId) !== epoch) return;
    if (!this.allAttached(runnerId, attempt.retained!, epoch)) return;
    const last = this.confirms.get(runnerId);
    if (last !== undefined && now - last < UPDATE_TIMING.confirmRetryMs) return;
    this.confirms.set(runnerId, now);
    const { revision, sha256 } = attempt.target!;
    this.send(runnerId, () =>
      service.confirmUpdate(runnerId, attempt.id, { revision, sha256 }, epoch)
    );
  }

  private async drain(
    runnerId: string,
    attempt: Attempt,
    advert: SelfUpdateAdvert,
    epoch: number
  ) {
    const { agents } = this.options;
    const ended = await this.endedResumes(attempt);
    if (ended.size) {
      attempt = withoutResumes(attempt, ended);
      await this.save({ ...this.records.get(runnerId), runnerId, attempt });
    }
    const drain = attempt.drain!;
    const mayStop = () =>
      !this.closed &&
      !this.endingDrains.has(attempt.id) &&
      this.now() < attempt.deadline &&
      this.options.service.connectionEpoch(runnerId) === epoch &&
      this.options.holds.current(runnerId)?.attemptId === attempt.id;
    let probe = this.probes.get(runnerId);
    const now = this.now();
    if (
      probe?.epoch !== epoch ||
      now - probe.at >= UPDATE_TIMING.drainProbeMs
    ) {
      probe = { epoch, at: now, answers: new Map() };
      this.probes.set(runnerId, probe);
    }
    const known = new Set(probe.answers.keys());
    const ask = () =>
      agents.runnerDrainHosts(runnerId, drain.retainedIds, probe);
    let hosts = await ask();
    if (!hosts.length && known.size) {
      // Only fresh answers end the wait.
      probe.answers.clear();
      known.clear();
      hosts = await ask();
    }
    if (!mayStop()) return;
    const waiting = new Set(hosts.map(({ id }) => id)).size;
    this.waiting.set(runnerId, waiting);
    if (waiting !== drain.waiting) {
      attempt = { ...attempt, drain: { ...drain, waiting } };
      await this.save({ ...this.records.get(runnerId), runnerId, attempt });
      if (!mayStop()) return;
    }
    if (!hosts.length) {
      const next: Attempt = {
        ...attempt,
        phase: "settling",
        deadline: this.now() + UPDATE_TIMING.settlingMs,
      };
      if (await this.step(runnerId, attempt, next))
        this.sendOffer(runnerId, next, advert, epoch);
      return;
    }
    for (const { id, host } of hosts) {
      if (!mayStop()) return;
      if (host?.attachedEpoch !== epoch) {
        // Attaching asks the runner too, so no more often than the probe.
        if (!known.has(id)) this.attach(runnerId, id);
        continue;
      }
      await agents.stopRunnerHostForDrain(
        runnerId,
        host,
        epoch,
        mayStop,
        async (entry) => {
          const current = this.active(runnerId)!;
          const drain = current.drain!;
          const next = {
            ...current,
            drain: {
              ...drain,
              agents: [
                ...drain.agents.filter(({ id }) => id !== entry.id),
                entry,
              ],
            },
          };
          // A failed write must never allow the host to shut down.
          await this.save({
            ...this.records.get(runnerId),
            runnerId,
            attempt: next,
          });
        }
      );
    }
  }

  /** Staged under force: work waits, then nothing waits on the agents. */
  private async startInterrupting(runnerId: string, attempt: Attempt) {
    try {
      this.releaseOther(runnerId, attempt.id);
      await this.options.holds.begin(runnerId, attempt.id, {
        boundMs: UPDATE_TIMING.interruptingMs + UPDATE_HOLD_BOUND_MS,
        draining: true,
      });
    } catch (error) {
      this.options.logger.error(
        { err: error, runnerId },
        "could not hold the runner for its forced update"
      );
      return this.cancel(runnerId, attempt, "state_unsaved");
    }
    if (!(await this.step(runnerId, attempt, this.interrupting(attempt))))
      return;
    return this.advance(runnerId);
  }

  private interrupting(attempt: Attempt): Attempt {
    const now = this.now();
    return {
      ...attempt,
      force: true,
      phase: "interrupting",
      retained: undefined,
      deadline: now + UPDATE_TIMING.interruptingMs,
      drain: {
        ...attempt.drain,
        retainedIds: attempt.drain?.retainedIds ?? [],
        // An agent started again since its stop gets a claim of its own.
        agents: attempt.drain?.agents.filter(({ ended }) => !ended) ?? [],
        force: { snapshotBy: now + UPDATE_TIMING.snapshotMs },
      },
    };
  }

  /**
   * One pass of a forced update, each step saved before the next acts:
   * receipt, interrupt and settle, receipt again, stop. A pass that fails
   * or loses its connection repeats from what was saved.
   */
  private async interrupt(
    runnerId: string,
    attempt: Attempt,
    advert: SelfUpdateAdvert,
    epoch: number
  ) {
    const { agents, service, holds, logger } = this.options;
    const sessions = agents.runnerForce;
    const current = () =>
      !this.closed &&
      service.connectionEpoch(runnerId) === epoch &&
      holds.current(runnerId)?.attemptId === attempt.id;
    const saveDrain = async (
      change: Partial<NonNullable<Attempt["drain"]>>
    ) => {
      attempt = { ...attempt, drain: { ...attempt.drain!, ...change } };
      await this.save({ ...this.records.get(runnerId), runnerId, attempt });
    };

    sessions.hold(runnerId);
    const hosts = await agents.runnerDrainHosts(
      runnerId,
      attempt.drain!.retainedIds
    );
    if (!current()) return;
    const waiting = new Set(hosts.map(({ id }) => id)).size;
    this.waiting.set(runnerId, waiting);
    if (waiting !== attempt.drain!.waiting) await saveDrain({ waiting });
    for (const { id, host } of hosts)
      if (host?.attachedEpoch !== epoch) this.attach(runnerId, id);

    const now = this.now();
    let force = attempt.drain!.force!;
    if (force.interruptBy === undefined) {
      const found = await sessions.snapshot(runnerId, hosts, {
        epoch,
        final: now >= force.snapshotBy,
      });
      if (!found || !current()) return;
      const ids = new Set(found.map(({ id }) => id));
      force = { ...force, interruptBy: now + UPDATE_TIMING.interruptMs };
      await saveDrain({
        force,
        agents: [
          ...attempt.drain!.agents.filter(({ id }) => !ids.has(id)),
          ...found,
        ],
      });
    }
    if (!current()) return;

    if (!hosts.length) {
      const next: Attempt = {
        ...attempt,
        phase: "settling",
        deadline: this.now() + UPDATE_TIMING.settlingMs,
      };
      if (await this.step(runnerId, attempt, next))
        this.sendOffer(runnerId, next, advert, epoch);
      return;
    }

    const saved = new Map(attempt.drain!.agents.map((e) => [e.id, e]));
    if (now < force.interruptBy!) {
      const settled = await Promise.all(
        hosts.map(({ id, host }) => {
          const entry = saved.get(id);
          if (!entry?.turns?.some((turn) => turn.seq !== undefined))
            return true;
          // A restart or reconnect replays first: only then is the turn known.
          return host?.attachedEpoch === epoch && sessions.interrupt(entry);
        })
      );
      if (settled.includes(false) || !current()) return;
    }

    const stops: string[] = [];
    for (const { id } of hosts) {
      const entry = await sessions.prepareStop(runnerId, id, saved.get(id));
      if (entry === "wait") continue;
      if (entry) saved.set(id, entry);
      else saved.delete(id);
      stops.push(id);
    }
    if (!stops.length || !current()) return;
    // A failed write must never allow a host to be stopped.
    await saveDrain({ agents: [...saved.values()] });
    if (!current()) return;
    await Promise.all(
      stops.map(async (id) => {
        try {
          const claim = await sessions.stop(runnerId, id);
          const entry = saved.get(id);
          if (claim && entry)
            saved.set(id, { ...entry, updatedAt: claim.updatedAt });
        } catch (error) {
          logger.warn(
            { err: error, runnerId, agentId: id },
            "could not stop a host for the runner update"
          );
        }
      })
    );
    await saveDrain({ agents: [...saved.values()] });
  }

  /**
   * One pass of recovery: one session resumed, and every continuation still
   * owed offered. Each agent's progress is saved, so a restart takes up
   * where this stopped. The hold opens once no entry is left, or at the
   * phase's deadline whether or not the runner can be reached.
   */
  private async resumeDrain(runnerId: string, attempt: Attempt) {
    const drain = attempt.drain!;
    const { agents, holds, service, logger } = this.options;
    if (this.now() >= attempt.deadline)
      return this.abandonResumes(runnerId, attempt);
    // A launch whose reply was lost waits for the runner as long as the hold
    // lasts, so the hold must not outlast the deadline.
    await holds.endBy(runnerId, attempt.id, attempt.deadline);
    if (drain.agents.length && service.isRegistered(runnerId)) {
      // A reconnect with an outstanding trial is not an installed build yet.
      const live = service.selfUpdate(runnerId);
      if (
        service.connectionEpoch(runnerId) === undefined ||
        live?.advert.pendingAttemptId
      )
        return;
      // An ended entry only waits for the next tick to drop it.
      const next = drain.agents.find((entry) => !entry.resumed && !entry.ended);
      if (next) await this.resumeAgent(runnerId, attempt.id, next);
      const interruptBy = drain.force?.interruptBy;
      await Promise.all(
        this.receipt(runnerId, attempt.id)
          .filter((entry) => entry.resumed && !entry.ended)
          .map(async (entry) => {
            try {
              const told = await agents.runnerForce.continue(
                runnerId,
                attempt.id,
                entry,
                {
                  settling:
                    interruptBy !== undefined && this.now() < interruptBy,
                  markSent: () => this.markSent(runnerId, attempt.id, entry.id),
                }
              );
              if (told === "done")
                await this.editReceipt(runnerId, attempt.id, (entries) =>
                  entries.filter(({ id }) => id !== entry.id)
                );
            } catch (error) {
              logger.warn(
                { err: error, runnerId, agentId: entry.id },
                "could not continue an interrupted agent"
              );
            }
          })
      );
      if (this.receipt(runnerId, attempt.id).length) return;
      attempt = this.active(runnerId)!;
    }
    return this.finish(runnerId, attempt, drain.result!);
  }

  /** Out of time: whatever is left is the ordinary reconciler's. */
  private async abandonResumes(runnerId: string, attempt: Attempt) {
    const { agents, logger } = this.options;
    const { agents: entries, result } = attempt.drain!;
    await Promise.all(
      entries
        .filter((entry) => !entry.resumed && !entry.ended)
        .map((entry) =>
          // Only a host known to be gone is a failed start.
          agents.abandonRunnerResume(runnerId, entry).catch(() => false)
        )
    );
    logger.warn(
      { runnerId, attemptId: attempt.id, agents: entries.length },
      "runner update resume reached its deadline"
    );
    return this.finish(runnerId, attempt, result!);
  }

  private async resumeAgent(
    runnerId: string,
    attemptId: string,
    entry: RunnerResumeAgent
  ) {
    const { agents, logger } = this.options;
    const { id } = entry;
    const edit = (change: (entry: RunnerResumeAgent) => RunnerResumeAgent[]) =>
      this.editReceipt(runnerId, attemptId, (entries) =>
        entries.flatMap((saved) => (saved.id === id ? change(saved) : [saved]))
      );
    try {
      const resumed = await agents.resumeRunnerDrainHost(
        runnerId,
        attemptId,
        entry,
        () =>
          this.editReceipt(runnerId, attemptId, (entries) => {
            if (!isOwed(entries, id))
              throw new Error("The resume is no longer owed.");
            return entries.map((saved) =>
              saved.id === id ? { ...saved, launching: true } : saved
            );
          })
      );
      await edit(({ failedAt: _, ...saved }) =>
        resumed && saved.turns?.length ? [{ ...saved, resumed: true }] : []
      );
    } catch (error) {
      logger.warn(
        { err: error, runnerId, agentId: id },
        "could not resume an agent after the runner update"
      );
      const failedAt = entry.failedAt ?? this.now();
      if (
        this.now() - failedAt >= UPDATE_TIMING.resumeRetryMs &&
        (await agents.abandonRunnerResume(runnerId, entry).catch(() => false))
      )
        return edit(() => []);
      // Behind the others, so one failure holds none of them back.
      await this.editReceipt(runnerId, attemptId, (entries) => [
        ...entries.filter((saved) => saved.id !== id),
        ...entries
          .filter((saved) => saved.id === id)
          .map((saved) => ({ ...saved, failedAt })),
      ]);
    }
  }

  /** Entries a stop, archive or delete ended: nothing to resume. */
  private async endedResumes(attempt: Attempt): Promise<Set<string>> {
    const ids = attempt.drain?.agents.map(({ id }) => id) ?? [];
    const ended = markedEnded(attempt);
    if (!ids.length) return ended;
    try {
      for (const id of await this.options.agents.endedRunnerResumes(ids))
        ended.add(id);
    } catch (error) {
      this.options.logger.warn(
        { err: error, attemptId: attempt.id },
        "could not check runner update resume entries"
      );
      // Resuming checks each one again.
    }
    return ended;
  }

  /**
   * A stop, archive or delete being processed. Saved beside the runner's
   * queue, which can spend minutes on one launch.
   */
  private async endResume(agentId: string) {
    for (const [runnerId, { attempt }] of [...this.records]) {
      if (!isOwed(this.receipt(runnerId, attempt.id), agentId)) continue;
      const ended = () => {
        const record = this.records.get(runnerId)!;
        return {
          ...record,
          attempt: withEnded(record.attempt, new Set([agentId])),
        };
      };
      try {
        await this.save(ended);
      } catch (error) {
        this.options.logger.error(
          { err: error, runnerId, agentId },
          "could not save an ended runner update resume"
        );
        // The stop goes ahead, and the next write saves this.
        this.records.set(runnerId, ended());
      }
    }
  }

  /** So the count of agents being resumed is only those still wanted. */
  private async dropEndedResumes(runnerId: string, attempt: Attempt) {
    const ended = await this.endedResumes(attempt);
    if (!ended.size) return;
    try {
      await this.editReceipt(runnerId, attempt.id, (entries) =>
        entries.filter(({ id }) => !ended.has(id))
      );
    } catch (error) {
      this.options.logger.warn(
        { err: error, runnerId },
        "could not drop ended runner update resume entries"
      );
    }
  }

  private receipt(runnerId: string, attemptId: string): RunnerResumeAgent[] {
    const attempt = this.active(runnerId);
    return attempt?.id === attemptId ? (attempt.drain?.agents ?? []) : [];
  }

  /** A delivery can outlast its pass, so this reads inside the write. */
  private editReceipt(
    runnerId: string,
    attemptId: string,
    change: (entries: RunnerResumeAgent[]) => RunnerResumeAgent[]
  ) {
    return this.save(() => {
      const attempt = this.active(runnerId);
      if (attempt?.id !== attemptId || attempt.phase !== "resuming")
        throw new Error("The runner update receipt has ended.");
      return {
        ...this.records.get(runnerId),
        runnerId,
        attempt: {
          ...attempt,
          drain: { ...attempt.drain!, agents: change(attempt.drain!.agents) },
        },
      };
    });
  }

  private markSent(runnerId: string, attemptId: string, id: string) {
    return this.editReceipt(runnerId, attemptId, (entries) => {
      if (!isOwed(entries, id))
        throw new Error("The continuation is no longer owed.");
      return entries.map((entry) =>
        entry.id === id ? { ...entry, continuationSent: true } : entry
      );
    });
  }

  /**
   * Proof is the host's own welcome and completed replay, for the recorded
   * instance, on an attach opened over this connection. A connected runner
   * or an open socket proves nothing.
   */
  private allAttached(
    runnerId: string,
    retained: RetainedSession[],
    epoch: number
  ): boolean {
    const { agents } = this.options;
    const missing = retained.filter(
      (session) => !agents.isRunnerSessionAttached(runnerId, session, epoch)
    );
    for (const { sessionId } of missing) this.attach(runnerId, sessionId);
    return missing.length === 0;
  }

  private attach(runnerId: string, sessionId: string) {
    const key = `${runnerId}/${sessionId}`;
    if (this.attaching.has(key)) return;
    this.attaching.add(key);
    void this.options.agents
      .attachRunnerSession(runnerId, sessionId)
      .catch((err: unknown) =>
        this.options.logger.warn(
          { err, runnerId, sessionId },
          "could not attach a retained runner session"
        )
      )
      .finally(() => this.attaching.delete(key));
  }

  // --- Ending an attempt ---

  private cancelling(
    attempt: Attempt,
    reason: RunnerUpdateResultReason
  ): Attempt {
    return {
      ...attempt,
      phase: "cancelling",
      reason,
      deadline: attempt.activated
        ? Math.max(attempt.deadline, this.now() + UPDATE_TIMING.rollbackMs)
        : this.now() + UPDATE_TIMING.cancelMs,
    };
  }

  /** Ends on the runner's answer, so the hold outlasts the fence. */
  private async cancel(
    runnerId: string,
    attempt: Attempt,
    reason: RunnerUpdateResultReason
  ) {
    const next = this.cancelling(attempt, reason);
    await this.record(runnerId, next);
    const epoch = this.options.service.connectionEpoch(runnerId);
    if (epoch !== undefined) this.sendCancel(runnerId, next, epoch);
  }

  private async finish(runnerId: string, attempt: Attempt, outcome: Outcome) {
    if (attempt.drain?.agents.length && attempt.phase !== "resuming") {
      const ended = await this.endedResumes(attempt);
      if (ended.size) attempt = withoutResumes(attempt, ended);
      const drain = attempt.drain!;
      if (drain.agents.length) {
        await this.record(runnerId, {
          ...attempt,
          phase: "resuming",
          deadline: this.now() + UPDATE_TIMING.resumingMs,
          drain: { ...drain, result: outcome },
        });
        return;
      }
    }
    this.waiting.delete(runnerId);
    this.probes.delete(runnerId);
    if (attempt.drain?.force) this.options.agents.runnerForce.release(runnerId);
    const { target } = attempt;
    let { confirmed, failed, automaticBlocked } =
      this.records.get(runnerId) ?? {};
    const { state, reason } = outcome;
    if (target && state === "deferred") {
      const { version, revision } = target;
      const effect = DEFERRAL[reason ?? "cancelled"] ?? "back_off";
      if (effect === "back_off")
        automaticBlocked = this.backOff(runnerId, attempt, target);
      else if (effect === "pause")
        automaticBlocked = { version, revision, attemptId: attempt.id };
      // The one deferral where the policy matters to a manual attempt: a
      // build that failed verification then needs an explicit Retry.
      if (
        reason === "verify_failed" &&
        !attempt.automatic &&
        this.options.service.automaticUpdates(runnerId)
      )
        failed = { version, revision };
    }
    if (outcome.state === "updated" && target) {
      confirmed = {
        attemptId: attempt.id,
        revision: target.revision,
        sha256: target.sha256,
      };
      failed = undefined;
      automaticBlocked = undefined;
    } else if (
      target &&
      (outcome.state === "rolled_back" || outcome.reason === "suppressed")
    ) {
      failed = { version: target.version, revision: target.revision };
    }
    await this.saveOrKeep({
      runnerId,
      attempt: { ...attempt, drain: undefined, outcome },
      ...(confirmed && { confirmed }),
      ...(failed && { failed }),
      ...(automaticBlocked && { automaticBlocked }),
    });
    this.forgetTrial(runnerId);
    this.options.logger.info(
      { runnerId, attemptId: attempt.id, outcome },
      "runner update ended"
    );
    this.release(runnerId, attempt.id, holdOutcome(outcome));
    this.resumeRecycling(runnerId);
  }

  /** The wait after this failure. Without a retry time, the build is paused. */
  private backOff(
    runnerId: string,
    attempt: Attempt,
    { version, revision }: RunnerUpdateTarget
  ): NonNullable<RunnerUpdateRecord["automaticBlocked"]> {
    const last = this.records.get(runnerId)?.automaticBlocked;
    // An attempt can end again on the runner's late word. It counts once.
    if (last?.attemptId === attempt.id) return last;
    const failures =
      last?.version === version && last.revision === revision
        ? (last.failures ?? 0) + 1
        : 1;
    const held =
      attempt.drain ||
      this.options.holds.current(runnerId)?.attemptId === attempt.id;
    const delay: number | undefined =
      UPDATE_TIMING.automaticRetryMs[held ? failures : failures - 1];
    return {
      version,
      revision,
      failures,
      attemptId: attempt.id,
      ...(delay !== undefined && { retryAt: this.now() + delay }),
    };
  }

  /**
   * The gate opens synchronously. Resuming held launches can take minutes,
   * so this runner's queue does not wait for them.
   */
  private release(
    runnerId: string,
    attemptId: string,
    outcome: RunnerHoldOutcome
  ) {
    this.options.holds
      .release(runnerId, attemptId, outcome)
      .catch((error: unknown) =>
        this.options.logger.error(
          { err: error, runnerId, attemptId },
          "could not release the runner update hold"
        )
      );
  }

  /** False when the hold could not be saved, which ends the attempt. */
  private async holdOrCancel(runnerId: string, attempt: Attempt) {
    try {
      await this.holdFor(runnerId, attempt.id);
      return true;
    } catch (error) {
      this.options.logger.error(
        { err: error, runnerId },
        "could not hold the runner for its update"
      );
      await this.cancel(runnerId, attempt, "state_unsaved");
      return false;
    }
  }

  private async holdFor(runnerId: string, attemptId: string) {
    this.releaseOther(runnerId, attemptId);
    if (this.active(runnerId)?.drain) {
      if (this.options.holds.current(runnerId)?.attemptId !== attemptId)
        throw new Error("The drain hold expired.");
      return;
    }
    await this.options.holds.begin(runnerId, attemptId, {
      boundMs: UPDATE_HOLD_BOUND_MS,
    });
  }

  private releaseOther(runnerId: string, attemptId: string) {
    const other = this.options.holds.current(runnerId);
    if (other && other.attemptId !== attemptId)
      this.release(runnerId, other.attemptId, "fence_released");
  }

  /** Move hosts to the last confirmed build while the runner still runs it. */
  private resumeRecycling(runnerId: string) {
    if (this.active(runnerId) || this.opening.has(runnerId)) {
      this.options.logger.info(
        {
          runnerId,
          reason: this.active(runnerId)
            ? "update_in_progress"
            : "update_request_opening",
        },
        "Runner host recycling deferred"
      );
      return;
    }
    const { service, agents } = this.options;
    const confirmed = this.records.get(runnerId)?.confirmed;
    const advert = service.selfUpdate(runnerId)?.advert;
    if (!confirmed || !advert) {
      this.options.logger.info(
        {
          runnerId,
          reason: !confirmed ? "no_confirmed_update" : "missing_update_advert",
        },
        "Runner host recycling deferred"
      );
      return;
    }
    if (
      advert.revision === confirmed.revision &&
      advert.installedSha256 === confirmed.sha256
    )
      agents.startRunnerHostRecycling({ runnerId, ...confirmed });
    else {
      this.options.logger.info(
        {
          runnerId,
          reason: "installed_build_mismatch",
          confirmedRevision: confirmed.revision,
          installedRevision: advert.revision,
          confirmedSha256: confirmed.sha256,
          installedSha256: advert.installedSha256,
        },
        "Runner host recycling deferred"
      );
      agents.stopRunnerHostRecycling(runnerId);
    }
  }

  // --- Frames ---

  private sendOffer(
    runnerId: string,
    attempt: Attempt,
    advert: SelfUpdateAdvert,
    epoch: number
  ) {
    const { service } = this.options;
    // A cancel is the only thing that clears an unreadable fence. Its
    // `fenceCleared` answer brings the offer back here.
    if (advert.fenceUnreadable) this.sendCancel(runnerId, attempt, epoch);
    else
      this.send(runnerId, () =>
        service.offerUpdate(
          runnerId,
          attempt.id,
          attempt.target!,
          attempt.retry,
          epoch
        )
      );
  }

  private sendCancel(runnerId: string, attempt: Attempt, epoch: number) {
    this.send(runnerId, () =>
      this.options.service.cancelUpdate(
        runnerId,
        attempt.id,
        cancelReason(attempt.reason),
        epoch
      )
    );
  }

  private send(runnerId: string, frame: () => unknown) {
    try {
      frame();
    } catch (error) {
      // The connection changed; the next one resumes from the saved phase.
      this.options.logger.warn(
        { err: error, runnerId },
        "runner update frame was not sent"
      );
    }
  }

  // --- State ---

  private active(runnerId: string): Attempt | undefined {
    const attempt = this.records.get(runnerId)?.attempt;
    return attempt && !attempt.outcome ? attempt : undefined;
  }

  private forgetTrial(runnerId: string) {
    this.trials.delete(runnerId);
    this.confirms.delete(runnerId);
  }

  private isOwnBuild(
    target: { version: string; revision: string } | undefined
  ) {
    const { version, revision } = this.options.build;
    return target?.version === version && target.revision === revision;
  }

  private suppressed(runnerId: string) {
    const failed = this.records.get(runnerId)?.failed;
    const { version, revision } = this.options.build;
    return failed?.version === version && failed.revision === revision;
  }

  /** Paused until an operator's Update, and not already waiting for Retry. */
  private skipsBuild(runnerId: string) {
    const blocked = this.records.get(runnerId)?.automaticBlocked;
    return (
      blocked !== undefined &&
      blocked.retryAt === undefined &&
      this.isOwnBuild(blocked) &&
      !this.suppressed(runnerId)
    );
  }

  private showsResult(
    attempt: Attempt,
    outcome: Outcome,
    advert: SelfUpdateAdvert | undefined,
    offlineBuild: Pick<RunnerHealth, "version" | "revision"> | undefined
  ) {
    const { target } = attempt;
    if (outcome.state === "updated") {
      if (!target) return false;
      if (advert)
        return (
          advert.version === target.version &&
          advert.revision === target.revision &&
          advert.installedSha256 === target.sha256
        );
      // Runner health reports the abbreviated revision embedded at build time.
      return (
        offlineBuild?.version === target.version &&
        (offlineBuild.revision === target.revision ||
          offlineBuild.revision === target.revision.slice(0, 12))
      );
    }
    // A failure is history once the runner has this build anyway.
    if (advert && this.isOwnBuild(advert)) return false;
    return (
      !target ||
      this.isOwnBuild(target) ||
      outcome.reason === "dispatch_changed"
    );
  }

  /** Save the step before its frame is sent; a failed save ends the attempt. */
  private async step(runnerId: string, from: Attempt, to: Attempt) {
    try {
      await this.save({ ...this.records.get(runnerId), runnerId, attempt: to });
      return true;
    } catch (error) {
      this.options.logger.error(
        { err: error, runnerId },
        "could not save a runner update step"
      );
      await this.cancel(runnerId, from, "state_unsaved");
      return false;
    }
  }

  private record(runnerId: string, attempt: Attempt) {
    return this.saveOrKeep({
      ...this.records.get(runnerId),
      runnerId,
      attempt,
    });
  }

  /** For steps that must happen even if they cannot be saved. */
  private async saveOrKeep(input: RunnerUpdateRecord) {
    try {
      await this.save(input);
    } catch (error) {
      this.options.logger.error(
        { err: error, runnerId: input.runnerId },
        "could not save runner update state"
      );
      const record = this.keepEnded(input);
      this.records.set(record.runnerId, record);
      if (!record.attempt.drain)
        this.options.agents.setRunnerDrainReceipt(record.runnerId, []);
      this.syncReceipt(record);
    }
  }

  private syncReceipt({ runnerId, attempt }: RunnerUpdateRecord) {
    this.options.holds.setStopPhase(
      runnerId,
      attempt.id,
      !attempt.outcome &&
        (attempt.phase === "draining" || attempt.phase === "resuming")
        ? attempt.phase
        : undefined
    );
    if (attempt.drain)
      this.options.agents.setRunnerDrainReceipt(
        runnerId,
        attempt.drain.agents.map(({ id }) => id)
      );
  }

  /** Writes are serialized, and memory follows the file. */
  private save(
    input: RunnerUpdateRecord | (() => RunnerUpdateRecord)
  ): Promise<void> {
    const write = this.writes
      .catch(() => {})
      .then(async () => {
        const record = this.keepEnded(
          typeof input === "function" ? input() : input
        );
        const next = new Map(this.records).set(record.runnerId, record);
        await this.options.store.write([...next.values()]);
        const hadDrain = this.records.get(record.runnerId)?.attempt.drain;
        this.records.set(record.runnerId, record);
        if (hadDrain && !record.attempt.drain)
          this.options.agents.setRunnerDrainReceipt(record.runnerId, []);
        this.syncReceipt(record);
      });
    this.writes = write;
    return write;
  }

  /** A write built before a stop was saved must not undo it. */
  private keepEnded(record: RunnerUpdateRecord): RunnerUpdateRecord {
    const saved = this.records.get(record.runnerId)?.attempt;
    if (saved?.id !== record.attempt.id) return record;
    const ended = markedEnded(saved);
    return ended.size
      ? { ...record, attempt: withEnded(record.attempt, ended) }
      : record;
  }

  private enqueue<Result>(
    runnerId: string,
    work: () => Promise<Result>
  ): Promise<Result> {
    const run = (this.queues.get(runnerId) ?? this.whenStarted)
      .catch(() => {})
      .then(() => {
        if (this.closed) throw new RunnerUpdateIneligible("not_ready");
        return work();
      });
    this.queues.set(runnerId, run);
    return run;
  }

  private background(runnerId: string, work: () => Promise<void>) {
    const guarded = () =>
      work().catch((error: unknown) =>
        this.options.logger.error(
          { err: error, runnerId },
          "runner update reconciliation failed"
        )
      );
    // Rejected only once closed.
    this.enqueue(runnerId, guarded).catch(() => {});
  }
}

function holdOutcome({ state }: Outcome): RunnerHoldOutcome {
  if (state === "updated") return "committed";
  return state === "rolled_back" ? "rolled_back" : "cancelled";
}

function timeoutReason({ phase, retained }: Attempt): RunnerUpdateResultReason {
  if (phase === "staging") return "staging_timeout";
  if (phase === "settling")
    return retained ? "attach_unavailable" : "settle_timeout";
  return phase === "switching" ? "switch_timeout" : "confirm_timeout";
}

function cancelReason(
  reason: RunnerUpdateResultReason | undefined
): RunnerUpdateCancelReason {
  switch (reason) {
    case "settle_timeout":
      return "quiesce_timeout";
    case "identity_mismatch":
    case "reattach_failed":
    case "confirm_timeout":
    case "switch_timeout":
      return "trial_failed";
    default:
      return "policy_changed";
  }
}

/** Undefined when either version cannot be ordered: never an upgrade. */
function versionOrder(left: string, right: string) {
  try {
    return Math.sign(compareRunnerVersions(left, right));
  } catch {
    return undefined;
  }
}

function withoutResumes(attempt: Attempt, ids: Set<string>): Attempt {
  const drain = attempt.drain!;
  return {
    ...attempt,
    drain: { ...drain, agents: drain.agents.filter(({ id }) => !ids.has(id)) },
  };
}

function isOwed(entries: RunnerResumeAgent[], id: string) {
  return entries.some((entry) => entry.id === id && !entry.ended);
}

function markedEnded({ drain }: Attempt): Set<string> {
  return new Set(drain?.agents.filter((e) => e.ended).map(({ id }) => id));
}

function withEnded(attempt: Attempt, ids: Set<string>): Attempt {
  const { drain } = attempt;
  if (!drain) return attempt;
  return {
    ...attempt,
    drain: {
      ...drain,
      agents: drain.agents.map((entry) =>
        ids.has(entry.id) ? { ...entry, ended: true } : entry
      ),
    },
  };
}

function sameSessions(
  left: RetainedSession[] | undefined,
  right: RetainedSession[] | undefined
) {
  if (!left || !right || left.length !== right.length) return false;
  const key = (session: RetainedSession) =>
    `${session.sessionId}/${session.instanceId}`;
  const expected = new Set(right.map(key));
  return left.every((session) => expected.has(key(session)));
}
