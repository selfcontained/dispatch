import {
  LEGACY_HOST_SESSION_POLICY,
  STRICT_HOST_SESSION_POLICY,
  type HostSessionPolicy,
} from "@dispatch/runner-protocol/host";
import type {
  BackgroundSnapshot,
  McpInventoryResult as AgentMcpInventoryResponse,
  PermissionRequest as AgentPermissionRequest,
  PromptImage,
  CallerSource as PromptSource,
  DriverLogger,
} from "@dispatch/runner-protocol/host";

type AgentPermissionsResponse = {
  connected: boolean;
  requests: AgentPermissionRequest[];
};

import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";

import {
  hostMessage as hostMessageSchema,
  SESSION_EVENTS_VERSION,
  type SessionSetting,
} from "@dispatch/runner-protocol/contract";

import {
  type ClientMessage,
  encodeMessage,
  type HostMessage,
  type JournalEntry,
  type PromptReceiptState,
  ndjsonDecoder,
} from "./host-framing.js";

/**
 * A host carries a prompt's `source` without reading it, so the controller checks
 * it here, on receipt: one it did not write is dropped, and the turn reads
 * as a system prompt.
 */
function withValidSource(
  message: HostMessage,
  validSource: (value: unknown) => boolean
): HostMessage {
  if (message.type === "welcome") {
    if (!message.turn || message.turn.source === undefined) return message;
    if (validSource(message.turn.source)) return message;
    const { source: _, ...turn } = message.turn;
    return { ...message, turn };
  }
  if (
    message.type === "event" &&
    message.event &&
    message.event.type !== "settings" &&
    "source" in message.event &&
    message.event.source !== undefined &&
    !validSource(message.event.source)
  ) {
    const { source: _, ...event } = message.event;
    return { ...message, event } as HostMessage;
  }
  return message;
}

const REPLAY_FAILURE_LIMIT = 3;
const INPUT_UNAVAILABLE =
  "Agent connection failed. Restart the agent and retry.";
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 10_000;
const QUIESCE_TIMEOUT_MS = 2_000;

type QuiesceReply = Extract<
  HostMessage,
  { type: "quiesce_result" | "quiesce_shutdown_result" }
>;

export type HostQuiesceLease = {
  current(): boolean;
  release(): void;
  shutdown(): Promise<boolean>;
};

export type HostWelcome = Extract<HostMessage, { type: "welcome" }>;

/**
 * Whether the host answers `hello {replayComplete}` with `replay_complete`.
 * Every host built from this branch does, but those built before the
 * `replayCompleteSupported` flag existed (including hosts still running on
 * enrolled runners) do not advertise it. They do send welcome fields that
 * origin/main and v1.7.28 hosts never send, so any of those also counts.
 */
function speaksReplayComplete(welcome: HostWelcome): boolean {
  return (
    welcome.replayCompleteSupported === true ||
    welcome.hostInstanceId !== undefined ||
    welcome.promptReceiptSupported === true ||
    welcome.quiesceSupported === true
  );
}

const UNKNOWN_EXECUTION =
  "Runner connection dropped before acknowledgement; execution is unknown.";

export class UpdateAcknowledgementLost extends Error {
  constructor(
    readonly reattached: Promise<HostWelcome | null>,
    readonly receipt?: PromptReceiptState
  ) {
    super(UNKNOWN_EXECUTION);
  }
}

export type HostClientDeps = {
  agentId: string;
  /** The caller validates its own opaque prompt metadata on receipt. */
  validSource: (value: unknown) => boolean;
  openSocket: () => Promise<Duplex>;
  reconnectError?: (error: unknown) => "retry" | "gone" | undefined;
  onReady?: () => void;
  /** The active runner update's deadline, sampled when the socket drops. */
  updateDeadline?: () => number | undefined;
  logger: DriverLogger;
  /** The newest journal seq already applied; the host replays after it. */
  fromSeq: () => number;
  journalId: () => string | null;
  onEvent: (entry: JournalEntry) => void;
  /** The engine is up and the session is known. Fires on every reconnect too. */
  onWelcome: (welcome: HostWelcome) => void;
  /** Reconnection ended. `inputUnavailable` also fails queued, unsent input. */
  onGone: (reason: string, inputUnavailable?: true) => void;
  onPermissions?: (requests: AgentPermissionRequest[]) => void;
};

