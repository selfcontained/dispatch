import type {
  TokenUsage,
  SessionEvent,
  ToolContent,
} from "@dispatch/runner-protocol/contract";
import path from "node:path";
import { AUTHENTICATION_REQUIRED } from "@dispatch/shared";

import type { DriverEvent } from "@dispatch/runner-protocol/host";
import { systemPromptSource, type PromptSource } from "./prompt-source.js";
import { QUOTA_EXHAUSTED, usageLimitStop } from "./usage-limit.js";
import type {
  CompactionPayload,
  NoticePayload,
  PlanPayload,
  StreamEventRow,
  StreamStore,
  ToolPayload,
  TurnPayload,
} from "./stream-store.js";

type TextKind = "assistant" | "thought";

type OpenText = {
  row: StreamEventRow;
  messageId?: string;
  text: string;
  truncated: boolean;
  written: string;
  flushTimer: NodeJS.Timeout | null;
  writing: Promise<void>;
};

/** Model output is not trusted input: bound what one row can hold. */
export const TEXT_MAX_BYTES = 64 * 1024;
const TERMINAL_OUTPUT_MAX_BYTES = 32 * 1024;
const STATUS_MAX_BYTES = 8 * 1024;
const PLAN_ENTRY_MAX_BYTES = 4 * 1024;
const PLAN_MAX_ENTRIES = 200;
const COMPACTION_ID_MAX_CHARS = 256;
const TITLE_MAX_CHARS = 1024;
const LOCATIONS_MAX = 200;
/**
 * The adapter's error kinds a later attempt can clear: the provider, or the
 * connection to it, was down. The engine CLI already retried the API call
 * with backoff before it gave the turn up, so a second attempt is the
 * user's to take. Quota, budget and context failures need something
 * changed first and are never offered one; an auth failure is offered a
 * sign-in that ends in one.
 *
 * `unknown` is in the list on purpose: it is what the SDK reports for a
 * failure it could not place, which is where a dropped stream or a
 * network blip lands, and the offer costs nothing until someone takes it.
 */
const RETRYABLE_ERROR_KINDS = new Set([
  "server_error",
  "overloaded",
  "rate_limited",
  "unknown",
  "no_result",
  "transport_lost",
  // Not retried as it stands: the offer is a sign-in, and the turn's own
  // prompt is sent again once it succeeds.
  AUTHENTICATION_REQUIRED,
]);

export const INTERRUPTED_BY_RESTART = "interrupted by restart";
/**
 * The settle reason for a turn Dispatch cut on purpose: the agent was
 * stopped or archived. Like a restart, a cut and not a failure. The same
 * string the stop path has always written, so older rows read the same.
 */
export const STOPPED_ON_REQUEST = "stopped";

/** A turn settled with one of these was cut, not failed. */
export function isDeliberateCut(error: string | null | undefined): boolean {
  return error === INTERRUPTED_BY_RESTART || error === STOPPED_ON_REQUEST;
}
export const FLUSH_INTERVAL_MS = 100;

export function boundOutput(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  const half = Math.floor(maxBytes / 2);
  const head = bytes.subarray(0, half).toString("utf8");
  const tail = bytes.subarray(-half).toString("utf8");
  return { text: `${head}\n… [truncated] …\n${tail}`, truncated: true };
}

const INPUT_MAX_BYTES = 8 * 1024;

/** A tool title is one line in the step list; cut rather than head-and-tail it. */
function boundTitle(title: string): string {
  return title.length > TITLE_MAX_CHARS
    ? `${title.slice(0, TITLE_MAX_CHARS)}…`
    : title;
}

/**
 * Keep a tool call's raw input as sent, unless serializing it is large:
 * then a bounded string preview stands in, marked so the view can say so.
 */
export function boundInput(input: unknown): unknown {
  if (input === undefined || input === null) return undefined;
  let json: string;
  try {
    json = JSON.stringify(input);
  } catch {
    return undefined;
  }
  if (json === undefined) return undefined;
  if (Buffer.byteLength(json, "utf8") <= INPUT_MAX_BYTES) return input;
  return {
    truncated: true,
    preview: boundOutput(json, INPUT_MAX_BYTES).text,
  };
}