/**
 * The server's end of one agent's host socket. Keeps the connection up for
 * as long as the agent is meant to be running: a dropped socket reconnects
 * with backoff and a `hello` that names the last seq applied, so replay
 * makes the reconnect idempotent. `close()` stops reconnecting.
 */
export class HostClient {
  private pendingQuiesce?: {
    id: string;
    finish(reply?: QuiesceReply): void;
  };
  private readonly pendingBackground = new Map<
    string,
    {
      resolve: (value: BackgroundSnapshot) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly pendingInventory = new Map<
    string,
    {
      resolve: (result: AgentMcpInventoryResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly pendingSteers = new Map<
    string,
    {
      resolve: (outcome: "injected" | "promptRequired") => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly pendingInterrupts = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void }
  >();
  private permissions: AgentPermissionRequest[] = [];
  private readonly pendingPermissions = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void }
  >();
  private socket: Duplex | null = null;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private incompleteReplays = 0;
  private replayWatermark?: { journalId: string | undefined; seq: number };
  private inputFailure?: Error;
  private readonly pendingPrompts = new Map<
    string,
    {
      resolve: (outcome: "accepted" | "deferred") => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly pendingConfig = new Map<
    string,
    {
      resolve: (options: SessionSetting[]) => void;
      reject: (err: Error) => void;
    }
  >();
  private welcomeWaiters: Array<{
    requireReplay: boolean;
    resolve: (w: HostWelcome) => void;
    reject: (err: Error) => void;
  }> = [];
  private lastWelcome: HostWelcome | null = null;
  private sentFromSeq = 0;
  private sentJournalId: string | null = null;
  /** The newest seq received on the current connection. */
  private connectionSeq = 0;
  private replayReady = false;
  private reconnectingForLegacyReplay = false;
  private finishUpdateReattach?: (welcome: HostWelcome | null) => void;
  private readonly pendingReceipts = new Map<
    string,
    (receipt?: Extract<HostMessage, { type: "prompt_receipt_result" }>) => void
  >();

  constructor(private readonly deps: HostClientDeps) {}

  get sessionPolicy(): Readonly<HostSessionPolicy> {
    return this.lastWelcome?.sessionProtocolVersion === 2
      ? STRICT_HOST_SESSION_POLICY
      : LEGACY_HOST_SESSION_POLICY;
  }

  get welcome(): HostWelcome | null {
    return this.lastWelcome;
  }

  /**
   * Connect and complete the hello. Resolves with the first welcome whose
   * engine is running; rejects if the host answers with an error, or after
   * `timeoutMs` without a running engine.
   */
  async connect(
    timeoutMs: number,
    /** Stop waiting early: the host process is known to be gone. */
    abandoned: () => boolean = () => false,
    requireReplay = false
  ): Promise<HostWelcome> {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline && !this.closed) {
      if (abandoned()) {
        throw new Error(
          lastError || "the agent host exited before it answered"
        );
      }
      try {
        await this.dial();
        const welcome = await this.awaitRunningWelcome(
          deadline - Date.now(),
          requireReplay
        );
        if (this.inputFailure) throw this.inputFailure;
        return welcome;
      } catch (err) {
        // Terminal session outcomes carry recovery meaning for the caller.
        // Retrying would erase their type and could hide a replaced host.
        if (this.deps.reconnectError?.(err) === "gone") throw err;
        lastError = err instanceof Error ? err.message : String(err);
        if (this.closed || /^engine failed:/.test(lastError)) {
          throw new Error(lastError);
        }
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_BASE_MS));
      }
    }
    throw new Error(lastError || "the agent host did not answer in time");
  }