function projectToolContent(
  content: readonly ToolContent[] | null | undefined
): {
  diff: ToolPayload["diff"];
  terminalOutput: string | null;
  truncated: boolean;
} {
  let diff: ToolPayload["diff"] = null;
  let terminalOutput: string | null = null;
  for (const item of content ?? []) {
    const c = item;
    if (c.type === "diff" && c.path) {
      diff = { path: c.path, oldText: c.oldText, newText: c.newText };
    } else if (c.type === "text") {
      terminalOutput = (terminalOutput ?? "") + c.text;
    }
  }
  let truncated = false;
  if (terminalOutput !== null) {
    const bounded = boundOutput(terminalOutput, TERMINAL_OUTPUT_MAX_BYTES);
    terminalOutput = bounded.text;
    truncated = bounded.truncated;
  }
  if (diff) {
    // Both halves, not just the new one: engines that write whole files
    // (Gemini CLI's write_file, OpenCode's write tool) send the entire
    // previous file as oldText, and the row is read back on every chat feed
    // page, every turns read and every coalesced refetch.
    const newBounded = boundOutput(diff.newText, TEXT_MAX_BYTES);
    const oldBounded =
      diff.oldText === null ? null : boundOutput(diff.oldText, TEXT_MAX_BYTES);
    if (newBounded.truncated || oldBounded?.truncated) {
      diff = {
        ...diff,
        newText: newBounded.text,
        oldText: oldBounded ? oldBounded.text : null,
      };
      truncated = true;
    }
  }
  return { diff, terminalOutput, truncated };
}

/**
 * Folds driver events into `agent_stream_events` rows. Assistant and
 * thought chunks accumulate into one open row each until something else
 * interrupts them (a new message id, a tool call, a settled turn, a process exit); the row is
 * rewritten at most every {@link FLUSH_INTERVAL_MS} and on close. Tool calls
 * are keyed by toolCallId and rewritten as they settle. One instance serves
 * every agent; open-row state is per agent, and callers serialize events
 * per agent (see HarnessSupervisor).
 */
/** How the recorder reaches the block behind each turn; see setTurnBlocks. */
export type TurnBlocks = {
  /** Split a visible response, keeping the same execution turn. */
  responseStarted?(input: {
    agentId: string;
    turnRow: StreamEventRow;
    prompt: PromptSource;
    receiptId: string;
  }): Promise<string | null>;
  responseSplit?(input: {
    agentId: string;
    previousBlockId: string;
  }): Promise<void>;
  steering?(
    event: Extract<
      DriverEvent,
      { type: "steered" | "prompt_delivered" | "steering_picked_up" }
    >
  ): Promise<void>;
  /** A turn opened: make its block; returns the block id, or null for none. */
  started(input: {
    agentId: string;
    turnRow: StreamEventRow;
    prompt: PromptSource;
  }): Promise<string | null>;
  /**
   * A turn finished cleanly and is about to be marked settled: extra payload
   * to settle with. It lands in the same write as `state: "settled"`, so no
   * reader ever sees the settled turn without it.
   */
  beforeSettled?(input: {
    agentId: string;
    turnRow: StreamEventRow;
  }): Promise<Partial<TurnPayload> | null>;
  /** A turn settled (or was cut): the block takes the answer as its text. */
  settled(input: { agentId: string; turnRow: StreamEventRow }): Promise<void>;
};

/** A prompt response's usage as the turn row keeps it. */
function turnTokens(usage: TokenUsage): NonNullable<TurnPayload["tokens"]> {
  const count = (value: number | null | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.round(value)
      : 0;
  return {
    input: count(usage.inputTokens),
    // Reasoning is part of output already; thoughtTokens only breaks it out.
    output: count(usage.outputTokens),
    cacheRead: count(usage.cachedReadTokens),
    cacheWrite: count(usage.cachedWriteTokens),
  };
}

export class StreamRecorder {
  private readonly open = new Map<
    string,
    Partial<Record<TextKind, OpenText>>
  >();
  private readonly cwd = new Map<string, string>();
  /**
   * ACP defines the prompt response as the turn boundary. An adapter can
   * still flush notifications behind that response; with no turn open they
   * are kept as trailing output of the closed prompt. Work the engine starts
   * on its own between prompts is not a tail: the driver opens a turn for it
   * (see AcpDriver.beforeUpdate), so its rows land there.
   */
  private readonly openTurn = new Map<string, StreamEventRow>();
  /** Agents whose open-turn state has been read back from the rows. */
  private readonly loaded = new Set<string>();
  /**
   * Agents Dispatch is stopping on purpose. Tearing the session down fails
   * the prompt in flight, and the engine says so as an error; while the
   * agent is here, that error is the stop and is recorded as one.
   */
  private readonly stopping = new Set<string>();
  /**
   * The open turn's reply since its last tool call, bounded: an engine that
   * answers a spent quota with a notice, not an error, is read from it.
   */
  private readonly replyTail = new Map<
    string,
    { messageId?: string; text: string }
  >();
  private turnBlocks: TurnBlocks | null = null;

  constructor(
    private readonly store: StreamStore,
    private readonly logger?: {
      warn: (obj: Record<string, unknown>, msg: string) => void;
    }
  ) {}

  /**
   * The stream is blocks only: a turn is a block from the moment it opens.
   * The block store is the service's; the recorder tells it when a turn
   * opens (and gets the block's id to keep on the turn row) and when it
   * settles (so the block takes the answer as its text).
   */
  setTurnBlocks(turnBlocks: TurnBlocks): void {
    this.turnBlocks = turnBlocks;
  }

  private authenticationRequired?: (agentId: string) => Promise<void>;
  /** Told when a turn fails because the engine's sign-in lapsed. */
  onAuthenticationRequired(listener: (agentId: string) => Promise<void>) {
    this.authenticationRequired = listener;
  }

  private async openTurnBlock(
    agentId: string,
    row: StreamEventRow,
    prompt: PromptSource
  ): Promise<void> {
    if (!this.turnBlocks) return;
    const blockId = await this.turnBlocks.started({
      agentId,
      turnRow: row,
      prompt,
    });
    if (!blockId) return;
    // Routing can finish after stop/archive/restart has already settled the
    // durable turn. Attach only the pointer, preserving that settlement.
    const updated = await this.store.patchTurnPayload(row.id, { blockId });
    row.payload = updated.payload;
    if (row.payload.state === "settled") {
      await this.settleTurnBlock(agentId, updated);
    }
  }

  private async beforeSettled(
    agentId: string,
    row: StreamEventRow
  ): Promise<Partial<TurnPayload> | null> {
    if (!this.turnBlocks?.beforeSettled) return null;
    try {
      return await this.turnBlocks.beforeSettled({ agentId, turnRow: row });
    } catch {
      // Extra settle data is optional; the turn must settle regardless.
      return null;
    }
  }

  private async settleTurnBlock(
    agentId: string,
    row: StreamEventRow
  ): Promise<void> {
    if (!this.turnBlocks) return;
    await this.turnBlocks.settled({ agentId, turnRow: row });
  }

  setCwd(agentId: string, cwd: string): void {
    this.cwd.set(agentId, cwd);
  }

  /**
   * Move the root of a session this recorder still relativises against.
   * A session its host's exit dropped stays dropped until the next start.
   */
  updateCwd(agentId: string, cwd: string): void {
    if (this.cwd.has(agentId)) this.cwd.set(agentId, cwd);
  }

  /**
   * The open turn is in-memory state, and this process may not be the one
   * that opened it: after a server restart the host replays into a fresh
   * recorder. Read the newest turn row once per agent so a settle event
   * lands on the turn it belongs to. Its stored block pointer is authoritative:
   * reconnect must not re-home a legacy turn or response while it is open.
   */
  private async ensureLoaded(agentId: string): Promise<void> {
    if (this.loaded.has(agentId)) return;
    this.loaded.add(agentId);
    if (this.openTurn.has(agentId)) return;
    const open = await this.store.openTurn(agentId);
    if (open) this.openTurn.set(agentId, open);
  }

  async handle(event: DriverEvent): Promise<void> {
    await this.ensureLoaded(event.agentId);
    switch (event.type) {
      case "message_chunk":
      case "tool_call":
      case "tool_call_update":
      case "plan":
      case "compaction":
      case "compaction_summary_chunk":
      case "notice":
      case "context_usage":
        return this.handleOutput(event.agentId, event);
      case "settings":
      case "commands":
      case "session_info":
      case "permissions":
        return;

      case "steered": {
        await this.turnBlocks?.steering?.(event);
        const open = this.openTurn.get(event.agentId);
        if (!open) return;
        const payload = open.payload as TurnPayload;
        const next = {
          ...payload,
          steering: [
            ...(payload.steering ?? []),
            {
              source: event.source ?? systemPromptSource(event.text),
              at: new Date().toISOString(),
              ...(event.receiptId ? { receiptId: event.receiptId } : {}),
            },
          ],
        };
        await this.store.updatePayload(open.id, next);
        open.payload = next;
        return;
      }
      case "prompt_delivered":
        await this.turnBlocks?.steering?.(event);
        return;
      case "steering_picked_up": {
        await this.turnBlocks?.steering?.(event);
        const open = this.openTurn.get(event.agentId);
        if (
          !open ||
          event.source?.source !== "chat" ||
          !event.source.userMessage
        )
          return;
        const payload = open.payload as TurnPayload;
        // Initial prompt receipts and repeated/replayed pickups are not new replies.
        if (
          !payload.steering?.some((s) => s.receiptId === event.receiptId) ||
          payload.responseReceipts?.includes(event.receiptId) ||
          payload.pendingResponse?.receiptId === event.receiptId
        )
          return;
        await this.closeText(event.agentId);
        const prior = payload.pendingResponse;
        const priorSource = prior?.source;
        const source =
          priorSource?.source === "chat"
            ? {
                ...event.source,
                chatMessageIds: [
                  ...new Set([
                    ...(priorSource.chatMessageIds ?? [
                      priorSource.chatMessageId,
                    ]),
                    ...(event.source.chatMessageIds ?? [
                      event.source.chatMessageId,
                    ]),
                  ]),
                ],
              }
            : event.source;
        const next = {
          ...payload,
          ...(prior
            ? {
                responseReceipts: [
                  ...(payload.responseReceipts ?? []),
                  prior.receiptId,
                ],
              }
            : {}),
          pendingResponse: { receiptId: event.receiptId, source },
        } satisfies TurnPayload;
        await this.store.updatePayload(open.id, next);
        open.payload = next;
        return;
      }

      case "turn": {
        if (event.state === "started") {
          // A text tail that arrived after the previous prompt settled opened
          // its own assistant row under that turn; close it so this turn's
          // reply starts a row of its own.
          await this.closeText(event.agentId);
          this.stopping.delete(event.agentId);
          this.replyTail.delete(event.agentId);
          // A retry still offered on an earlier failed turn no longer
          // applies once the conversation moves on; its entry drops it.
          const passed = await this.store.closeOpenRetries(event.agentId);
          for (const row of passed) {
            await this.settleTurnBlock(event.agentId, row);
          }
          // Normal delivery supplies the source explicitly. If an event lacks
          // it, record an internal turn without interpreting its prompt text.
          let prompt: PromptSource =
            event.origin === "engine"
              ? { source: "engine", text: event.text }
              : (event.source ?? systemPromptSource(event.text));
          if (prompt.source === "engine" && !prompt.after) {
            // Preserve the preceding block as source context. The service
            // gives every newly opened turn its own home-root destination.
            const previous = await this.store.lastTurn(event.agentId);
            const after = previous?.payload.blockId;
            if (typeof after === "string") prompt = { ...prompt, after };
          }
          const row = await this.store.append(event.agentId, "turn", {
            state: "started",
            prompt,
            ...(event.model ? { model: event.model } : {}),
            ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          } satisfies TurnPayload);
          this.openTurn.set(event.agentId, row);
          await this.openTurnBlock(event.agentId, row, prompt);
          return;
        }
        await this.closeText(event.agentId);
        // A prompt the stop tore down reports the teardown as its error.
        const cut = !!event.error && this.stopping.has(event.agentId);
        const error = cut ? STOPPED_ON_REQUEST : event.error;
        const open = this.openTurn.get(event.agentId);
        const endedAt = new Date().toISOString();
        const reply = this.replyTail.get(event.agentId)?.text;
        this.replyTail.delete(event.agentId);
        const limit =
          cut || event.stopReason === "cancelled"
            ? null
            : usageLimitStop({
                error: event.error,
                errorKind: event.errorKind,
                resetsAt: event.resetsAt,
                reply,
                endedAt,
              });
        if (open) {
          const retryable =
            !cut &&
            !limit &&
            !!event.error &&
            RETRYABLE_ERROR_KINDS.has(event.errorKind ?? "");
          // Only a clean finish: an error or a cancel (which the turn
          // reads as interrupted) gets no extra settle data.
          const clean = !error && !limit && event.stopReason !== "cancelled";
          const extra = clean
            ? await this.beforeSettled(event.agentId, open)
            : null;
          // A stop or restart can settle the turn while the hook ran (it is
          // outside this agent's event chain); that settlement stands.
          if (clean && this.openTurn.get(event.agentId) !== open) return;
          const updated = await this.store.patchTurnPayload(open.id, {
            ...extra,
            state: "settled",
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
            ...(error ? { error } : limit ? { error: limit.message } : {}),
            ...(limit
              ? { errorKind: QUOTA_EXHAUSTED, resetsAt: limit.resetsAt }
              : event.errorKind && !cut
                ? { errorKind: event.errorKind }
                : {}),
            ...(retryable ? { retry: "open" as const } : {}),
            ...(event.usage ? { tokens: turnTokens(event.usage) } : {}),
            endedAt,
          } satisfies Partial<TurnPayload>);
          this.openTurn.delete(event.agentId);
          open.payload = updated.payload;
          if (!cut && event.errorKind === AUTHENTICATION_REQUIRED)
            void this.authenticationRequired?.(event.agentId).catch(() => {});
          await this.settleTurnBlock(event.agentId, updated);
        }
        if (event.error && !cut) {
          await this.appendStatus(event.agentId, event.error);
        }
        return;
      }
      case "exit": {
        this.replyTail.delete(event.agentId);
        await this.closeText(event.agentId);
        this.cwd.delete(event.agentId);
        // The child is gone, so the turn it was running can never settle
        // through the prompt path; settle it here or the view spins forever.
        const stopping = this.stopping.has(event.agentId);
        const open = this.openTurn.get(event.agentId);
        if (open) {
          const updated = await this.store.patchTurnPayload(open.id, {
            state: "settled",
            ...(stopping
              ? { error: STOPPED_ON_REQUEST }
              : event.expected
                ? { stopReason: "cancelled" }
                : { error: "the agent exited before the turn settled" }),
            endedAt: new Date().toISOString(),
          } satisfies Partial<TurnPayload>);
          this.openTurn.delete(event.agentId);
          open.payload = updated.payload;
          await this.settleTurnBlock(event.agentId, updated);
        }
        if (stopping || event.expected || event.code === 0) return;
        const how =
          event.code === null ? `signal ${event.signal}` : `code ${event.code}`;
        const detail = event.stderrTail ? `: ${event.stderrTail}` : "";
        await this.appendStatus(
          event.agentId,
          `the agent exited with ${how}${detail}`
        );
        return;
      }
      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }

  /** A status row's text comes from the engine (an RPC error, a stderr tail): bound it. */
  private async appendStatus(agentId: string, message: string): Promise<void> {
    await this.store.append(agentId, "status", {
      message: boundOutput(message, STATUS_MAX_BYTES).text,
    });
  }

  /**
   * Before a session starts: settle rows a previous process left open (a
   * turn interrupted by a server restart has no in-memory state here).
   */
  async reconcile(agentId: string): Promise<number> {
    this.loaded.add(agentId);
    this.openTurn.delete(agentId);
    this.stopping.delete(agentId);
    const cut = await this.store.settleInterrupted(
      agentId,
      INTERRUPTED_BY_RESTART
    );
    for (const row of cut) await this.settleTurnBlock(agentId, row);
    return cut.length;
  }

  /**
   * Dispatch is about to stop the agent on purpose (stop, archive). Until
   * its next turn or session, whatever the teardown does to the turn in
   * flight settles it as stopped rather than failed.
   */
  beginStop(agentId: string): void {
    this.stopping.add(agentId);
  }

  isStopping(agentId: string): boolean {
    return this.stopping.has(agentId);
  }

  /**
   * After a deliberate stop: settle whatever the stopped host left open as
   * stopped, and let each cut turn's block say so.
   */
  async settleStopped(agentId: string): Promise<number> {
    this.stopping.add(agentId);
    await this.closeText(agentId);
    this.openTurn.delete(agentId);
    const cut = await this.store.settleInterrupted(agentId, STOPPED_ON_REQUEST);
    for (const row of cut) await this.settleTurnBlock(agentId, row);
    return cut.length;
  }

  /**
   * When the agent's newest turn ended because Dispatch restarted, the
   * time it was cut; null when it ended any other way.
   */
  async lastTurnInterruptedByRestartAt(agentId: string): Promise<Date | null> {
    const last = await this.store.lastTurnSettlement(agentId);
    if (!last || last.error !== INTERRUPTED_BY_RESTART) return null;
    const at = last.endedAt ? Date.parse(last.endedAt) : NaN;
    return Number.isFinite(at) ? new Date(at) : new Date(0);
  }

  /** Write any buffered text for the agent now (tests and shutdown). */
  async flush(agentId: string): Promise<void> {
    const state = this.open.get(agentId);
    if (!state) return;
    for (const kind of ["assistant", "thought"] as const) {
      const current = state[kind];
      if (current) await this.write(kind, current, true);
    }
  }

  private projectLocations(
    agentId: string,
    locations:
      | readonly { path: string; line?: number | null }[]
      | null
      | undefined
  ): ToolPayload["locations"] {
    const cwd = this.cwd.get(agentId);
    return (locations ?? []).slice(0, LOCATIONS_MAX).map((l) => {
      const relative =
        cwd && (l.path === cwd || l.path.startsWith(`${cwd}${path.sep}`))
          ? path.relative(cwd, l.path) || "."
          : l.path;
      return l.line != null
        ? { path: relative, line: l.line }
        : { path: relative };
    });
  }

  private async handleOutput(
    agentId: string,
    update: Extract<
      SessionEvent,
      {
        type:
          | "message_chunk"
          | "tool_call"
          | "tool_call_update"
          | "plan"
          | "compaction"
          | "compaction_summary_chunk"
          | "notice"
          | "context_usage";
      }
    >
  ): Promise<void> {
    switch (update.type) {
      case "message_chunk":
        return this.appendText(
          agentId,
          update.stream,
          update.part.type === "text" ? update.part.text : "",
          update.messageId
        );
      case "tool_call": {
        this.replyTail.delete(agentId);
        await this.closeText(agentId);
        const { diff, terminalOutput, truncated } = projectToolContent(
          update.content
        );
        const input = boundInput(update.input);
        const parentToolCallId = update.parentId;
        const payload: ToolPayload = {
          toolKind: update.kind,
          title: boundTitle(update.title),
          status: update.status ?? "pending",
          locations: this.projectLocations(agentId, update.locations),
          diff,
          terminalOutput,
          ...(truncated ? { truncated: true } : {}),
          ...(input !== undefined ? { input } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
        };
        await this.store.upsertByKey(agentId, "tool_call", update.id, payload);
        return;
      }
      case "tool_call_update": {
        // An update for a call we never saw start still gets a row, so a
        // late-joining feed shows the settled call.
        const existing =
          (await this.store.getByKey(agentId, "tool_call", update.id)) ??
          (await this.store.append(agentId, "tool_call", {}, update.id));
        const prev = existing.payload as Partial<ToolPayload>;
        const projected = update.content
          ? projectToolContent(update.content)
          : null;
        const truncated =
          (projected?.truncated ?? false) || prev.truncated === true;
        const title = boundTitle(update.title ?? prev.title ?? "");
        const next: ToolPayload = {
          toolKind: update.kind ?? prev.toolKind ?? "other",
          title,
          status: update.status ?? prev.status ?? "pending",
          locations: update.locations
            ? this.projectLocations(agentId, update.locations)
            : (prev.locations ?? []),
          diff: projected?.diff ?? prev.diff ?? null,
          terminalOutput:
            projected?.terminalOutput ?? prev.terminalOutput ?? null,
          ...(truncated ? { truncated: true } : {}),
          ...(update.input !== undefined
            ? { input: boundInput(update.input) }
            : prev.input !== undefined
              ? { input: prev.input }
              : {}),
          ...(prev.parentToolCallId
            ? { parentToolCallId: prev.parentToolCallId }
            : {}),
        };
        await this.store.updatePayload(existing.id, next);
        return;
      }
      case "plan":
        return this.writePlan(agentId, update.entries);
      case "context_usage":
        return this.writeUsage(agentId, update);
      case "notice":
        return this.writeNotice(agentId, update);
      case "compaction":
        return this.writeCompaction(agentId, update);
      case "compaction_summary_chunk":
        return this.appendCompactionSummary(agentId, update);
      default: {
        const exhaustive: never = update;
        return exhaustive;
      }
    }
  }

  private async writeNotice(
    agentId: string,
    update: Extract<SessionEvent, { type: "notice" }>
  ): Promise<void> {
    await this.store.append(agentId, "notice", {
      severity: update.severity,
      title: boundTitle(update.title),
      ...(update.description
        ? {
            description: boundOutput(update.description, STATUS_MAX_BYTES).text,
          }
        : {}),
    });
  }
  private async writeCompaction(
    agentId: string,
    update: Extract<SessionEvent, { type: "compaction" }>
  ): Promise<void> {
    const id = update.id.slice(0, COMPACTION_ID_MAX_CHARS);
    const existing = await this.store.getByKey(agentId, "compaction", id);
    if (!existing) await this.closeText(agentId);
    const prev = (existing?.payload ?? {}) as Partial<CompactionPayload>;
    const summary =
      update.summary === undefined
        ? null
        : boundOutput(update.summary, TEXT_MAX_BYTES);
    const error = update.error === undefined ? prev.error : update.error;
    await this.store.upsertByKey(agentId, "compaction", id, {
      status: update.status,
      summary: summary?.text ?? prev.summary ?? "",
      ...(error && update.status === "failed"
        ? { error: boundOutput(error, STATUS_MAX_BYTES).text }
        : {}),
      ...((summary ? summary.truncated : prev.truncated)
        ? { truncated: true }
        : {}),
    } satisfies CompactionPayload);
  }
  private async appendCompactionSummary(
    agentId: string,
    update: Extract<SessionEvent, { type: "compaction_summary_chunk" }>
  ): Promise<void> {
    const id = update.id.slice(0, COMPACTION_ID_MAX_CHARS);
    const text = update.text;
    if (!text) return;
    const existing = await this.store.getByKey(agentId, "compaction", id);
    if (!existing) await this.closeText(agentId);
    const prev = (existing?.payload ?? {}) as Partial<CompactionPayload>;
    if (prev.truncated) return;
    const bounded = boundOutput((prev.summary ?? "") + text, TEXT_MAX_BYTES);
    await this.store.upsertByKey(agentId, "compaction", id, {
      status: prev.status ?? "in_progress",
      summary: bounded.text,
      ...(prev.error ? { error: prev.error } : {}),
      ...(bounded.truncated ? { truncated: true } : {}),
    });
  }

  /** One plan row per turn, keyed by the turn row, rewritten as the list changes. */
  async writePlan(
    agentId: string,
    entries: readonly {
      content: string;
      status: string;
      priority?: string;
    }[]
  ): Promise<void> {
    const open = this.openTurn.get(agentId);
    const key = open ? `plan:${open.id}` : "plan:pre";
    const payload: PlanPayload = {
      entries: entries.slice(0, PLAN_MAX_ENTRIES).map((e) => ({
        content: boundOutput(e.content, PLAN_ENTRY_MAX_BYTES).text,
        status: e.status,
        priority: e.priority ?? "medium",
      })),
    };
    await this.store.upsertByKey(agentId, "plan", key, payload);
  }

  /** The live turn carries the engine's newest usage; nothing else stores it. */
  private async writeUsage(
    agentId: string,
    update: {
      used: number;
      size: number;
      cost?: { amount: number; currency: string } | null;
    }
  ): Promise<void> {
    const open = this.openTurn.get(agentId);
    if (!open) return;
    const prev = open.payload as TurnPayload;
    const next: TurnPayload = {
      ...prev,
      usage: {
        used: update.used,
        size: update.size,
        ...(update.cost
          ? {
              cost: {
                amount: update.cost.amount,
                currency: update.cost.currency,
              },
            }
          : {}),
      },
    };
    open.payload = next as Record<string, unknown>;
    await this.store.updatePayload(open.id, next);
  }

  private payloadFor(kind: TextKind, current: OpenText, streaming: boolean) {
    const truncated = current.truncated ? { truncated: true } : {};
    return kind === "assistant"
      ? { text: current.text, streaming, ...truncated }
      : { text: current.text, ...truncated };
  }

  private async write(
    kind: TextKind,
    current: OpenText,
    streaming: boolean
  ): Promise<void> {
    if (current.flushTimer) {
      clearTimeout(current.flushTimer);
      current.flushTimer = null;
    }
    if (current.written === current.text && streaming) return;
    current.written = current.text;
    const payload = this.payloadFor(kind, current, streaming);
    current.writing = current.writing
      .catch(() => {})
      .then(() => this.store.updatePayload(current.row.id, payload));
    await current.writing;
  }

  private async appendText(
    agentId: string,
    kind: TextKind,
    delta: string,
    messageId?: string
  ): Promise<void> {
    if (!delta) return;
    if (kind === "assistant") {
      await this.startResponse(agentId);
      // Only the last message: a new one starts the tail over.
      const tail = this.replyTail.get(agentId);
      const same =
        tail && (!messageId || !tail.messageId || tail.messageId === messageId);
      this.replyTail.set(agentId, {
        messageId: messageId ?? tail?.messageId,
        text: ((same ? tail.text : "") + delta).slice(-4_096),
      });
    }
    const state = this.open.get(agentId) ?? {};
    const other: TextKind = kind === "assistant" ? "thought" : "assistant";
    if (state[other]) await this.closeText(agentId, other);
    let current = state[kind];
    if (messageId && current?.messageId && current.messageId !== messageId) {
      await this.closeText(agentId, kind);
      current = undefined;
    }
    if (!current) {
      const row = await this.store.append(
        agentId,
        kind,
        kind === "assistant"
          ? { text: delta, streaming: true }
          : { text: delta }
      );
      current = {
        row,
        messageId,
        text: delta,
        truncated: false,
        written: delta,
        flushTimer: null,
        writing: Promise.resolve(),
      };
      state[kind] = current;
      this.open.set(agentId, state);
      return;
    }
    if (messageId) current.messageId = messageId;
    if (current.truncated) return;
    current.text += delta;
    if (Buffer.byteLength(current.text, "utf8") > TEXT_MAX_BYTES) {
      const bounded = boundOutput(current.text, TEXT_MAX_BYTES);
      current.text = bounded.text;
      current.truncated = true;
      await this.write(kind, current, true);
      return;
    }
    if (!current.flushTimer) {
      const pending = current;
      current.flushTimer = setTimeout(() => {
        pending.flushTimer = null;
        void this.write(kind, pending, true).catch(() => {});
      }, FLUSH_INTERVAL_MS);
      current.flushTimer.unref?.();
    }
  }

  private async startResponse(agentId: string): Promise<void> {
    const open = this.openTurn.get(agentId);
    const payload = open?.payload as TurnPayload | undefined;
    const pending = payload?.pendingResponse;
    if (!open || !payload || !pending) return;
    this.replyTail.delete(agentId);
    const previousBlockId = open.payload.blockId;
    const blockId = await this.turnBlocks?.responseStarted?.({
      agentId,
      turnRow: open,
      prompt: pending.source,
      receiptId: pending.receiptId,
    });
    const { pendingResponse: _pending, ...rest } = payload;
    const next = {
      ...rest,
      responseReceipts: [
        ...(payload.responseReceipts ?? []),
        pending.receiptId,
      ],
      ...(blockId
        ? {
            blockId,
            responsePrompt: pending.source,
            responseStartSeq: await this.store.nextSeq(agentId),
          }
        : {}),
    };
    // Keep the boundary retryable if its durable pointer write fails. The
    // block insertion is deterministic, so re-entering can safely reuse it.
    await this.store.updatePayload(open.id, next);
    open.payload = next;
    if (blockId && typeof previousBlockId === "string") {
      await this.turnBlocks?.responseSplit?.({ agentId, previousBlockId });
    }
  }

  private async closeText(agentId: string, only?: TextKind): Promise<void> {
    const state = this.open.get(agentId);
    if (!state) return;
    for (const kind of ["assistant", "thought"] as const) {
      if (only && kind !== only) continue;
      const current = state[kind];
      if (!current) continue;
      await this.write(kind, current, false);
      delete state[kind];
    }
    if (!state.assistant && !state.thought) this.open.delete(agentId);
  }
}