  /** Reconnect to a host that is already running; false when it is not there. */
  async attach(timeoutMs: number): Promise<boolean> {
    try {
      await this.connect(timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  private awaitRunningWelcome(
    timeoutMs: number,
    requireReplay: boolean
  ): Promise<HostWelcome> {
    if (this.lastWelcome?.running && (!requireReplay || this.isReady()))
      return Promise.resolve(this.lastWelcome);
    return new Promise<HostWelcome>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.welcomeWaiters = this.welcomeWaiters.filter((w) => w !== waiter);
          reject(new Error("the agent host did not report a running engine"));
        },
        Math.max(0, timeoutMs)
      );
      const waiter = {
        requireReplay,
        resolve: (w: HostWelcome) => {
          clearTimeout(timer);
          resolve(w);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.welcomeWaiters.push(waiter);
    });
  }

  private async dial(): Promise<void> {
    const socket = await this.deps.openSocket();
    if (this.closed) {
      socket.destroy();
      throw new Error("the agent host client was closed");
    }
    this.connected(socket);
  }

  private connected(socket: Duplex): void {
    this.attempts = 0;
    this.lastWelcome = null;
    this.replayReady = false;
    this.connectionSeq = 0;
    this.socket = socket;
    this.wire(socket);
    this.sentFromSeq = this.deps.fromSeq();
    this.sentJournalId = this.deps.journalId();
    // Always asked: hosts that lack `replay_complete` ignore the field.
    this.send({
      type: "hello",
      events: { version: SESSION_EVENTS_VERSION },
      fromSeq: this.sentFromSeq,
      journalId: this.sentJournalId,
      replayComplete: true,
    });
  }

  /**
   * The readiness rule for a host that does not advertise `replay_complete`
   * (origin/main, v1.7.28): its replay ends at the welcome's `journalSeq`.
   * It replays from 0 when the journal changed or `fromSeq` is past its head
   * (the host's own rule), else after `fromSeq`.
   */
  private replayReached(welcome: HostWelcome): boolean {
    if (speaksReplayComplete(welcome)) return false;
    const rotated =
      !!this.sentJournalId &&
      !!welcome.journalId &&
      this.sentJournalId !== welcome.journalId;
    const from =
      rotated || this.sentFromSeq > welcome.journalSeq ? 0 : this.sentFromSeq;
    return (
      welcome.journalSeq <= from || this.connectionSeq >= welcome.journalSeq
    );
  }

  private markReplayed(): void {
    if (this.replayReady) return;
    this.replayReady = true;
    this.incompleteReplays = 0;
    this.resolveWelcomeWaiters();
    this.finishUpdateReattach?.(this.isReady() ? this.lastWelcome : null);
    this.deps.onReady?.();
  }

  private wire(socket: Duplex): void {
    const decode = ndjsonDecoder<HostMessage>(() => this.failInput());
    socket.on("data", (chunk) => {
      for (const message of decode(chunk)) {
        if (socket.destroyed || this.socket !== socket) break;
        if (!message || typeof message !== "object") {
          this.failInput();
          break;
        }
        if (
          message.type === "welcome" &&
          (message.session?.eventsVersion !== SESSION_EVENTS_VERSION ||
            message.sessionProtocolVersion !== 2)
        ) {
          this.failInput();
          break;
        }
        // A journal event needs a validated welcome before it can advance
        // the saved cursor or enter the ordered replay suffix.
        if (message.type === "event" && !this.lastWelcome) {
          socket.destroy();
          break;
        }
        if (
          (message.type === "welcome"
            ? message.sessionProtocolVersion === 2
            : this.sessionPolicy.validateFrames) &&
          ((message.type === "welcome" &&
            (message.agentId !== this.deps.agentId || !message.journalId)) ||
            (message.type === "event" &&
              (!this.lastWelcome ||
                message.event?.agentId !== this.deps.agentId ||
                (message.journalId !== undefined &&
                  message.journalId !== this.lastWelcome.journalId) ||
                !Number.isSafeInteger(message.seq) ||
                message.seq < 1)))
        ) {
          this.failInput();
          break;
        }
        if (!hostMessageSchema.check(message)) {
          this.deps.logger.warn(
            { agentId: this.deps.agentId, type: message.type },
            "Rejected invalid runner session frame"
          );
          this.failInput();
          break;
        }
        this.handle(withValidSource(message, this.deps.validSource));
      }
    });
    socket.on("error", (err) => {
      this.deps.logger.debug(
        { err: String(err), agentId: this.deps.agentId },
        "host socket error"
      );
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      // Only operations pending at the update disconnect get this exception
      // to the normal ambiguous-loss policy. An incomplete attach leaves
      // the original recovery waiting for a complete journal replay.
      const deadline = this.sessionPolicy.recoverAcknowledgements
        ? this.deps.updateDeadline?.()
        : undefined;
      const recovery =
        !this.finishUpdateReattach &&
        deadline !== undefined &&
        deadline > Date.now() &&
        (this.pendingPrompts.size || this.pendingPermissions.size)
          ? new UpdateAcknowledgementLost(this.awaitUpdateReattach(deadline))
          : undefined;
      this.failPending(
        new Error(
          this.sessionPolicy.recoverAcknowledgements
            ? UNKNOWN_EXECUTION
            : "the agent host connection closed"
        ),
        recovery
      );
      if (this.closed) return;
      // Welcomes are not progress. Bound incomplete replays by outcomes,
      // independent of CPU speed, reconnect delays, and wall-clock time.
      if (
        !this.replayReady &&
        ++this.incompleteReplays >= REPLAY_FAILURE_LIMIT
      ) {
        this.failInput();
        return;
      }
      this.scheduleReconnect();
    });
  }

  private awaitUpdateReattach(deadline: number): Promise<HostWelcome | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.finishUpdateReattach?.(null),
        deadline - Date.now()
      );
      timer.unref?.();
      this.finishUpdateReattach = (welcome) => {
        clearTimeout(timer);
        this.finishUpdateReattach = undefined;
        resolve(welcome);
      };
    });
  }

  private resolveWelcomeWaiters(): void {
    const welcome = this.lastWelcome;
    if (!welcome?.running) return;
    const waiters = this.welcomeWaiters;
    this.welcomeWaiters = [];
    for (const waiter of waiters) {
      if (waiter.requireReplay && !this.isReady())
        this.welcomeWaiters.push(waiter);
      else waiter.resolve(welcome);
    }
  }

  private handle(message: HostMessage): void {
    switch (message.type) {
      case "welcome":
        if (
          !message.journalId &&
          message.journalSeq < this.sentFromSeq &&
          !this.reconnectingForLegacyReplay
        ) {
          // An older host does not know journal identities or replay when
          // fromSeq exceeds its head. Let the runtime reset the cursor,
          // then reconnect with hello(0) before any live event is applied.
          this.reconnectingForLegacyReplay = true;
          this.deps.onWelcome(message);
          this.socket?.destroy();
          return;
        }
        this.reconnectingForLegacyReplay = false;
        this.lastWelcome = message;
        const previousPermissions = this.permissions;
        this.permissions = message.permissions ?? [];
        this.resolveWelcomeWaiters();
        this.deps.onWelcome(message);

        if (this.permissions.length || previousPermissions.length)
          this.deps.onPermissions?.(this.permissions);
        if (this.replayReached(message)) this.markReplayed();
        return;
      case "replay_complete":
        this.markReplayed();
        return;
      case "event":
        if (this.reconnectingForLegacyReplay) return;
        if (
          !this.replayWatermark ||
          this.replayWatermark.journalId !== this.lastWelcome?.journalId ||
          message.seq > this.replayWatermark.seq
        ) {
          this.replayWatermark = {
            journalId: this.lastWelcome?.journalId,
            seq: message.seq,
          };
          this.incompleteReplays = 0;
        }
        this.deps.onEvent({
          v: message.v,
          seq: message.seq,
          at: message.at,
          event: message.event,
        });
        if (message.seq > this.connectionSeq) this.connectionSeq = message.seq;
        if (this.lastWelcome && this.replayReached(this.lastWelcome))
          this.markReplayed();
        return;
      case "quiesce_result":
      case "quiesce_shutdown_result":
        if (this.pendingQuiesce?.id === message.id)
          this.pendingQuiesce.finish(message);
        return;
      case "background_work_result": {
        const pending = this.pendingBackground.get(message.id);
        this.pendingBackground.delete(message.id);
        pending?.resolve(message.result);
        return;
      }
      case "mcp_inventory_result": {
        const pending = this.pendingInventory.get(message.id);
        this.pendingInventory.delete(message.id);
        pending?.resolve(message.result);
        return;
      }
      case "steer_result": {
        const pending = this.pendingSteers.get(message.id);
        this.pendingSteers.delete(message.id);
        pending?.resolve(message.outcome);
        return;
      }
      case "interrupt_result": {
        const pending = this.pendingInterrupts.get(message.id);
        this.pendingInterrupts.delete(message.id);
        pending?.resolve();
        return;
      }
      case "prompt_receipt_result":
        this.pendingReceipts.get(message.id)?.(message);
        return;
      case "prompt_accepted":
      case "prompt_deferred": {
        const pending = this.pendingPrompts.get(message.id);
        if (pending) {
          this.pendingPrompts.delete(message.id);
          pending.resolve(
            message.type === "prompt_accepted" ? "accepted" : "deferred"
          );
        }
        return;
      }
      case "permissions":
        this.permissions = message.requests;
        this.deps.onPermissions?.(this.permissions);
        return;
      case "permission_answered": {
        const pending = this.pendingPermissions.get(message.id);
        this.pendingPermissions.delete(message.id);
        pending?.resolve();
        return;
      }
      case "config_set": {
        const pending = this.pendingConfig.get(message.id);
        if (pending) {
          this.pendingConfig.delete(message.id);
          pending.resolve(message.settings);
        }
        return;
      }
      case "error": {
        if (message.id) {
          this.pendingReceipts.get(message.id)?.();
          const pending =
            this.pendingBackground.get(message.id) ??
            this.pendingInventory.get(message.id) ??
            this.pendingInterrupts.get(message.id) ??
            this.pendingSteers.get(message.id) ??
            this.pendingPrompts.get(message.id) ??
            this.pendingConfig.get(message.id) ??
            this.pendingPermissions.get(message.id);
          if (pending) {
            this.pendingBackground.delete(message.id);
            this.pendingInventory.delete(message.id);
            this.pendingInterrupts.delete(message.id);
            this.pendingSteers.delete(message.id);
            this.pendingPrompts.delete(message.id);
            this.pendingConfig.delete(message.id);
            this.pendingPermissions.delete(message.id);
            pending.reject(new Error(message.message));
          }
          return;
        }
        // An error with no id is the engine failing to start.
        const waiters = this.welcomeWaiters;
        this.welcomeWaiters = [];
        for (const w of waiters) {
          w.reject(new Error(`engine failed: ${message.message}`));
        }
        return;
      }
      case "pong":
        return;
    }
  }

  /** Terminal input failure never retries or reclassifies an in-flight prompt as unsent. */
  private failInput(): void {
    if (this.closed) return;
    this.inputFailure = new Error(INPUT_UNAVAILABLE);
    this.failPending(new Error(UNKNOWN_EXECUTION));
    this.close();
    this.deps.onGone(INPUT_UNAVAILABLE, true);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * 2 ** Math.min(this.attempts, 5)
    );
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      this.dial().catch((err) => {
        const disposition = this.deps.reconnectError?.(err);
        if (
          disposition === "gone" ||
          (this.attempts >= 6 && disposition !== "retry")
        ) {
          this.deps.onGone(err instanceof Error ? err.message : String(err));
          return;
        }
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private failPending(err: Error, recovery?: UpdateAcknowledgementLost): void {
    this.pendingQuiesce?.finish();
    for (const finish of this.pendingReceipts.values()) finish();
    for (const pending of this.pendingBackground.values()) pending.reject(err);
    this.pendingBackground.clear();
    for (const pending of this.pendingInventory.values()) pending.reject(err);
    this.pendingInventory.clear();
    for (const pending of this.pendingInterrupts.values()) pending.reject(err);
    this.pendingInterrupts.clear();
    for (const pending of this.pendingSteers.values()) pending.reject(err);
    this.pendingSteers.clear();
    for (const pending of this.pendingPermissions.values())
      pending.reject(recovery ?? err);
    this.pendingPermissions.clear();
    for (const pending of this.pendingPrompts.values())
      pending.reject(recovery ?? err);
    this.pendingPrompts.clear();
    for (const pending of this.pendingConfig.values()) pending.reject(err);
    this.pendingConfig.clear();
  }

  private send(message: ClientMessage): void {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("the agent host is not connected");
    }
    this.socket.write(encodeMessage(message));
  }

  async quiesce(): Promise<HostQuiesceLease | null> {
    const welcome = this.lastWelcome;
    const socket = this.socket;
    if (welcome?.quiesceSupported !== true || !socket || !this.isReady())
      return null;

    const id = randomUUID();
    let released = false;
    const current = () =>
      !released && this.socket === socket && this.isCurrent(welcome);
    const release = () => {
      if (!released && this.socket === socket && !socket.destroyed)
        this.send({ type: "release_quiesce", id });
      released = true;
    };
    const reply = await this.requestQuiesce(id, { type: "quiesce", id });
    if (
      reply?.type !== "quiesce_result" ||
      reply.state !== "idle" ||
      !current()
    ) {
      release();
      return null;
    }
    return {
      current,
      release,
      shutdown: async () => {
        if (!current()) return false;
        const result = await this.requestQuiesce(id, {
          type: "shutdown",
          quiesceId: id,
        });
        return (
          result?.type === "quiesce_shutdown_result" && result.accepted === true
        );
      },
    };
  }

  private requestQuiesce(id: string, message: ClientMessage) {
    return new Promise<QuiesceReply | undefined>((resolve) => {
      if (this.pendingQuiesce) {
        resolve(undefined);
        return;
      }
      const timer = setTimeout(() => finish(), QUIESCE_TIMEOUT_MS);
      const finish = (reply?: QuiesceReply) => {
        clearTimeout(timer);
        this.pendingQuiesce = undefined;
        resolve(reply);
      };
      this.pendingQuiesce = { id, finish };
      try {
        this.send(message);
      } catch {
        finish();
      }
    });
  }

  async getBackgroundWork(): Promise<BackgroundSnapshot> {
    const welcome = this.lastWelcome;
    const empty = (
      status: BackgroundSnapshot["status"]
    ): BackgroundSnapshot => ({ status, items: [] });
    if (!this.isConnected() || !welcome?.running) return empty("offline");
    if (!welcome.backgroundWorkSupported) return empty("unsupported");
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBackground.delete(id);
        resolve(empty("unavailable"));
      }, 2000);
      this.pendingBackground.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(this.lastWelcome === welcome ? result : empty("unavailable"));
        },
        reject: () => {
          clearTimeout(timer);
          resolve(empty("offline"));
        },
      });
      try {
        this.send({
          type: "background_work",
          id,
          sessionId: welcome.sessionId,
        });
      } catch {
        this.pendingBackground.get(id)?.reject(new Error("Disconnected"));
        this.pendingBackground.delete(id);
      }
    });
  }

  async getMcpInventory(agentId: string): Promise<AgentMcpInventoryResponse> {
    const welcome = this.lastWelcome;
    const empty = (
      status: AgentMcpInventoryResponse["status"]
    ): AgentMcpInventoryResponse => ({
      agentId,
      status,
      inventory: null,
      ...(status === "unsupported" &&
      (welcome?.engine === "antigravity" || welcome?.engine === "opencode")
        ? { unsupportedEngine: welcome.engine }
        : {}),
    });
    if (!this.isConnected() || !welcome?.running) return empty("offline");
    if (!welcome.mcpInventorySupported) return empty("unsupported");
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingInventory.delete(id);
        resolve(empty("timeout"));
      }, 10000);
      this.pendingInventory.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(
            this.lastWelcome?.sessionId !== welcome.sessionId ||
              this.lastWelcome?.journalId !== welcome.journalId ||
              !this.lastWelcome?.running ||
              result.agentId !== agentId
              ? empty("unavailable")
              : result
          );
        },
        reject: () => {
          clearTimeout(timer);
          resolve(empty("offline"));
        },
      });
      try {
        this.send({ type: "mcp_inventory", id, sessionId: welcome.sessionId });
      } catch {
        this.pendingInventory.get(id)?.reject(new Error("Disconnected"));
        this.pendingInventory.delete(id);
      }
    });
  }

  /** Resolves once the adapter has accepted the steering request. */
  steer(
    id: string,
    text: string,
    source?: PromptSource
  ): Promise<"injected" | "promptRequired"> {
    return new Promise((resolve, reject) => {
      this.pendingSteers.set(id, { resolve, reject });
      try {
        this.send({ type: "steer", id, text, ...(source ? { source } : {}) });
      } catch (err) {
        this.pendingSteers.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Resolves once the adapter has accepted the prompt, or with "deferred"
   * when the host handed it back because the engine's own turn is open.
   */
  async prompt(
    id: string,
    text: string,
    source?: PromptSource,
    images?: PromptImage[],
    mayReplay?: () => boolean
  ): Promise<"accepted" | "deferred"> {
    const journalId = this.sessionPolicy.journalPrompts
      ? this.lastWelcome?.journalId
      : undefined;
    const command = {
      type: "prompt" as const,
      id,
      text,
      ...(this.sessionPolicy.journalPrompts ? { journalId } : {}),
      ...(source ? { source } : {}),
      ...(images?.length ? { images } : {}),
    };
    try {
      return await this.sendPrompt(command);
    } catch (error) {
      if (!(error instanceof UpdateAcknowledgementLost) || !journalId)
        throw error;
      const welcome = await error.reattached;
      if (!welcome || !this.isCurrent(welcome)) throw error;
      if (welcome.journalId !== journalId)
        throw new UpdateAcknowledgementLost(error.reattached, "rotated");
      if (welcome.promptReceiptSupported !== true) throw error;
      const state = await this.queryPromptReceipt(id, journalId);
      if (!this.isCurrent(welcome)) throw error;
      if (state === "accepted") return "accepted";
      if (state !== "unclaimed" || mayReplay?.() === false)
        throw new UpdateAcknowledgementLost(error.reattached, state);
      // The host atomically checks the same ID and journal again before
      // claiming, so even a query-to-send race cannot submit twice.
      return this.sendPrompt(command);
    }
  }

  private isCurrent(welcome: HostWelcome): boolean {
    return this.isReady() && this.lastWelcome === welcome;
  }

  /** What the host did with a prompt ID. Undefined when it cannot say now. */
  async promptReceipt(
    id: string
  ): Promise<PromptReceiptState | "unsupported" | undefined> {
    const welcome = this.lastWelcome;
    if (!welcome || !this.isReady()) return undefined;
    if (welcome.promptReceiptSupported !== true || !welcome.journalId)
      return "unsupported";
    return this.queryPromptReceipt(id, welcome.journalId);
  }

  private queryPromptReceipt(
    id: string,
    journalId: string
  ): Promise<PromptReceiptState | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(), 5000);
      const finish = (
        receipt?: Extract<HostMessage, { type: "prompt_receipt_result" }>
      ) => {
        clearTimeout(timer);
        this.pendingReceipts.delete(id);
        resolve(receipt?.journalId === journalId ? receipt.state : undefined);
      };
      this.pendingReceipts.set(id, finish);
      try {
        this.send({ type: "prompt_receipt", id, journalId });
      } catch {
        finish();
      }
    });
  }

  private sendPrompt(
    command: Extract<ClientMessage, { type: "prompt" }>
  ): Promise<"accepted" | "deferred"> {
    const { id } = command;
    return new Promise<"accepted" | "deferred">((resolve, reject) => {
      this.pendingPrompts.set(id, { resolve, reject });
      try {
        this.send(command);
      } catch (err) {
        this.pendingPrompts.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Resolves with the engine's options once it took the value. */
  setConfig(
    id: string,
    configId: string,
    value: string
  ): Promise<SessionSetting[]> {
    return new Promise<SessionSetting[]>((resolve, reject) => {
      this.pendingConfig.set(id, { resolve, reject });
      try {
        this.send({ type: "set_config", id, configId, value });
      } catch (err) {
        this.pendingConfig.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  getPermissions(): AgentPermissionsResponse {
    return {
      connected: this.isConnected() && !!this.lastWelcome?.running,
      requests: this.permissions,
    };
  }

  async answerPermission(
    id: string,
    requestId: string,
    optionId: string | null
  ): Promise<void> {
    const original = this.lastWelcome;
    const request = this.permissions.find(
      (permission) => permission.id === requestId
    );
    try {
      await this.sendPermission(id, requestId, optionId);
    } catch (error) {
      if (
        !(error instanceof UpdateAcknowledgementLost) ||
        !original?.journalId ||
        !request
      )
        throw error;
      const welcome = await error.reattached;
      if (
        !welcome ||
        !this.isCurrent(welcome) ||
        welcome.journalId !== original.journalId ||
        welcome.sessionId !== original.sessionId ||
        !isDeepStrictEqual(
          this.permissions.find((permission) => permission.id === requestId),
          request
        ) ||
        (optionId !== null &&
          !request.options.some((option) => option.optionId === optionId))
      )
        throw error;
      await this.sendPermission(id, requestId, optionId);
    }
  }

  private sendPermission(
    id: string,
    requestId: string,
    optionId: string | null
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(id);
        reject(
          new Error(
            "The agent host did not confirm the permission response. Refresh to check its state."
          )
        );
      }, 10_000);
      this.pendingPermissions.set(id, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.send({ type: "answer_permission", id, requestId, optionId });
      } catch (err) {
        this.pendingPermissions
          .get(id)
          ?.reject(err instanceof Error ? err : new Error(String(err)));
        this.pendingPermissions.delete(id);
      }
    });
  }

  /** Completion means the cancel request returned, not that the turn settled. */
  interrupt(id: string, turnSeq: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pendingInterrupts.set(id, { resolve, reject });
      try {
        this.send({ type: "interrupt", id, turnSeq });
      } catch (err) {
        this.pendingInterrupts.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  cancel(): void {
    this.send({ type: "cancel" });
  }

  shutdown(force: boolean, idleOnly = false): void {
    this.send({ type: "shutdown", force, idleOnly });
  }

  /**
   * Connected, the engine running, and this connection's replay finished:
   * `replay_complete` from a host that advertises it, otherwise the replay
   * reaching the welcome's `journalSeq`. Negotiated per connection from the
   * host's welcome, never from placement.
   */
  acceptsJournalSequence(previous: number, next: number) {
    return !this.sessionPolicy.contiguousJournal || next === previous + 1;
  }

  canDeliverInput() {
    return (
      !!this.lastWelcome &&
      (this.isReady() ||
        (!this.sessionPolicy.replayBeforeInput && this.isConnected()))
    );
  }

  canReuseAttachment() {
    return (
      !!this.lastWelcome &&
      this.isConnected() &&
      (!this.sessionPolicy.replayBeforeInput || this.isReady())
    );
  }

  attachedWelcome() {
    return this.canReuseAttachment() ? this.welcome : null;
  }

  isReady(): boolean {
    return (
      this.replayReady && this.isConnected() && !!this.lastWelcome?.running
    );
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /** Reject an incomplete journal suffix and ask for replay on a fresh channel. */
  replay(): void {
    this.socket?.destroy();
  }

  /** Stop reconnecting and drop the socket. */
  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.finishUpdateReattach?.(null);
    const error =
      this.inputFailure ?? new Error("the agent host client was closed");
    for (const waiter of this.welcomeWaiters.splice(0)) waiter.reject(error);
    this.failPending(error);
    this.socket?.destroy();
    this.socket = null;
  }
}
