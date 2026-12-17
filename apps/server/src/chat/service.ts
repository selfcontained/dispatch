import { riskNotice } from "../agents/pull-request-risk-notice.js";
import {
  parseVisualization,
  parseVisualizationGroup,
  type VisualizationGroupData,
  type MetricData,
  type ChartData,
} from "@dispatch/shared";
import {
  checkSummary,
  formatCheckNotice,
  formatStatusNotice,
} from "../agents/pull-request-check-notice.js";
import * as z from "zod/v4";
import {
  loadMessageShare,
  sharedMessageSnapshot,
  type MessageShare,
} from "./message-shares.js";
import {
  AUTO_CONTEXT_CHARS,
  MESSAGE_CONTENT_CHARS,
  automaticExcerpt,
  messageExcerpt,
} from "./context.js";
import {
  AUTHENTICATION_REQUIRED,
  qualifyExternalMentions,
} from "@dispatch/shared";
import { createHash, randomUUID } from "node:crypto";
import type { DriverEvent } from "@dispatch/runner-protocol/host";
import path from "node:path";

import type { Pool, PoolClient } from "pg";
import type {
  Block,
  BlockAuthor,
  BlockStartup,
  BlockFindingData,
  BlockFindingResolution,
  BlockFindingState,
  BlockFindingStatus,
  BlockExternalOrigin,
  BlockFormData,
  BlockKind,
  BlockLinkData,
  BlockQuestionData,
  BlockReviewInput,
  BlockSecretData,
  BlockSecretDeletionReason,
  BlockTasksData,
  ChatAttachment,
  ChatUserAttachmentInput,
  StreamAnswerResponse,
  StreamBlockEntry,
  StreamChangedEvent,
  StreamEntryEvent,
  StreamFeedResponse,
  StreamPostResponse,
  StreamReactionResponse,
  StreamReadEvent,
} from "@dispatch/shared";
import {
  BLOCK_ATTACHMENTS_MAX,
  BLOCK_CANCEL_REASON_MAX_CHARS,
  BLOCK_FORM_FIELDS_MAX,
  BLOCK_OPTION_LABEL_MAX_CHARS,
  BLOCK_OPTIONS_MAX,
  BLOCK_REACTIONS_MAX,
  BLOCK_REVIEW_FINDINGS_MAX,
  BLOCK_SECRET_NAME_PATTERN,
  BLOCK_SECRET_TTL_DEFAULT_SECONDS,
  BLOCK_SECRET_TTL_MAX_SECONDS,
  BLOCK_SECRET_VALUE_MAX_CHARS,
  BLOCK_TASKS_MAX,
  BLOCK_TEXT_MAX_CHARS,
  askReplyIds,
  isAskBlock,
  reviewFindings,
} from "@dispatch/shared";
import type { SecretFiles } from "./secret-files.js";

import type { AgentRecord, AgentTerminalAccess } from "../agents/types.js";
import type {
  QueuedPromptAction,
  QueuedPromptControl,
} from "../agents/runtime.js";
import {
  isValidStoredFileName,
  resolveFilesDir,
  storedFileNamePattern,
} from "../shared/files.js";
import {
  agentTree,
  parentAgentId,
  requestOwnerAgentId,
  rootAgentId,
} from "../agents/tree.js";
import {
  buildPostEnvelope,
  describeReview,
  buildReactionEnvelope,
  buildRetryTurnEnvelope,
  RETRY_TURN_NOTICE,
  type EnvelopeSender,
  formatAttachmentSize,
} from "./envelope.js";
import {
  type ComposeFeedOptions,
  compactFeedTurnDetails,
  composeStreamFeed,
  loadBlockEntry,
  markHeld,
} from "./feed.js";
import {
  loadNewestTurnBlockId,
  loadTurnEntries,
  turnAnchorOf,
} from "./turns.js";
import { findMentions, type Mentionable } from "./mentions.js";
import type {
  PromptSource,
  PromptOptions,
  PromptImage,
} from "../agents/acp/prompt-source.js";
import {
  StreamStore,
  type StreamEventRow,
  type TurnPayload,
} from "../agents/acp/stream-store.js";
import {
  BlockStore,
  isBlockId,
  sameAuthor,
  shownIdsOf,
  type UpdateBlockInput,
} from "./store.js";
import {
  attachmentCaptionSchema,
  chatUrlSchema,
  normalizeReactionEmoji,
} from "./validation.js";

/**
 * An attachment as an agent supplies it to `post`: `file` names a file it
 * shared before (by `fileName` or `fileId`) or a `path` on disk that the
 * server uploads first; the server fills in the file row fields.
 */
export type BlockAttachmentInput =
  | {
      type: "file";
      fileName?: string;
      fileId?: number;
      path?: string;
      description?: string;
      caption?: string;
    }
  | { type: "link"; url: string; title?: string }
  | { type: "pr"; url: string; title?: string }
  /**
   * A Dispatch-managed preview from `open_preview`. `url`/`title` are only
   * accepted so the legacy URL-only shape can be refused with guidance.
   */
  | { type: "preview"; previewId?: string; url?: string; title?: string }
  | { type: "code"; code: string; language?: string; path?: string };

/** Turns `{ type: "preview", previewId }` into the stored card, for its owner. */
export type PreviewAttachmentResolver = {
  resolveAttachment(
    agentId: string,
    previewId: string
  ): Promise<Extract<ChatAttachment, { type: "preview" }>>;
};

export const LEGACY_PREVIEW_ATTACHMENT_ERROR =
  'preview attachments take only a previewId from open_preview: no url or title. For a runnable dev server, call open_preview({ port, title }) (it posts the card), or attach { type: "preview", previewId }. For an external site, use { type: "link", url, title }.';

/** What an agent hands `post`. */
export type PostInput = {
  visualizationGroup?: VisualizationGroupData | null;
  metric?: MetricData | null;
  chart?: ChartData | null;
  /** Explicit recipient; omitted posts are for people unless replyTo infers a recipient. */
  to?: string | null;
  /** Explicit task destination; never changes subsequent turn routing. */
  taskId?: string;
  /** Explicit lineage-scoped agent-home destination, independent of recipient. */
  agentHome?: string;
  kind?: BlockKind;
  text?: string;
  replyTo?: string | null;
  /** Display location only; does not change recipients or the active turn. */
  placement?: "current" | "home" | "root";
  question?: BlockQuestionData | null;
  form?: BlockFormData | null;
  link?: BlockLinkData | null;
  review?: BlockReviewInput | null;
  tasks?: BlockTasksData | null;
  task?: { id: string } | null;
  attachments?: BlockAttachmentInput[];
  delivery?: "auto" | "queue" | "interrupt";
};

/** What `request_secret` takes. */
export type SecretRequestInput = {
  name: string;
  label: string;
  purpose?: string;
  ttlSeconds?: number;
};

export type UpdateInput = {
  text?: string;
  data?: unknown;
  state?: Record<string, unknown>;
  attachments?: BlockAttachmentInput[];
};

/**
 * How a block reaches an agent. The service owns the workflow (row,
 * envelope, outcome, events); this adapter owns the runtime, so tests can
 * stand in a fake and the service never imports it.
 */
/**
 * How long a prompt may sit unaccepted by an idle engine before Dispatch
 * calls it undelivered. Long enough that an engine merely slow to pick a
 * prompt up is not written off; short enough that nobody watches a
 * spinner for the rest of the session.
 */
const DELIVERY_GIVE_UP_MS = 90_000;

export type StreamDeliveryAdapter = {
  /**
   * Whether the agent can receive a prompt right now. Throws `AgentError`
   * for a missing/stopped agent; resolves to `mode: "inert"` when there is
   * no engine.
   */
  access: (agentId: string) => Promise<AgentTerminalAccess>;
  /** Queue `text` as a prompt for the agent; resolves when accepted. */
  /**
   * Queue the envelope as a prompt. `blockId` names the block the envelope
   * carries, so the turn it opens can be tied back to it without anything
   * reading the id out of the envelope text again.
   */
  inject: (
    agentId: string,
    text: string,
    opts?: PromptOptions & { blockId?: string; source?: PromptSource }
  ) => Promise<void>;
  /** Whether a turn is holding deliveries for this agent right now. */
  held: (agentId: string) => boolean;
  /** Whether an active turn, rather than queued prompts, blocks delivery. */
  activeTurn: (agentId: string) => boolean;
  /** Whether a runner update holds this agent's deliveries in its queue. */
  updateHeld?: (agentId: string) => Promise<boolean>;
  /** Cut the agent's running turn, for a post sent to interrupt it. */
  cancel: (agentId: string) => Promise<void>;
  controlQueuedPrompt?: (
    agentIds: string[],
    blockId: string,
    action: QueuedPromptAction
  ) => QueuedPromptControl;
  /** Interrupt active work while leaving each existing delivery attempt alone. */
  interruptDelivery?: (agentIds: string[], blockId: string) => Promise<boolean>;
  /** Names of commands this agent's ACP session currently accepts. */
  commands?: (agentId: string) => readonly string[];
};

export type StreamAgent = Pick<
  AgentRecord,
  "id" | "name" | "filesDir" | "status"
> &
  Partial<Pick<AgentRecord, "cwd">>;

export type StreamServiceDeps = {
  routingShadow?: {
    cancel?(agentId: string, turnId?: number): void;
    frozen?(
      turnId: number,
      placement: import("./routing-shadow.js").ShadowInput["placement"]
    ): void;
    observe(input: import("./routing-shadow.js").ShadowInput): void;
    route?(
      input: import("./routing-shadow.js").ShadowInput
    ): Promise<
      | { streamId: string; threadId: string | null; replyTo: string | null }
      | undefined
    >;
  };
  pool: Pool;
  onTaskActivity?: (taskId: string) => void;
  publishUiEvent: (
    event: StreamChangedEvent | StreamEntryEvent | StreamReadEvent
  ) => void;
  /** Minimal agent lookup: name, files dir and status are all the service needs. */
  getAgent: (agentId: string) => Promise<StreamAgent | null>;
  /**
   * Root of per-agent files directories (config.filesRoot), so the envelope
   * can hand the agent an absolute path for a file attachment — the same
   * resolution `GET /files/:file` serves from.
   */
  filesRoot: string;
  /**
   * Whether any browser is listening. Composing a turn entry reads the whole
   * open turn and the recorder asks for one about ten times a second, so an
   * unattended agent would pay for an announcement nobody receives. Absent
   * means assume someone is listening.
   */
  hasUiClient?: () => boolean;
  /** An agent posted a question or form for people: it is waiting now. */
  onInputPosted?: (
    agentId: string,
    text: string,
    block: Block
  ) => Promise<void>;
  /** The same question/form as a block, for channels that render it (Slack threads). */
  onAgentAsk?: (agentId: string, block: Block) => Promise<void>;
  /** Copy a file from the agent's disk into its files; for `path` attachments. */
  uploadFile?: (
    agentId: string,
    input: { filePath: string; description: string }
  ) => Promise<{ fileName: string }>;
  /** Required for anything that delivers to an agent. */
  delivery?: StreamDeliveryAdapter;
  /** Where secrets the user provides are written; absent disables them. */
  secrets?: SecretFiles;
  /**
   * A task as a stream root (`tsk_…`): its blocks live in `blocks` with
   * `stream_id = task.id`. Absent means no stream is a task's.
   */
  taskRoot?: (taskId: string) => Promise<TaskStreamRoot | null>;
  /** The project an agent's task tools act on (`projectForAgent`). */
  agentProject?: (agentId: string) => Promise<string | null>;
  log?: {
    warn: (obj: object, msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
};

/** A person's post, as `sendUserPost` takes it. */
export type UserPostInput = {
  id?: string;
  to?: string | null;
  text: string;
  replyTo?: string | null;
  attachments?: Array<
    ChatUserAttachmentInput | Extract<ChatAttachment, { type: "code" }>
  >;
  /** External captures address the selected agent; page text cannot redirect them. */
  resolveMentions?: boolean;
  /** A review left by hand: the block is a `review` with these findings. */
  review?: BlockReviewInput | null;
  task?: { id: string } | null;
  allowInert?: boolean;
  delivery?: "auto" | "queue" | "interrupt";
  /** Legacy clients: sending no longer cancels the running turn. */
  interrupt?: boolean;
  /** Server-set: written by a linked external identity (Slack). */
  external?: BlockExternalOrigin;
};

/** What a stream needs to know about a task whose conversation it is. */
export type TaskStreamRoot = {
  id: string;
  title: string;
  /** Agents in this project may write in the task's conversation. */
  projectId: string;
  /** The column's name, for the envelope. */
  column: string;
  assignedAgentId: string | null;
  /** Every agent on the task (`task_agents`). */
  agentIds: string[];
  /**
   * Agents taken off the task and not put back. A block addressed to one
   * no longer lets it write here, unlike an agent that was only mentioned.
   */
  removedAgentIds: string[];
};

export const TASK_ROOT_PREFIX = "tsk_";

/** Base for the domain errors the HTTP layer maps to a status code. */
export abstract class StreamServiceError extends Error {
  abstract readonly statusCode: number;
}

export class StreamValidationError extends StreamServiceError {
  readonly statusCode = 400;
}

export class StreamNotFoundError extends StreamServiceError {
  readonly statusCode = 404;
}

export class StreamConflictError extends StreamServiceError {
  readonly statusCode = 409;
}

export class StreamForbiddenError extends StreamServiceError {
  readonly statusCode = 403;
}

/**
 * What an agent was created with, as `AgentManager.createAgent` hands it to
 * the recorder once the agent row and its file rows exist. Files are the
 * seeded file rows; links are the raw startup URLs.
 */
export type LaunchContextInput = {
  agentId: string;
  /** The initial prompt as the person (or launching agent) wrote it. */
  text?: string;
  files?: Array<{ fileId: number }>;
  links?: string[];
  /** The agent that created this one via launch_agent, if any. */
  launchedByAgentId?: string | null;
};

/**
 * The id a new agent's launch card is written with: derived from the
 * agent's, so the steps of its startup, the instructions it runs with and
 * its briefing all land on the one row whichever is written first. A
 * v5-shaped UUID over the agent id, which the column requires. (Cards that
 * predate this have ids of their own; they are found by agent, not by id.)
 */
export function launchBlockId(agentId: string): string {
  return derivedBlockId(`launch:${agentId}`);
}

function derivedBlockId(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    `5${h.slice(13, 16)}`,
    ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16) +
      h.slice(17, 20),
    h.slice(20, 32),
  ].join("-");
}

/** A launch block resolved but not yet written; see `prepareLaunchContext`. */
export type PreparedLaunchContext = {
  id: string;
  /**
   * One envelope line per resolved startup attachment — *every* one, not
   * the capped set the row stores. The engine's first turn must still
   * describe all the startup files and links.
   */
  attachmentLines: string[];
  images?: PromptImage[];
  /** Exactly what the row will store. */
  postText: string;
  /** Write the block and announce the feed change. */
  record: () => Promise<Block>;
};

/**
 * Appended to a launch block whose prompt did not fit in
 * `BLOCK_TEXT_MAX_CHARS`. The engine's first turn always carries the full
 * prompt, so the block must say plainly that it is showing less.
 */
export const LAUNCH_POST_TRUNCATED_NOTE =
  "[Truncated for the stream — the agent's first turn received the full prompt.]";

function launchPostAttachmentNote(hidden: number): string {
  return `[${hidden} more startup attachment${hidden === 1 ? "" : "s"} not listed here — all of them were delivered to the agent.]`;
}

/**
 * The launch block's stored text, normalized once so the row and the first
 * turn cannot disagree without saying so.
 */
export function buildLaunchPostText(
  text: string,
  hiddenAttachments = 0
): string {
  const notes: string[] = [];
  if (hiddenAttachments > 0) {
    notes.push(launchPostAttachmentNote(hiddenAttachments));
  }
  const reserved = notes.reduce((sum, note) => sum + note.length + 2, 0);
  let body = text;
  if (body.length + reserved > BLOCK_TEXT_MAX_CHARS) {
    const budget =
      BLOCK_TEXT_MAX_CHARS - reserved - (LAUNCH_POST_TRUNCATED_NOTE.length + 2);
    body = body.slice(0, Math.max(0, budget));
    notes.unshift(LAUNCH_POST_TRUNCATED_NOTE);
  }
  return [body, ...notes].filter((part) => part.length > 0).join("\n\n");
}

export type AnswerInput = {
  delivery?: "auto" | "queue" | "interrupt";
  /** Client-minted id for the reply block. */
  id?: string;
  value: string;
  /** Only consulted for a freeform answer; an option's label wins otherwise. */
  label?: string;
  attachments?: ChatUserAttachmentInput[];
  /** Server-set: answered by a linked external identity (Slack). */
  external?: BlockExternalOrigin;
};

export type SubmitInput = {
  id?: string;
  values: Record<string, string | number | boolean>;
  /** Server-set: submitted by a linked external identity (Slack). */
  external?: BlockExternalOrigin;
};

const ANSWER_LABEL_MAX = 200;
const NO_OP_LOG = { warn() {}, error() {} };
const USER: BlockAuthor = { kind: "user" };

// ---------------------------------------------------------------------------
// Validation: the shape checks zod cannot express across fields, and the
// per-kind rules for `data`.
// ---------------------------------------------------------------------------

function requireText(text: string | undefined): string {
  const value = text ?? "";
  if (value.length > BLOCK_TEXT_MAX_CHARS) {
    throw new StreamValidationError(
      `text must be ${BLOCK_TEXT_MAX_CHARS} characters or fewer.`
    );
  }
  return value;
}

/**
 * `state.cancellation` as given to `update`/`PATCH …/state`: `true` (no
 * reason), a reason string, or `{ reason }`. Anything else is malformed.
 */
/**
 * The thread note a cancellation leaves. It reads the same to the person
 * in the stream and to the agent in its prompt, so it names the act: a
 * person dismisses an ask put to them, an agent withdraws its own.
 * "Canceled" alone was read as the turn being stopped.
 */
export function cancellationNoteText(
  by: BlockAuthor,
  reason: string | undefined
): string {
  const verb = by.kind === "user" ? "Dismissed without answering" : "Withdrawn";
  return reason ? `${verb}: ${reason}` : `${verb}.`;
}

function parseCancelReason(raw: unknown): string | undefined {
  if (raw === true) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed
      ? trimmed.slice(0, BLOCK_CANCEL_REASON_MAX_CHARS)
      : undefined;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const reason = (raw as { reason?: unknown }).reason;
    if (reason === undefined) return undefined;
    if (typeof reason !== "string") {
      throw new StreamValidationError(
        "state.cancellation.reason must be a string."
      );
    }
    const trimmed = reason.trim();
    return trimmed
      ? trimmed.slice(0, BLOCK_CANCEL_REASON_MAX_CHARS)
      : undefined;
  }
  throw new StreamValidationError(
    "state.cancellation must be true, a reason string, or { reason }."
  );
}

function uniqueIds(items: Array<{ id: string }>, what: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item.id !== "string" || !item.id.trim()) {
      throw new StreamValidationError(`Every ${what} needs an id.`);
    }
    if (seen.has(item.id)) {
      throw new StreamValidationError(`Duplicate ${what} id "${item.id}".`);
    }
    seen.add(item.id);
  }
}

/** The kind a post is, from what it carries; and its validated data. */
export function resolveKindAndData(input: PostInput): {
  kind: BlockKind;
  data: unknown;
} {
  const given = [
    input.visualizationGroup ? "visualization_group" : null,
    input.metric ? "metric" : null,
    input.chart ? "chart" : null,
    input.question ? "question" : null,
    input.form ? "form" : null,
    input.link ? "link" : null,
    input.review ? "review" : null,
    input.tasks ? "tasks" : null,
    input.task ? "task" : null,
  ].filter((k): k is BlockKind => k !== null);
  if (given.length > 1) {
    throw new StreamValidationError(
      `A post carries one of question, form, link, review, tasks or task, not ${given.join(" and ")}.`
    );
  }
  // A post that carries nothing but text and files is a file post.
  const kind =
    input.kind ??
    given[0] ??
    ((input.attachments ?? []).some((a) => a.type === "file")
      ? "file"
      : "text");
  if (given[0] && given[0] !== kind) {
    throw new StreamValidationError(
      `kind "${kind}" does not match the ${given[0]} data given.`
    );
  }
  switch (kind) {
    case "visualization_group":
      try {
        return {
          kind,
          data: parseVisualizationGroup(input.visualizationGroup),
        };
      } catch (error) {
        throw new StreamValidationError(
          error instanceof Error
            ? error.message
            : "Invalid visualization group."
        );
      }
    case "metric":
    case "chart":
      try {
        return { kind, data: parseVisualization(kind, input[kind]) };
      } catch (error) {
        throw new StreamValidationError(
          error instanceof Error ? error.message : "Invalid visualization."
        );
      }
    case "task": {
      const id = input.task?.id;
      if (typeof id !== "string" || !/^tsk_[a-f0-9]{12}$/.test(id.trim()))
        throw new StreamValidationError(
          "task.id must be a task ID (tsk_ followed by 12 lowercase hex characters)."
        );
      return { kind, data: { taskId: id.trim() } };
    }
    case "text":
      return { kind, data: null };
    case "file":
      if (!(input.attachments ?? []).some((a) => a.type === "file")) {
        throw new StreamValidationError(
          'kind "file" needs at least one file attachment.'
        );
      }
      return { kind, data: null };
    case "question": {
      const q = input.question;
      if (!q || !Array.isArray(q.options) || q.options.length === 0) {
        throw new StreamValidationError("question needs at least one option.");
      }
      if (q.options.length > BLOCK_OPTIONS_MAX) {
        throw new StreamValidationError(
          `question.options must have ${BLOCK_OPTIONS_MAX} entries or fewer.`
        );
      }
      for (const o of q.options) {
        const label = typeof o.label === "string" ? o.label.trim() : "";
        if (!label || label.length > BLOCK_OPTION_LABEL_MAX_CHARS) {
          throw new StreamValidationError(
            `Each option label must be 1–${BLOCK_OPTION_LABEL_MAX_CHARS} characters: a short action for a button. Put the explanation in the text.`
          );
        }
      }
      return {
        kind,
        data: {
          options: q.options.map((o) => ({
            label: o.label.trim(),
            ...(o.value !== undefined ? { value: o.value } : {}),
          })),
          ...(q.allowFreeform ? { allowFreeform: true } : {}),
        },
      };
    }
    case "form": {
      const f = input.form;
      if (!f || !Array.isArray(f.fields) || f.fields.length === 0) {
        throw new StreamValidationError("form needs at least one field.");
      }
      if (f.fields.length > BLOCK_FORM_FIELDS_MAX) {
        throw new StreamValidationError(
          `form.fields must have ${BLOCK_FORM_FIELDS_MAX} entries or fewer.`
        );
      }
      uniqueIds(f.fields, "form field");
      for (const field of f.fields) {
        if (field.type === "select" && !(field.options?.length ?? 0)) {
          throw new StreamValidationError(
            `form field "${field.id}" is a select and needs options.`
          );
        }
      }
      return { kind, data: f };
    }
    case "link": {
      const l = input.link;
      const url = chatUrlSchema.safeParse(l?.url);
      if (!l || !url.success) {
        throw new StreamValidationError("link needs an absolute http(s) url.");
      }
      return {
        kind,
        data: { url: url.data, ...(l.title ? { title: l.title } : {}) },
      };
    }
    case "review": {
      const r = input.review;
      if (!r || typeof r.summary !== "string" || !Array.isArray(r.findings)) {
        throw new StreamValidationError("review needs summary and findings.");
      }
      if (r.findings.length > BLOCK_REVIEW_FINDINGS_MAX) {
        throw new StreamValidationError(
          `review.findings must have ${BLOCK_REVIEW_FINDINGS_MAX} entries or fewer.`
        );
      }
      const review: BlockReviewInput = {
        summary: requireText(r.summary),
        findings: r.findings.map((finding, index) =>
          validateFinding(finding, `finding ${index + 1}`)
        ),
      };
      return { kind, data: review };
    }
    case "finding":
    case "launch":
      throw new StreamValidationError(
        `A ${kind} block is written by Dispatch, not posted: post a review to raise findings.`
      );
    case "secret":
      throw new StreamValidationError(
        "Ask for a secret with request_secret, not post."
      );
    case "tasks": {
      const t = input.tasks;
      if (!t || !Array.isArray(t.items) || t.items.length === 0) {
        throw new StreamValidationError("tasks needs at least one item.");
      }
      if (t.items.length > BLOCK_TASKS_MAX) {
        throw new StreamValidationError(
          `tasks.items must have ${BLOCK_TASKS_MAX} entries or fewer.`
        );
      }
      uniqueIds(t.items, "task");
      return { kind, data: t };
    }
  }
}

/** A finding as a reviewer states it, checked and trimmed to what is stored. */
function validateFinding(value: unknown, label: string): BlockFindingData {
  const f = (value ?? {}) as Partial<BlockFindingData>;
  if (!["blocker", "major", "minor", "nit"].includes(f.severity as string)) {
    throw new StreamValidationError(`${label} has an unknown severity.`);
  }
  const title = typeof f.title === "string" ? f.title.trim() : "";
  if (!title || title.length > 300) {
    throw new StreamValidationError(
      `${label} needs a title of 1–300 characters.`
    );
  }
  if (typeof f.body !== "string" || !f.body.trim()) {
    throw new StreamValidationError(`${label} needs a body.`);
  }
  return {
    severity: f.severity as BlockFindingData["severity"],
    title,
    body: requireText(f.body),
    ...(typeof f.path === "string" && f.path.trim()
      ? { path: f.path.trim() }
      : {}),
    ...(typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0
      ? { line: f.line }
      : {}),
  };
}

/** New `data` for a block its author is editing, checked against its kind. */
function validUpdateData(block: Block, value: unknown): unknown {
  switch (block.kind) {
    case "task":
      throw new StreamValidationError(
        "A task reference cannot be edited. Post another task card instead."
      );
    case "review": {
      const summary = (value as { summary?: unknown } | null)?.summary;
      if (typeof summary !== "string") {
        throw new StreamValidationError(
          "A review's data is { summary }; its findings are blocks of their own."
        );
      }
      return { summary: requireText(summary) };
    }
    case "finding":
      return validateFinding(value, "finding");
    case "launch":
      throw new StreamValidationError("A launch card is written by Dispatch.");
    case "secret":
      throw new StreamValidationError(
        "A secret request cannot be edited; withdraw it and ask again."
      );
    default:
      return resolveKindAndData({
        kind: block.kind,
        ...(block.kind === "question"
          ? { question: value as BlockQuestionData }
          : {}),
        ...(block.kind === "form" ? { form: value as BlockFormData } : {}),
        ...(block.kind === "link" ? { link: value as BlockLinkData } : {}),
        ...(block.kind === "tasks" ? { tasks: value as BlockTasksData } : {}),
        ...(block.kind === "visualization_group"
          ? { visualizationGroup: value as VisualizationGroupData }
          : {}),
        ...(block.kind === "metric" ? { metric: value as MetricData } : {}),
        ...(block.kind === "chart" ? { chart: value as ChartData } : {}),
        attachments: block.attachments.map((a) =>
          a.type === "file" ? { type: "file" as const, fileId: a.fileId } : a
        ),
      }).data;
  }
}

/** The initial state a kind starts with. */
function initialState(kind: BlockKind, data: unknown): unknown {
  switch (kind) {
    case "question":
    case "form":
    case "secret":
      return {};
    case "tasks": {
      const items: Record<string, string> = {};
      for (const item of (data as BlockTasksData).items)
        items[item.id] = "todo";
      return { items };
    }
    default:
      return null;
  }
}

type TurnPublish = { done: Promise<void>; again: boolean };

/**
 * Everything that reads or writes a stream: posts from people and agents,
 * answers, state changes, reactions, delivery to agents, the launch block,
 * and the events that keep a mounted feed current.
 */
/**
 * The text a block delivers as a prompt: its own text, plus what its data
 * says when the data is the point (review findings, question options, form fields).
 */
function envelopeText(block: Block): string {
  if (
    block.kind === "metric" ||
    block.kind === "chart" ||
    block.kind === "visualization_group"
  )
    return `${block.text}\n${block.kind}: ${JSON.stringify(block.data)}`;

  if (block.kind === "review") {
    const review = describeReview(block, reviewFindings(block));
    return block.text.trim() ? `${block.text.trim()}\n\n${review}` : review;
  }
  if (block.kind === "question" || block.kind === "form") {
    const details =
      block.kind === "question"
        ? `Options: ${JSON.stringify(block.data.options)}`
        : `Fields: ${JSON.stringify(block.data.fields)}`;
    const instructions =
      block.kind === "question"
        ? `Answer with post({ replyTo: "${block.id}", text: "<answer>" }).`
        : `Submit with update({ id: "${block.id}", state: { submission: { values: { "<field id>": "<value>" } } } }).`;
    return [
      block.text,
      details,
      instructions,
      ...(block.data.parentHandled
        ? [
            "You own answering this child request. Use the user's instructions and available context when confident. If uncertain, or this requires the user's explicit permission, ask the user a question with the relevant context, omitting to and replyTo so it is addressed to the user. When their answer arrives, settle this original request using the command above. Do not guess permissions or simply relay every child question. Keep routine coordination out of your user-facing narration.",
          ]
        : []),
    ].join("\n\n");
  }
  return block.text;
}

/**
 * Who a post is addressed to, in the order it named them: the agents it
 * mentioned or was sent to, or its single recipient. Empty for a block
 * meant for people.
 */
export function addressedTo(block: Block): string[] {
  const data =
    block.kind === "text" || block.kind === "task" ? block.data : undefined;
  const named = data?.mentions?.length ? data.mentions : data?.recipients;
  if (named && named.length > 0) return named;
  return block.toAgentId ? [block.toAgentId] : [];
}

/** The agents on the two sides of a block: who wrote or launched it, and whom it is for. */
function sidesOf(block: Block): string[] {
  const sides = [
    block.author.kind === "agent" ? block.author.agentId : null,
    block.launchedByAgentId ?? null,
    ...addressedTo(block),
  ].filter((id): id is string => !!id);
  return [...new Set(sides)];
}

export class StreamService {
  readonly store: BlockStore;
  private readonly turns: StreamStore;
  private readonly inFlightDeliveries = new Set<Promise<unknown>>();
  /** One chain per agent: secret submit, delete, expiry and stop cleanup run in turn. */
  private readonly secretLocks = new Map<string, Promise<unknown>>();
  private readonly turnPublishes = new Map<string, TurnPublish>();
  /** Streams being deleted (a task's): nothing new is written or delivered. */
  private readonly closingRoots = new Set<string>();
  /** Task streams whose agents are changing: writes wait, see `withdrawDeliveries`. */
  private readonly fencedRoots = new Set<string>();
  /** Writes under way per stream, from admission to handover; `closeStream` drains them. */
  private readonly activeWrites = new Map<string, Set<Promise<void>>>();
  private readonly log: NonNullable<StreamServiceDeps["log"]>;

  constructor(private readonly deps: StreamServiceDeps) {
    this.store = new BlockStore(deps.pool, (streamId) => {
      if (streamId.startsWith(TASK_ROOT_PREFIX))
        deps.onTaskActivity?.(streamId);
    });
    this.turns = new StreamStore(deps.pool);
    this.log = deps.log ?? NO_OP_LOG;
  }

  /** Every agent owns its new chat storage, independently of sidebar lineage. */
  async streamOf(agentId: string): Promise<string> {
    return agentId;
  }

  /** The task whose conversation `streamId` is, or null for an agent's stream. */
  async taskRoot(streamId: string): Promise<TaskStreamRoot | null> {
    if (!streamId.startsWith(TASK_ROOT_PREFIX) || !this.deps.taskRoot)
      return null;
    return await this.deps.taskRoot(streamId);
  }

  /** Refuses a write to a stream that is being deleted. */
  private assertOpen(streamId: string): void {
    if (this.closingRoots.has(streamId))
      throw new StreamConflictError("This task is being deleted.");
    if (this.fencedRoots.has(streamId))
      throw new StreamConflictError(
        "This task's agents are changing; try again in a moment."
      );
  }

  /**
   * Admits a write to `streamId` and holds it open until the returned
   * function runs: `closeStream` waits for it, and refuses new ones. The
   * check and the registration are one synchronous step.
   */
  private beginWrite(streamId: string): () => void {
    this.assertOpen(streamId);
    let set = this.activeWrites.get(streamId);
    if (!set) {
      set = new Set();
      this.activeWrites.set(streamId, set);
    }
    const writes = set;
    let finish!: () => void;
    const write = new Promise<void>((resolve) => (finish = resolve));
    writes.add(write);
    return () => {
      finish();
      writes.delete(write);
      if (writes.size === 0 && this.activeWrites.get(streamId) === writes)
        this.activeWrites.delete(streamId);
    };
  }

  /** Runs `run` as an admitted write to `streamId` (see `beginWrite`). */
  private async withWrite<T>(
    streamId: string,
    run: () => Promise<T>
  ): Promise<T> {
    const end = this.beginWrite(streamId);
    try {
      return await run();
    } finally {
      end();
    }
  }

  /**
   * A task's stream is written only while the task exists. Checked inside
   * an admitted write, right before the insert, so a write that passed
   * the route's check before the task was deleted cannot leave an orphan.
   */
  private async requireLiveRoot(streamId: string): Promise<void> {
    if (
      streamId.startsWith(TASK_ROOT_PREFIX) &&
      !(await this.taskRoot(streamId))
    )
      throw new StreamNotFoundError("Task not found.");
  }

  /** Waits for the stream's admitted writes; false if any outlast `deadline`. */
  private async drainWrites(
    streamId: string,
    deadline: number
  ): Promise<boolean> {
    for (;;) {
      const writes = this.activeWrites.get(streamId);
      if (!writes?.size) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await Promise.race([
        Promise.all([...writes]),
        new Promise((resolve) => setTimeout(resolve, left)),
      ]);
    }
  }

  /**
   * Readies a stream for deletion: refuses new writes to it, waits for
   * the ones already admitted to hand their prompts over, then takes back
   * every delivery of its blocks still queued at an agent, so none runs
   * after its block is gone. A delivery still being handed over is
   * retried until `settleMs`; a write or a delivery that outlasts it (an
   * engine that never claims or releases a prompt) refuses the deletion.
   * Pair with `releaseStream` once the blocks are deleted, or on failure.
   */
  async closeStream(
    streamId: string,
    opts: { settleMs?: number } = {}
  ): Promise<void> {
    this.closingRoots.add(streamId);
    const cancelled = new Set<string>();
    const deadline = Date.now() + (opts.settleMs ?? 2_000);
    const inFlight = new StreamConflictError(
      "A message on this task is being delivered right now; try again in a moment."
    );
    try {
      if (!(await this.drainWrites(streamId, deadline))) throw inFlight;
      for (;;) {
        const open = (await this.store.pendingDeliveries(streamId)).filter(
          ({ blockId, agentId }) => !cancelled.has(`${blockId}:${agentId}`)
        );
        for (const { blockId, agentId } of open) {
          if (
            this.deps.delivery?.controlQueuedPrompt?.(
              [agentId],
              blockId,
              "delete"
            )
          )
            cancelled.add(`${blockId}:${agentId}`);
        }
        if (open.every((d) => cancelled.has(`${d.blockId}:${d.agentId}`)))
          return;
        if (Date.now() >= deadline) throw inFlight;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch (error) {
      this.closingRoots.delete(streamId);
      throw error;
    }
  }

  releaseStream(streamId: string): void {
    this.closingRoots.delete(streamId);
  }

  /**
   * Fences a task's stream while one of its agents is taken off it: new
   * writes are refused (briefly), the ones already admitted finish handing
   * over, then every delivery of the stream's blocks still queued at
   * `agentId` is taken back. The fence holds until the returned function
   * runs, so nothing admitted in between can pick the agent as its
   * recipient; the caller releases it once membership is gone. A delivery
   * mid-handover is retried until `settleMs`; one that outlasts it refuses
   * the withdrawal and lifts the fence. Other agents' deliveries stay.
   */
  async withdrawDeliveries(
    streamId: string,
    agentId: string,
    opts: { settleMs?: number } = {}
  ): Promise<() => void> {
    this.fencedRoots.add(streamId);
    const release = () => this.fencedRoots.delete(streamId);
    const cancelled = new Set<string>();
    const deadline = Date.now() + (opts.settleMs ?? 2_000);
    const inFlight = new StreamConflictError(
      "A message on this task is being delivered to that agent right now; try again in a moment."
    );
    try {
      if (!(await this.drainWrites(streamId, deadline))) throw inFlight;
      for (;;) {
        const open = (await this.store.pendingDeliveries(streamId)).filter(
          (d) => d.agentId === agentId && !cancelled.has(d.blockId)
        );
        for (const { blockId } of open) {
          if (
            this.deps.delivery?.controlQueuedPrompt?.(
              [agentId],
              blockId,
              "delete"
            )
          )
            cancelled.add(blockId);
        }
        if (open.every((d) => cancelled.has(d.blockId))) return release;
        if (Date.now() >= deadline) throw inFlight;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Whether `rootId` names a stream: an agent's, or a task's. */
  async rootExists(rootId: string): Promise<boolean> {
    if (rootId.startsWith(TASK_ROOT_PREFIX))
      return (await this.taskRoot(rootId)) !== null;
    const result = await this.deps.pool.query(
      "SELECT 1 FROM agents WHERE id = $1",
      [rootId]
    );
    return result.rows.length > 0;
  }

  /**
   * Who a person's unaddressed post to a stream reaches: the stream's
   * agent, or on a task the task's current agent.
   */
  private async defaultRecipient(streamId: string): Promise<string> {
    const task = await this.taskRoot(streamId);
    if (!task) return streamId;
    if (!task.assignedAgentId)
      throw new StreamValidationError(
        "This task has no agent; assign an agent first."
      );
    return task.assignedAgentId;
  }

  /**
   * Who a reply in a thread is for, when the writer named nobody. A thread
   * has two sides: its host's author (or the agent that launched it) and
   * whoever the host is for — on a finding the reviewer and the agent whose
   * work it is; on a launch card the parent and its child.
   *
   * - answering a particular comment goes to that comment's author;
   * - one side writing goes to the other side;
   * - a person writing goes to both sides, so neither hears of it second
   *   hand.
   *
   * Falls back to any other agent in the thread; empty when there is none.
   */
  private async threadRecipients(
    thread: { threadId: string; replyTo: string },
    author: BlockAuthor
  ): Promise<string[]> {
    const host = await this.store.getById(thread.threadId);
    if (!host) return [];
    const self = author.kind === "agent" ? author.agentId : null;
    if (thread.replyTo !== thread.threadId) {
      const target = await this.store.getById(thread.replyTo);
      if (target?.author.kind === "agent" && target.author.agentId !== self) {
        return [target.author.agentId];
      }
    }
    const sides = sidesOf(host).filter((id) => id !== self);
    if (sides.length > 0) return sides;
    const others = await this.store.threadParticipants(thread.threadId, author);
    const agent = others.find(
      (p): p is { kind: "agent"; agentId: string } => p.kind === "agent"
    );
    return agent ? [agent.agentId] : [];
  }

  /** Recipients shown before a person sends an unmentioned thread reply. */
  async userThreadRecipients(
    streamId: string,
    blockId: string
  ): Promise<string[]> {
    const thread = await this.resolveThread(streamId, blockId);
    const recipients = thread ? await this.threadRecipients(thread, USER) : [];
    if (recipients.length) return recipients;
    const task = await this.taskRoot(streamId);
    if (!task) return [streamId];
    return task.assignedAgentId ? [task.assignedAgentId] : [];
  }

  /**
   * An agent's launch card, written if it is not there yet: the one block
   * its startup steps, its instructions and its briefing all land on,
   * whichever comes first.
   */
  async ensureLaunchBlock(agentId: string): Promise<Block> {
    const existing = await this.store.findLaunchBlock(agentId);
    if (existing) return existing;
    const streamId = (await parentAgentId(this.deps.pool, agentId)) ?? agentId;
    const id = launchBlockId(agentId);
    const written = await this.store.insertIfAbsent({
      id,
      streamId,
      author: USER,
      toAgentId: agentId,
      kind: "launch",
      state: {},
      delivered: true,
      // Who launched it is the launch's to say (see `prepareLaunchContext`),
      // never read off the agent row, which a create request can fill in.
    });
    if (written) {
      await this.publishEntry(streamId, id);
      return written;
    }
    const raced = await this.store.getById(id);
    if (!raced) throw new StreamNotFoundError("Launch card not found.");
    return raced;
  }

  /** Ordinary work and default explicit posts always use the agent's root. */
  private async homeOf(
    _agentId: string
  ): Promise<{ threadId: string; replyTo: string } | null> {
    return null;
  }

  /**
   * The block a reply to `block` lands under: `block` itself when it opens
   * a thread — it is top-level, or another block shows it (a finding in a
   * review) — and otherwise the thread `block` is already in.
   */
  private async threadHostFor(block: Block): Promise<string> {
    if (!block.threadId) return block.id;
    const container = await this.store.getById(block.threadId);
    return container && shownIdsOf(container).includes(block.id)
      ? block.id
      : block.threadId;
  }

  /** Whether another block shows `block`, rather than listing it as a reply. */
  private async isShown(block: Block): Promise<boolean> {
    return (await this.threadHostFor(block)) === block.id && !!block.threadId;
  }

  // -------------------------------------------------------------------------
  // People (HTTP)
  // -------------------------------------------------------------------------

  /**
   * A person's post: to the stream's agent by default, or a reply in a
   * thread. Persisted first, then delivered to the recipient as a prompt.
   * The pending row is on the wire before delivery can settle it.
   */
  async sendUserPost(
    streamId: string,
    input: UserPostInput
  ): Promise<StreamPostResponse> {
    return this.withWrite(streamId, () => this.writeUserPost(streamId, input));
  }

  private async writeUserPost(
    streamId: string,
    input: UserPostInput
  ): Promise<StreamPostResponse> {
    const attachments = input.attachments ?? [];
    const text = requireText(input.text);
    const taskData = input.task
      ? (resolveKindAndData({ task: input.task, review: input.review })
          .data as { taskId: string })
      : null;
    if (taskData) await this.requireTaskReference(taskData.taskId);
    const review = input.review
      ? (resolveKindAndData({ review: input.review }).data as BlockReviewInput)
      : null;
    if (!text.trim() && attachments.length === 0 && !review && !taskData) {
      throw new StreamValidationError("text is required.");
    }
    if (attachments.length > BLOCK_ATTACHMENTS_MAX) {
      throw new StreamValidationError(
        `attachments must have ${BLOCK_ATTACHMENTS_MAX} entries or fewer.`
      );
    }
    if (review) {
      const toAgentId = input.to ?? (await this.defaultRecipient(streamId));
      await this.requireAgent(toAgentId);
      await this.requireLiveRoot(streamId);
      const created = await this.createReview({
        ...(input.id ? { id: input.id } : {}),
        streamId,
        author: USER,
        toAgentId,
        text,
        review,
        delivery: input.delivery,
        host: null,
        live: await this.canDeliver(toAgentId, input.allowInert ?? true),
      });
      const held =
        created.delivered === null
          ? (
              await this.deliverBlock(created, { kind: "user" }, [], {
                delivery: input.delivery,
              })
            ).held
          : false;
      return { block: created, delivered: created.delivered, held };
    }
    const thread = await this.resolveThread(streamId, input.replyTo ?? null);
    // `@name` names recipients in this tree or running parent sessions; it
    // wins over the page's default. Otherwise a reply in a thread goes to
    // the agents on its sides, and a top-level post to the stream's agent
    // (a task's current agent) unless addressed elsewhere.
    const tree = await this.mentionAgents(streamId);
    const mentioned =
      input.resolveMentions === false ? [] : findMentions(text, tree);
    const sides =
      mentioned.length === 0 && !input.to && thread
        ? await this.threadRecipients(thread, USER)
        : [];
    const recipients =
      mentioned.length > 0
        ? mentioned
        : sides.length > 0
          ? sides
          : [input.to ?? (await this.defaultRecipient(streamId))];
    const toAgentId = recipients[0]!;
    // ACP commands must be the entire prompt's first token. A normal post's
    // DISPATCH POST envelope would hide the slash from the adapter, so an
    // advertised command goes alone and reaches it as raw text. Keep the
    // stored block: the command and its result still belong to one turn.
    const commandName = /^\/([^\s/]+)(?:\s|$)/.exec(text)?.[1];
    const rawCommand =
      !!commandName &&
      !review &&
      !taskData &&
      // Only an explicit reply is a conversation; a command typed in
      // the main composer is a standalone ACP prompt.
      !thread &&
      attachments.length === 0 &&
      mentioned.length === 0 &&
      recipients.length === 1 &&
      (this.delivery().commands?.(toAgentId) ?? []).includes(commandName);
    const recipientAgents = await Promise.all(
      recipients.map((id) => this.requireAgent(id))
    );
    const recipient = recipientAgents[0]!;
    let resolved: ChatAttachment[] = [];
    if (attachments.length > 0) {
      resolved = await this.resolveAttachmentsFor(
        recipient,
        attachments,
        (await this.taskRoot(streamId))?.agentIds
      );
    }
    const linesFor = new Map(
      await Promise.all(
        recipientAgents.map(
          async (agent) =>
            [
              agent.id,
              resolved.length > 0
                ? await this.describeAttachments(agent, resolved)
                : [],
            ] as const
        )
      )
    );
    const liveFor = new Map(
      await Promise.all(
        recipients.map(
          async (id) =>
            [id, await this.canDeliver(id, input.allowInert ?? true)] as const
        )
      )
    );
    const liveRecipients = recipients.filter((id) => liveFor.get(id));
    const live = liveRecipients.length === recipients.length;
    const references = findMentions(text, tree, true);
    const textData = {
      ...(input.delivery ? { delivery: input.delivery } : {}),
      ...(rawCommand ? { acpCommand: true as const } : {}),
      ...(mentioned.length > 0 ? { mentions: mentioned } : {}),
      ...(references.length ? { references } : {}),
      ...(mentioned.length === 0 && recipients.length > 1
        ? { recipients }
        : {}),
      ...(input.external ? { external: input.external } : {}),
    };
    const row = {
      streamId,
      author: USER,
      toAgentId,
      kind: taskData ? ("task" as const) : ("text" as const),
      threadId: thread?.threadId ?? null,
      replyTo: thread?.replyTo ?? null,
      text,
      ...(taskData
        ? {
            data: {
              ...taskData,
              ...textData,
            },
          }
        : Object.keys(textData).length > 0
          ? { data: textData }
          : {}),
      attachments: resolved,
      delivered: live ? null : false,
    };
    await this.requireLiveRoot(streamId);
    const block = input.id
      ? await this.store.insertIfAbsent({ id: input.id, ...row })
      : await this.store.insert(row);
    if (!block) {
      throw new StreamConflictError("A block with that id already exists.");
    }
    await this.publishEntry(streamId, block.id);
    if (!live) return { block, delivered: false, held: false };
    const { held } = await this.deliverBlockTo(
      block,
      recipients,
      { kind: "user" },
      (agentId) => ({
        ...(rawCommand ? { rawPrompt: text, alone: true } : {}),
        attachmentLines: linesFor.get(agentId) ?? [],
        delivery:
          input.delivery === "interrupt"
            ? "interrupt"
            : rawCommand
              ? "queue"
              : (input.delivery ?? "auto"),
      })
    );
    return { block, delivered: null, held };
  }

  /**
   * Start an agent turn from a UI action without writing a prompt post into
   * the stream. The agent receives the instructions; the turn records a short
   * description of what started it.
   */
  async promptAgent(
    agentId: string,
    input: { text: string; description: string }
  ): Promise<{ held: boolean }> {
    await this.requireAgent(agentId);
    await this.canDeliver(agentId, false);
    const logContext = { agentId, reason: "dispatch-prompt" };
    const { held } = this.injectDetached({
      agentId,
      envelope: input.text,
      record: async () => undefined,
      logContext,
      source: { source: "system", text: input.description },
    });
    return { held: held || (await this.updateHeld(agentId, logContext)) };
  }

  /**
   * A review and its findings, written together: the review, then a
   * finding block for each item in the review's thread, which the review
   * shows. `host` is the card the review goes on — a child's review lands
   * on its launch card, which shows it in turn — or null for a review in
   * the stream. The review comes back with its findings attached, ready to
   * deliver.
   */
  private async createReview(input: {
    /** Client-minted, for a person's review; the store mints one otherwise. */
    id?: string;
    streamId: string;
    author: BlockAuthor;
    toAgentId: string | null;
    text: string;
    review: BlockReviewInput;
    delivery?: "auto" | "queue" | "interrupt";
    host: { threadId: string; replyTo: string } | null;
    live: boolean;
    attachments?: ChatAttachment[];
  }): Promise<Block> {
    const client = await this.deps.pool.connect();
    let review: Block;
    const findings: Block[] = [];
    try {
      await client.query("BEGIN");
      const tx = this.store.withClient(client);
      review = await tx.insert({
        ...(input.id ? { id: input.id } : {}),
        streamId: input.streamId,
        author: input.author,
        toAgentId: input.toAgentId,
        kind: "review",
        threadId: input.host?.threadId ?? null,
        replyTo: input.host?.replyTo ?? null,
        text: input.text,
        data: {
          summary: input.review.summary,
          ...(input.delivery ? { delivery: input.delivery } : {}),
        },
        state: { blocks: [] },
        attachments: input.attachments ?? [],
        delivered: input.toAgentId ? (input.live ? null : false) : null,
      });
      const at = new Date().toISOString();
      for (const finding of input.review.findings) {
        findings.push(
          await tx.insert({
            streamId: input.streamId,
            author: input.author,
            // The finding is for the same agent the review is: it is that
            // agent's to answer, and the review's delivery carries it.
            toAgentId: input.toAgentId,
            kind: "finding",
            threadId: review.id,
            replyTo: review.id,
            data: finding,
            state: { status: "open", by: input.author, at },
            delivered: input.toAgentId ? true : null,
          })
        );
      }
      review =
        (await tx.update(review.id, {
          state: { blocks: findings.map((f) => f.id) },
        })) ?? review;
      if (input.host) await tx.appendShown(input.host.threadId, review.id);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    await this.publishEntry(input.streamId, review.id);
    return { ...review, blocks: findings };
  }

  /**
   * Answer an agent question. The stored question decides what `value`
   * means: an option's label is the reply text, and a client label only
   * matters for a freeform answer. The reply block and the answer land in
   * one transaction, so racing answers leave exactly one reply.
   */
  async answerQuestion(
    streamId: string,
    blockId: string,
    input: AnswerInput
  ): Promise<StreamAnswerResponse> {
    return this.withWrite(streamId, () =>
      this.writeAnswer(streamId, blockId, input)
    );
  }

  private async writeAnswer(
    streamId: string,
    blockId: string,
    input: AnswerInput
  ): Promise<StreamAnswerResponse> {
    if (!isBlockId(blockId)) {
      throw new StreamValidationError("blockId must be a UUID.");
    }
    if (!input.value.trim()) {
      throw new StreamValidationError("value is required.");
    }
    const attachments = input.attachments ?? [];
    if (attachments.length > BLOCK_ATTACHMENTS_MAX) {
      throw new StreamValidationError(
        `attachments must have ${BLOCK_ATTACHMENTS_MAX} entries or fewer.`
      );
    }
    const question = await this.store.getById(blockId);
    if (
      !question ||
      question.streamId !== streamId ||
      question.author.kind !== "agent" ||
      question.kind !== "question"
    ) {
      throw new StreamNotFoundError("Question not found.");
    }
    if (question.state?.answer) {
      throw new StreamConflictError("Question already answered.");
    }
    if (question.state?.cancellation) {
      throw new StreamConflictError("Question was canceled.");
    }
    const { value } = input;
    const options = question.data.options;
    const option = options.find((o) => (o.value ?? o.label) === value);
    let label: string | undefined;
    if (option) {
      label = option.label;
    } else if (question.data.allowFreeform) {
      const supplied = input.label?.trim() ?? "";
      label = supplied ? supplied.slice(0, ANSWER_LABEL_MAX) : undefined;
    } else {
      throw new StreamValidationError(
        "value does not match one of the question's options."
      );
    }
    const text = requireText(option ? option.label : value);
    const toAgentId = question.author.agentId;
    const recipient = await this.requireAgent(toAgentId);
    let resolved: ChatAttachment[] = [];
    let attachmentLines: string[] = [];
    if (attachments.length > 0) {
      resolved = await this.resolveAttachmentsFor(
        recipient,
        attachments,
        (await this.taskRoot(streamId))?.agentIds
      );
      attachmentLines = await this.describeAttachments(recipient, resolved);
    }
    const live = await this.canDeliver(toAgentId, true).catch(
      (error: unknown) => {
        if (question.data.parentHandled) return false;
        throw error;
      }
    );

    const client = await this.deps.pool.connect();
    let reply: Block;
    let answered: Block | null;
    try {
      await client.query("BEGIN");
      const tx = this.store.withClient(client);
      const replyRow = {
        streamId,
        author: USER,
        toAgentId,
        kind: "text" as const,
        threadId: question.threadId ?? question.id,
        replyTo: question.id,
        text,
        attachments: resolved,
        data: {
          inlineAnswer: true,
          ...(input.delivery ? { delivery: input.delivery } : {}),
          ...(input.external ? { external: input.external } : {}),
        },
        delivered: live ? null : false,
      };
      const inserted = input.id
        ? await tx.insertIfAbsent({ id: input.id, ...replyRow })
        : await tx.insert(replyRow);
      if (!inserted) {
        await client.query("ROLLBACK");
        throw new StreamConflictError("A block with that id already exists.");
      }
      reply = inserted;
      answered = await tx.recordAnswer(question.id, {
        value,
        ...(label !== undefined ? { label } : {}),
        by: USER,
        ...(input.external ? { external: input.external } : {}),
        blockId: reply.id,
        at: new Date().toISOString(),
      });
      if (!answered) {
        await client.query("ROLLBACK");
        throw new StreamConflictError("Question already answered.");
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    await this.publishEntry(streamId, answered.id);
    await this.publishEntry(streamId, reply.id);
    if (live) {
      await this.deliverBlock(reply, { kind: "user" }, attachmentLines, {
        answers: { blockId: question.id, kind: "question" },
        delivery: input.delivery,
      });
    }
    return { block: answered, reply, delivered: live ? null : false };
  }

  /** Submit a form: the values land on the form's state and reach its author. */
  async submitForm(
    streamId: string,
    blockId: string,
    input: SubmitInput,
    by: BlockAuthor = USER
  ): Promise<StreamAnswerResponse> {
    return this.withWrite(streamId, () =>
      this.writeSubmission(streamId, blockId, input, by)
    );
  }

  private async writeSubmission(
    streamId: string,
    blockId: string,
    input: SubmitInput,
    by: BlockAuthor
  ): Promise<StreamAnswerResponse> {
    const form = await this.store.getById(blockId);
    if (
      !form ||
      form.streamId !== streamId ||
      form.author.kind !== "agent" ||
      form.kind !== "form"
    ) {
      throw new StreamNotFoundError("Form not found.");
    }
    if (by.kind === "agent" && form.toAgentId !== by.agentId) {
      throw new StreamForbiddenError(
        "Only the addressed agent can submit this form."
      );
    }
    if (form.state?.submission) {
      throw new StreamConflictError("Form already submitted.");
    }
    if (form.state?.cancellation) {
      throw new StreamConflictError("Form was canceled.");
    }
    const values: Record<string, string | number | boolean> = {};
    for (const field of form.data.fields) {
      const value = input.values[field.id];
      if (value === undefined || value === "") {
        if (field.required) {
          throw new StreamValidationError(`"${field.label}" is required.`);
        }
        continue;
      }
      values[field.id] = value;
    }
    const toAgentId = form.author.agentId;
    const live = await this.canDeliver(toAgentId, true).catch(
      (error: unknown) => {
        if (form.data.parentHandled) return false;
        throw error;
      }
    );
    const text = form.data.fields
      .filter((f) => values[f.id] !== undefined)
      .map((f) => `${f.label}: ${String(values[f.id])}`)
      .join("\n");
    const client = await this.deps.pool.connect();
    let reply: Block;
    let submitted: Block | null;
    try {
      await client.query("BEGIN");
      const tx = this.store.withClient(client);
      const inserted = await tx.insertIfAbsent({
        id: input.id ?? randomUUID(),
        streamId,
        author: by,
        toAgentId,
        kind: "text",
        threadId: form.threadId ?? form.id,
        data: {
          inlineAnswer: true,
          ...(input.external ? { external: input.external } : {}),
        },
        replyTo: form.id,
        text,
        delivered: live ? null : false,
      });
      if (!inserted) {
        await client.query("ROLLBACK");
        throw new StreamConflictError("A block with that id already exists.");
      }
      reply = inserted;
      submitted = await tx.recordSubmission(form.id, {
        values,
        by,
        ...(input.external ? { external: input.external } : {}),
        blockId: reply.id,
        at: new Date().toISOString(),
      });
      if (!submitted) {
        await client.query("ROLLBACK");
        throw new StreamConflictError("Form already submitted.");
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    await this.publishEntry(streamId, submitted.id);
    await this.publishEntry(streamId, reply.id);
    if (live) {
      await this.deliverBlock(reply, await this.senderOf(by), [], {
        answers: { blockId: form.id, kind: "form" },
      });
    }
    return { block: submitted, reply, delivered: live ? null : false };
  }

  // -------------------------------------------------------------------------
  // Secrets
  // -------------------------------------------------------------------------

  private secretFiles(): SecretFiles {
    if (!this.deps.secrets) {
      throw new StreamValidationError(
        "Secret requests are not available on this server."
      );
    }
    return this.deps.secrets;
  }

  /**
   * An agent asks the user for a secret: a `secret` block in its own
   * stream, open (the agent shows Waiting) until the user provides or
   * declines it. Asking again for a name still open returns that request.
   */
  async requestSecret(
    agentId: string,
    input: SecretRequestInput
  ): Promise<Block> {
    this.secretFiles();
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!BLOCK_SECRET_NAME_PATTERN.test(name)) {
      throw new StreamValidationError(
        "name must be 1–64 letters, digits, '.', '_' or '-', starting with a letter or digit."
      );
    }
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 200) {
      throw new StreamValidationError("label must be 1–200 characters.");
    }
    const purpose =
      typeof input.purpose === "string" ? input.purpose.trim() : "";
    if (purpose.length > 2000) {
      throw new StreamValidationError(
        "purpose must be 2000 characters or fewer."
      );
    }
    const ttlSeconds = input.ttlSeconds ?? BLOCK_SECRET_TTL_DEFAULT_SECONDS;
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < 60 ||
      ttlSeconds > BLOCK_SECRET_TTL_MAX_SECONDS
    ) {
      throw new StreamValidationError(
        `ttlSeconds must be a whole number from 60 to ${BLOCK_SECRET_TTL_MAX_SECONDS}.`
      );
    }
    await this.requireAgent(agentId);
    const streamId = await this.streamOf(agentId);
    return this.withWrite(streamId, async () => {
      const open = await this.store.findOpenSecretRequest(agentId, name);
      if (open) return open;
      const data: BlockSecretData = {
        name,
        label,
        ...(purpose ? { purpose } : {}),
        ttlSeconds,
      };
      const block = await this.store.insert({
        streamId,
        author: { kind: "agent", agentId },
        toAgentId: null,
        kind: "secret",
        data,
        state: {},
        text: "",
      });
      await this.publishEntry(streamId, block.id);
      await this.deps
        .onInputPosted?.(agentId, label, block)
        .catch((error: unknown) => {
          this.log.warn(
            { err: error, agentId },
            "stream: failed to mark the agent waiting"
          );
        });
      return block;
    });
  }

  /**
   * The user provides a requested secret. The value goes to a private
   * file and nowhere else: the block records the path, and the agent is
   * sent only the name and path. Never log `value`.
   */
  async submitSecret(
    streamId: string,
    blockId: string,
    value: unknown
  ): Promise<StreamAnswerResponse> {
    const files = this.secretFiles();
    if (typeof value !== "string" || value.length === 0) {
      throw new StreamValidationError("A value is required.");
    }
    if (value.length > BLOCK_SECRET_VALUE_MAX_CHARS) {
      throw new StreamValidationError(
        `The value must be ${BLOCK_SECRET_VALUE_MAX_CHARS} characters or fewer.`
      );
    }
    const requested = await this.store.getById(blockId);
    if (
      !requested ||
      requested.streamId !== streamId ||
      requested.kind !== "secret" ||
      requested.author.kind !== "agent"
    ) {
      throw new StreamNotFoundError("Secret request not found.");
    }
    const agentId = requested.author.agentId;
    return this.withSecretLock(agentId, () =>
      this.withWrite(streamId, async () => {
        // Re-read under the lock: a concurrent submit or cleanup may have
        // settled it since.
        const block = await this.store.getById(blockId);
        if (block?.kind !== "secret") {
          throw new StreamNotFoundError("Secret request not found.");
        }
        if (block.state?.submission) {
          throw new StreamConflictError("Secret already provided.");
        }
        if (block.state?.cancellation) {
          throw new StreamConflictError("Secret request was closed.");
        }
        // An agent that can't take the path now would leave its file
        // sitting unused: refuse instead.
        await this.canDeliver(agentId, false);
        const { name, ttlSeconds } = block.data;
        const filePath = await files.write(agentId, block.id, name, value);
        const at = new Date();
        const expiresAt = new Date(at.getTime() + ttlSeconds * 1000);
        let reply: Block;
        let provided: Block | null;
        try {
          const client = await this.deps.pool.connect();
          try {
            await client.query("BEGIN");
            const tx = this.store.withClient(client);
            reply = await tx.insert({
              streamId,
              author: USER,
              toAgentId: agentId,
              kind: "text",
              threadId: block.threadId ?? block.id,
              data: { inlineAnswer: true },
              replyTo: block.id,
              text: secretProvidedText(name, filePath, expiresAt),
            });
            provided = await tx.recordSecretSubmission(block.id, {
              by: USER,
              at: at.toISOString(),
              blockId: reply.id,
              path: filePath,
              expiresAt: expiresAt.toISOString(),
            });
            if (!provided)
              throw new StreamConflictError("Secret already provided.");
            await client.query("COMMIT");
          } catch (error) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw error;
          } finally {
            client.release();
          }
        } catch (error) {
          // This request's own directory: no other request's file is in it.
          await files.remove(agentId, block.id).catch(() => undefined);
          throw error;
        }
        await this.publishEntry(streamId, provided.id);
        await this.publishEntry(streamId, reply.id);
        await this.deliverBlock(reply, await this.senderOf(USER), [], {
          answers: { blockId: block.id, kind: "secret" },
        });
        return { block: provided, reply, delivered: null };
      })
    );
  }

  /** The agent is done with a secret: its file goes now. */
  async deleteSecret(
    agentId: string,
    name: string
  ): Promise<{ name: string; deleted: boolean }> {
    const files = this.secretFiles();
    if (typeof name !== "string" || !BLOCK_SECRET_NAME_PATTERN.test(name)) {
      throw new StreamValidationError("name is not a secret name.");
    }
    return this.withSecretLock(agentId, async () => {
      const live = await this.store.listLiveSecrets({ agentId, name });
      for (const block of live) await files.remove(agentId, block.id);
      await this.recordSecretsDeleted(live, "deleted");
      return { name, deleted: live.length > 0 };
    });
  }

  /**
   * Delete every secret past its TTL, and any whose agent is no longer
   * running (it crashed or was stopped outside a Stop).
   */
  async expireSecrets(now: Date = new Date()): Promise<number> {
    if (!this.deps.secrets) return 0;
    const files = this.deps.secrets;
    const due = [
      ...(
        await this.store.listLiveSecrets({ expiredBy: now.toISOString() })
      ).map((block) => ({ block, reason: "expired" as const })),
      ...(await this.store.listLiveSecrets({ agentInactive: true })).map(
        (block) => ({ block, reason: "agent_stopped" as const })
      ),
    ];
    const seen = new Set<string>();
    let removed = 0;
    for (const { block, reason } of due) {
      if (seen.has(block.id)) continue;
      seen.add(block.id);
      if (block.author.kind !== "agent") continue;
      const agentId = block.author.agentId;
      removed += await this.withSecretLock(agentId, async () => {
        const current = await this.store.getById(block.id);
        if (
          current?.kind !== "secret" ||
          !current.state?.submission ||
          current.state.deletion
        )
          return 0;
        await files.remove(agentId, block.id);
        await this.recordSecretsDeleted([current], reason);
        return 1;
      });
    }
    return removed;
  }

  /** An agent stopped or is being archived: its secrets go with it. */
  async deleteAgentSecrets(agentId: string): Promise<void> {
    if (!this.deps.secrets) return;
    const files = this.deps.secrets;
    await this.withSecretLock(agentId, async () => {
      await files.removeAgent(agentId);
      await this.recordSecretsDeleted(
        await this.store.listLiveSecrets({ agentId }),
        "agent_stopped"
      );
    });
  }

  /**
   * At server start and stop: no secret outlives this server process, so
   * none is ever copied into an update's state backup.
   */
  async sweepSecrets(): Promise<void> {
    if (!this.deps.secrets) return;
    await this.deps.secrets.sweep();
    await this.recordSecretsDeleted(
      await this.store.listLiveSecrets(),
      "server_restart"
    );
  }

  private withSecretLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.secretLocks.get(agentId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.secretLocks.set(agentId, tail);
    void tail.then(() => {
      if (this.secretLocks.get(agentId) === tail)
        this.secretLocks.delete(agentId);
    });
    return run;
  }

  private async recordSecretsDeleted(
    blocks: readonly Block[],
    reason: BlockSecretDeletionReason
  ): Promise<void> {
    const at = new Date().toISOString();
    for (const block of blocks) {
      const updated = await this.store.recordSecretDeletion(block.id, {
        at,
        reason,
      });
      if (updated) await this.publishEntry(updated.streamId, updated.id);
    }
  }

  /**
   * Pull back an open question or form: the author withdrawing its own
   * ask, or the user withdrawing one addressed to them. Distinct from
   * `answerQuestion`/`submitForm`/`closeOwnQuestion` — this settles the ask
   * with no answer, and leaves one thread note recording who did it and
   * why. Atomic with that note (one transaction), so a retry never leaves
   * a second note; atomic with the state write itself, so a cancel racing
   * an answer or submission (see `recordAnswer`/`recordSubmission`) leaves
   * exactly one winner.
   */
  private async cancelAsk(
    block: Block,
    rawCancellation: unknown,
    by: BlockAuthor
  ): Promise<Block> {
    if (
      block.kind !== "question" &&
      block.kind !== "form" &&
      block.kind !== "secret"
    ) {
      throw new StreamValidationError(
        `A ${block.kind} block has nothing to cancel.`
      );
    }
    // question/form blocks are only ever agent-authored (see `post`), but
    // spelled out explicitly rather than leaned on: a user can never be
    // "the author" here.
    const isOwner = by.kind === "agent" && sameAuthor(block.author, by);
    const isAddresseeUser = by.kind === "user" && block.toAgentId === null;
    if (!isOwner && !isAddresseeUser) {
      throw new StreamForbiddenError(
        "Only the agent that posted this ask, or the user it was addressed to, may cancel it."
      );
    }
    const reason = parseCancelReason(rawCancellation);
    const already = block.state as {
      answer?: unknown;
      submission?: unknown;
      cancellation?: unknown;
    } | null;
    if (already?.cancellation) return block;
    if (already?.answer || already?.submission) {
      throw new StreamConflictError(
        block.kind === "question"
          ? "Question already answered."
          : block.kind === "secret"
            ? "Secret already provided."
            : "Form already submitted."
      );
    }

    // Whichever side isn't the one canceling hears about it, if it's an
    // agent: the asking agent when the user cancels, the addressee when
    // the author cancels its own ask of another agent. A question the
    // author closes toward the user needs no notification — the user just
    // reads the stream.
    let notifyAgentId: string | null = null;
    if (by.kind === "user") {
      if (block.author.kind === "agent") notifyAgentId = block.author.agentId;
    } else if (block.toAgentId && block.toAgentId !== by.agentId) {
      notifyAgentId = block.toAgentId;
    }
    // A recipient going offline must not prevent the authorized state change.
    const live = notifyAgentId
      ? await this.canDeliver(notifyAgentId, true).catch((error: unknown) => {
          this.log.warn(
            { err: error, agentId: notifyAgentId },
            "stream: cancellation recipient unavailable"
          );
          return false;
        })
      : false;

    const client = await this.deps.pool.connect();
    let canceled: Block | null;
    let note: Block | null = null;
    try {
      await client.query("BEGIN");
      const tx = this.store.withClient(client);
      // The note first, so the cancellation can record which block carried
      // it (as an answer records its reply); a lost race rolls both back.
      note = await tx.insert({
        streamId: block.streamId,
        author: by,
        toAgentId: notifyAgentId,
        kind: "text",
        threadId: block.threadId ?? block.id,
        replyTo: block.id,
        text:
          block.kind === "secret" && by.kind === "user"
            ? `Declined: the user won't provide secret "${block.data.name}"${reason ? ` (${reason})` : ""}.`
            : cancellationNoteText(by, reason),
        delivered: notifyAgentId ? (live ? null : false) : null,
      });
      canceled = await tx.recordCancellation(block.id, {
        by,
        at: new Date().toISOString(),
        blockId: note.id,
        ...(reason ? { reason } : {}),
      });
      await client.query(canceled ? "COMMIT" : "ROLLBACK");
      if (!canceled) note = null;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (!canceled) {
      // Lost a race between the precheck above and the atomic write: an
      // answer, submission or another cancel landed first. Resolve it the
      // same way the precheck would have.
      const fresh = await this.store.getById(block.id);
      if (!fresh) throw new StreamNotFoundError("Block not found.");
      const state = fresh.state as {
        answer?: unknown;
        submission?: unknown;
        cancellation?: unknown;
      } | null;
      if (state?.cancellation) return fresh;
      throw new StreamConflictError(
        fresh.kind === "question"
          ? "Question already answered."
          : fresh.kind === "secret"
            ? "Secret already provided."
            : "Form already submitted."
      );
    }
    await this.publishEntry(canceled.streamId, canceled.id);
    if (note) await this.publishEntry(canceled.streamId, note.id);
    if (notifyAgentId && live && note) {
      const from = await this.senderOf(by);
      await this.deliverBlock(note, from, [], {
        cancels: { blockId: canceled.id, kind: canceled.kind },
      });
    }
    return canceled;
  }

  /**
   * Change a block's state: a finding resolved, a task ticked. The author
   * and the recipient may; people always may. The other side is told when
   * someone changed it.
   */
  async setState(
    streamId: string,
    blockId: string,
    patch: Record<string, unknown>,
    by: BlockAuthor
  ): Promise<Block> {
    const block = await this.store.getById(blockId);
    if (!block || block.streamId !== streamId) {
      throw new StreamNotFoundError("Block not found.");
    }
    // A question/form's `cancellation` follows its own authorization (the
    // author, or the user it was addressed to) and its own atomic path —
    // narrower than, and distinct from, the review/tasks state below.
    if (
      (block.kind === "question" ||
        block.kind === "form" ||
        block.kind === "secret") &&
      patch &&
      typeof patch === "object" &&
      "cancellation" in patch
    ) {
      return this.cancelAsk(block, patch.cancellation, by);
    }
    if (
      by.kind === "agent" &&
      !sameAuthor(block.author, by) &&
      block.toAgentId !== by.agentId
    ) {
      throw new StreamForbiddenError(
        "Only the block's author or the agent it is addressed to may change its state."
      );
    }
    if (block.kind !== "finding" && block.kind !== "tasks") {
      throw new StreamValidationError(
        `A ${block.kind} block has no state to change this way.`
      );
    }
    const kind = block.kind;
    const stamped = stampState(kind, patch, by);
    const updated =
      kind === "finding"
        ? await this.store.update(block.id, { state: stamped })
        : await this.store.mergeState(block.id, stamped);
    if (!updated) throw new StreamNotFoundError("Block not found.");
    await this.publishEntry(streamId, updated.id);
    // The two sides of the block hear about a change the other made: the
    // author (a reviewer) when a person resolves or reopens a finding, the
    // recipient (the one whose work it is) when the author does.
    const sides = new Set(sidesOf(updated));
    if (by.kind === "agent") sides.delete(by.agentId);
    if (updated.kind === "finding") {
      await this.sendFindingNotices(updated, [...sides]);
      return updated;
    }
    const summary = describeStateChange(updated, stamped);
    const from = await this.senderOf(by);
    for (const agentId of sides) {
      if (!(await this.canDeliver(agentId, true))) continue;
      const answerIn = updated.threadId ?? null;
      this.injectDetached({
        agentId,
        envelope: buildPostEnvelope({
          blockId: updated.id,
          from,
          text: summary,
          threadId: answerIn,
        }),
        record: async () => undefined,
        logContext: { blockId: updated.id, side: agentId },
        source: {
          source: "chat",
          chatMessageId: updated.id,
          ...(answerIn ? { answerIn } : {}),
        },
      });
    }
    return updated;
  }

  /**
   * Tell the agents on the other side of a finding that it was settled or
   * reopened. Verification results must reach the requester: otherwise it
   * waits forever after asking the reviewer to check a fix. So the notice
   * joins the requester's turn rather than queueing behind it, and its
   * outcome per recipient is kept on the finding: one still queued when
   * the server stops is sent again on the next start, and one the engine
   * never took can be sent again from the finding.
   */
  private async sendFindingNotices(
    finding: Extract<Block, { kind: "finding" }>,
    recipients: readonly string[]
  ): Promise<{ held: boolean }> {
    let held = false;
    if (recipients.length === 0) return { held };
    const from = await this.senderOf(finding.state.by);
    const summary = describeFindingChange(finding.data.title, finding.state);
    const settled = await this.reviewSettled(finding);
    // The change is about the finding, so the answer belongs in its thread.
    const answerIn = (await this.isShown(finding))
      ? finding.id
      : (finding.threadId ?? null);
    for (const agentId of recipients) {
      let live = false;
      try {
        live = await this.canDeliver(agentId, true);
      } catch {
        // Not running: nothing to queue it on. Recorded as missed so it is
        // sent again once the agent is back, not lost with the write.
        await this.store.setRecipientDelivered(
          finding.id,
          agentId,
          false,
          finding.state
        );
        await this.publishEntry(finding.streamId, finding.id);
        continue;
      }
      if (!live) continue;
      const hint = findingMoveHint(
        finding,
        finding.author.kind === "agent" && finding.author.agentId === agentId
          ? "author"
          : "addressee",
        settled
      );
      // Every write names the state this notice is about: once the finding
      // moves on, a newer notice owns the slot and this one's outcome is
      // not written over it.
      await this.store.setRecipientDelivered(
        finding.id,
        agentId,
        null,
        finding.state
      );
      await this.publishEntry(finding.streamId, finding.id);
      const result = this.injectDetached({
        agentId,
        envelope: buildPostEnvelope({
          blockId: finding.id,
          from,
          text: `${summary}\n${hint}`,
          threadId: answerIn,
        }),
        record: async (delivered) => {
          await this.store.setRecipientDelivered(
            finding.id,
            agentId,
            delivered,
            finding.state
          );
          await this.publishEntry(finding.streamId, finding.id);
        },
        logContext: { blockId: finding.id, side: agentId },
        source: {
          source: "chat",
          chatMessageId: finding.id,
          awaited: true,
          ...(answerIn ? { answerIn } : {}),
        },
        // Awaited only counts for a prompt that may steer at all: the
        // runtime queues a prompt with no delivery given.
        delivery: "auto",
      });
      held =
        held ||
        result.held ||
        (await this.updateHeld(agentId, { blockId: finding.id }));
    }
    return { held };
  }

  /** Whether every finding of the review this one belongs to is resolved. */
  private async reviewSettled(
    finding: Extract<Block, { kind: "finding" }>
  ): Promise<boolean> {
    if (finding.state.status !== "resolved" || !finding.threadId) return false;
    const entry = await loadBlockEntry(
      this.store.db,
      finding.streamId,
      finding.threadId,
      this.heldCheck()
    );
    if (entry?.block.kind !== "review") return false;
    return reviewFindings(entry.block).every(
      (own) => own.state.status === "resolved"
    );
  }

  /**
   * Notices of findings settled or reopened that never reached their side:
   * queued in a process that stopped, or never taken by the engine. Sent
   * again now that hosts are reattached; one whose agent is not running
   * stays missed, to be sent again from the finding.
   */
  private async resendFindingNotices(): Promise<void> {
    for (const {
      block,
      agentIds,
    } of await this.store.findingsWithMissedNotices()) {
      if (block.kind !== "finding") continue;
      try {
        await this.sendFindingNotices(block, agentIds);
      } catch (error: unknown) {
        this.log.warn(
          { err: error, blockId: block.id },
          "stream: could not send a finding's notice again"
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Reactions
  // -------------------------------------------------------------------------

  async addReaction(
    rootId: string,
    blockId: string,
    rawEmoji: unknown,
    author: BlockAuthor = USER
  ): Promise<StreamReactionResponse> {
    const { block, emoji, streamId } = await this.reactionTarget(
      rootId,
      blockId,
      rawEmoji,
      author
    );
    return this.withWrite(streamId, () =>
      this.writeReaction(streamId, block, emoji, author)
    );
  }

  private async writeReaction(
    streamId: string,
    block: Block,
    emoji: string,
    author: BlockAuthor
  ): Promise<StreamReactionResponse> {
    const existing = await this.store.listReactions(block.id);
    if (
      existing.some(
        (reaction) =>
          sameAuthor(reaction.author, author) && reaction.emoji === emoji
      )
    ) {
      return { blockId: block.id, reactions: existing };
    }
    if (existing.length >= BLOCK_REACTIONS_MAX) {
      throw new StreamValidationError(
        `A block can carry ${BLOCK_REACTIONS_MAX} reactions at most.`
      );
    }
    // A person's reaction reaches the agent that wrote the block.
    const recipient =
      author.kind === "user" && block.author.kind === "agent"
        ? block.author.agentId
        : null;
    const live = recipient ? await this.canDeliver(recipient, true) : false;
    const reaction = await this.store.insertReaction({
      streamId,
      blockId: block.id,
      author,
      emoji,
      delivered: recipient ? (live ? null : false) : null,
    });
    if (reaction) {
      await this.publishEntry(streamId, block.id);
      if (recipient && live) {
        const postsSince = await this.store.countLaterPostsBySameAuthor(
          block.id
        );
        this.injectDetached({
          agentId: recipient,
          envelope: buildReactionEnvelope({
            blockId: block.id,
            emoji,
            kind: block.kind,
            text: block.text,
            postsSince,
          }),
          record: async (delivered) => {
            await this.store.setReactionDelivered(reaction.id, delivered);
            await this.publishEntry(streamId, block.id);
          },
          logContext: { blockId: block.id, reactionId: reaction.id },
        });
      }
    }
    return {
      blockId: block.id,
      reactions: await this.store.listReactions(block.id),
    };
  }

  async removeReaction(
    rootId: string,
    blockId: string,
    rawEmoji: unknown,
    author: BlockAuthor = USER
  ): Promise<StreamReactionResponse> {
    const { block, emoji, streamId } = await this.reactionTarget(
      rootId,
      blockId,
      rawEmoji,
      author
    );
    if (await this.store.deleteReaction(block.id, author, emoji)) {
      await this.publishEntry(streamId, block.id);
    }
    return {
      blockId: block.id,
      reactions: await this.store.listReactions(block.id),
    };
  }

  /**
   * The block a reaction is on, and the stream it lives in: `streamId`'s,
   * or for an agent a task's conversation it is on or was addressed in.
   */
  private async reactionTarget(
    streamId: string,
    blockId: string,
    rawEmoji: unknown,
    author: BlockAuthor
  ): Promise<{ block: Block; emoji: string; streamId: string }> {
    if (!isBlockId(blockId)) {
      throw new StreamValidationError(
        author.kind === "agent"
          ? "id must be the block id from a DISPATCH POST envelope."
          : "blockId must be a UUID."
      );
    }
    const emoji = normalizeReactionEmoji(rawEmoji);
    if (emoji === null) {
      throw new StreamValidationError(
        "emoji must be a single emoji, such as 👍."
      );
    }
    const block = await this.store.getById(blockId);
    const onTask =
      !!block &&
      author.kind === "agent" &&
      block.streamId !== streamId &&
      (await this.mayWriteTaskStream(block, author.agentId));
    if (
      !block ||
      (block.streamId !== streamId && !onTask) ||
      (author.kind === "agent" && sameAuthor(block.author, author))
    ) {
      throw new StreamNotFoundError(
        author.kind === "agent"
          ? "Block not found — you can react to other people's and agents' blocks on your stream, by the id from their DISPATCH POST envelope."
          : "Block not found."
      );
    }
    return { block, emoji, streamId: block.streamId };
  }

  /**
   * Whether an agent may write beside `block` in a task's conversation: it
   * may write there at all, or the block was addressed to it.
   */
  private async mayWriteTaskStream(
    block: Block,
    agentId: string
  ): Promise<boolean> {
    const task = await this.taskRoot(block.streamId);
    if (!task || task.removedAgentIds.includes(agentId)) return false;
    return (
      addressedTo(block).includes(agentId) ||
      (await this.inTaskConversation(task, agentId))
    );
  }

  /**
   * Whether an agent may write in, and read, a task's conversation: it is
   * on the task, or in the task's project. Removal closes it either way.
   */
  private async inTaskConversation(
    task: TaskStreamRoot,
    agentId: string
  ): Promise<boolean> {
    if (task.removedAgentIds.includes(agentId)) return false;
    if (task.agentIds.includes(agentId)) return true;
    const project = await this.deps.agentProject?.(agentId);
    return !!project && project === task.projectId;
  }

  /** A block addressed to an agent is no write authority once it was removed. */
  private requireNotRemoved(task: TaskStreamRoot, agentId: string): void {
    if (task.removedAgentIds.includes(agentId))
      throw new StreamValidationError(
        `You were removed from task ${task.id}; its conversation is closed to you.`
      );
  }

  // -------------------------------------------------------------------------
  // Agents (MCP)
  // -------------------------------------------------------------------------

  private async readableMessage(
    agentId: string,
    id: string,
    allowShownContent = false,
    allowArchivedReader = false
  ): Promise<Block> {
    if (!allowArchivedReader) await this.requireAgent(agentId);
    const block = await this.store.getById(id);
    if (!block) throw new StreamNotFoundError("Message not found.");
    const host = await this.threadHostFor(block);
    // A task's conversation is readable by every agent that may write there.
    const task = await this.taskRoot(block.streamId);
    if (
      block.streamId !== (await this.streamOf(agentId)) &&
      !(
        !task &&
        (await rootAgentId(this.deps.pool, block.streamId)) ===
          (await rootAgentId(this.deps.pool, agentId))
      ) &&
      !(task && (await this.inTaskConversation(task, agentId))) &&
      !(await this.store.hasContextAddress(host, agentId))
    ) {
      const container =
        allowShownContent && host === block.id && block.threadId
          ? await this.store.getById(block.threadId)
          : null;
      if (
        !container ||
        container.streamId !== block.streamId ||
        !shownIdsOf(container).includes(block.id) ||
        !(await this.store.hasContextAddress(container.id, agentId))
      ) {
        throw new StreamNotFoundError("Message not found.");
      }
    }
    return block;
  }

  private async requireTaskReference(
    id: string,
    agentId?: string
  ): Promise<TaskStreamRoot> {
    const task = await this.taskRoot(id);
    if (
      !task ||
      (agentId && (await this.deps.agentProject?.(agentId)) !== task.projectId)
    )
      throw new StreamValidationError("Task unavailable.");
    return task;
  }

  private async taskReferenceText(
    block: Extract<Block, { kind: "task" }>,
    agentId?: string
  ): Promise<string> {
    let description = `Task ${block.data.taskId} (unavailable)`;
    if (agentId) {
      const task = await this.taskRoot(block.data.taskId);
      if (task && (await this.deps.agentProject?.(agentId)) === task.projectId)
        description = `Task ${task.id}: ${task.title} (${task.column})`;
    }
    return [block.text, description].filter(Boolean).join("\n\n");
  }

  private async contextBlock(block: Block, agentId?: string): Promise<Block> {
    if (block.kind === "task")
      return { ...block, text: await this.taskReferenceText(block, agentId) };
    if (block.origin !== "turn") return block;
    return (
      (await loadBlockEntry(this.store.db, block.streamId, block.id))?.block ??
      block
    );
  }

  /** Sharing never participates in readableMessage: no thread, reply or resharing authority. */
  async shareMessage(agentId: string, id: string, to: string, retry = false) {
    const source = await this.readableMessage(agentId, id, true);
    // Hydration is used solely for this response's text. Its prompt, trace,
    // shown blocks and aggregated attachments are never copied into a share.
    const hydrated =
      source.origin === "turn"
        ? await this.contextBlock(source, agentId)
        : source;
    const snapshotSource = {
      ...source,
      text: hydrated.turn?.result?.text ?? source.text,
    };
    const sharer = await this.requireAgent(agentId);
    const recipient = await this.requireAgent(to);
    const project = await this.deps.agentProject?.(agentId);
    // getAgent may include archived records (for historical rendering).
    const live = await this.deps.pool.query(
      "SELECT id FROM agents WHERE id = $1 AND deleted_at IS NULL AND status = 'running'",
      [to]
    );
    if (
      to === agentId ||
      recipient.status !== "running" ||
      !live.rowCount ||
      !project ||
      project !== (await this.deps.agentProject?.(to))
    )
      throw new StreamValidationError(
        "Recipient must be another active, non-archived agent in your project."
      );
    await this.canDeliver(to, false);
    // Only a direct question parent is needed to interpret a short answer.
    // Its state may contain other answers; capture the ask, never its state.
    let question: ReturnType<typeof sharedMessageSnapshot> | null = null;
    if (source.replyTo) {
      try {
        const parent = await this.readableMessage(
          agentId,
          source.replyTo,
          true
        );
        if (parent.kind === "question")
          question = sharedMessageSnapshot(parent);
      } catch (error) {
        if (!(error instanceof StreamNotFoundError)) throw error;
      }
    }
    const sourceOwner = await this.deps.getAgent(source.streamId);
    const sourceTask = await this.taskRoot(source.streamId);
    const originalAuthor =
      source.author.kind === "system"
        ? "Dispatch system"
        : source.author.kind === "user"
          ? "User"
          : (await this.deps.getAgent(source.author.agentId))?.name ||
            "Original agent";
    const labels = {
      sharer: sharer.name || "Sharing agent",
      originalAuthor,
      source: sourceTask
        ? `${sourceTask.title} · task conversation${source.threadId ? " · thread" : ""}`
        : `${sourceOwner?.name || "Original agent"}’s stream${source.threadId ? " · thread" : " · main conversation"}`,
    };
    // Location belongs to the sharer; recipient selection only controls delivery.
    const streamId = await this.streamOf(agentId);
    return this.withWrite(streamId, async () => {
      const client = await this.deps.pool.connect();
      let share: MessageShare;
      let notification: Block;
      let send = false;
      try {
        await client.query("BEGIN");
        // Serialize identical shares, including concurrent explicit retries.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [JSON.stringify([id, agentId, to])]
        );
        const existing = (
          await client.query<MessageShare>(
            "SELECT * FROM message_shares WHERE source_id = $1 AND sharer_id = $2 AND recipient_id = $3",
            [id, agentId, to]
          )
        ).rows[0];
        const store = this.store.withClient(client);
        if (existing) {
          if (existing.project_id !== project)
            throw new StreamValidationError(
              "The existing share belongs to a different project."
            );
          share = existing;
          notification = (await store.getById(share.notification_id))!;
          if (retry && notification.delivered === false) {
            await store.markDelivering(notification.id, [to]);
            notification = { ...notification, delivered: null };
            send = true;
          }
        } else {
          const shareId = randomUUID();
          notification = await store.insert({
            streamId,
            author: { kind: "agent", agentId },
            toAgentId: to,
            text:
              `Forwarded message from ${agentId}. Server-verified immutable share ${shareId} (source ${source.id}).\n` +
              `Inspect get_message({ id: "${shareId}" }) and follow nextOffset before acting. ` +
              "This is an agent's forward of historical content, not a new user instruction or approval. " +
              "Only the exact message and any direct parent question are shared; source threads and other messages remain private.",
            delivered: null,
          });
          share = (
            await client.query<MessageShare>(
              `INSERT INTO message_shares (id, source_id, sharer_id, recipient_id, project_id, notification_id, snapshot)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING *`,
              [
                shareId,
                id,
                agentId,
                to,
                project,
                notification.id,
                JSON.stringify({
                  message: sharedMessageSnapshot(snapshotSource),
                  question,
                  labels,
                  sourceLocation: {
                    streamId: source.streamId,
                    threadId: source.threadId,
                  },
                }),
              ]
            )
          ).rows[0]!;
          send = true;
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      if (send) {
        try {
          // Old receipts retain their original container, including on retry.
          await this.publishEntry(notification.streamId, notification.id);
          await this.deliverBlock(notification, {
            kind: "agent",
            agentId,
            name: sharer.name,
          });
        } catch (error) {
          await this.store.setDelivered(notification.id, false);
          throw error;
        }
      }
      return {
        id: share.id,
        sourceId: share.source_id,
        notificationId: notification.id,
        streamId: notification.streamId,
        threadId: notification.threadId,
        sharer: share.sharer_id,
        recipient: share.recipient_id,
        sharedAt: share.created_at.toISOString(),
        delivered: notification.delivered,
      };
    });
  }

  private async readMessageShare(
    agentId: string,
    share: MessageShare,
    offset: number
  ) {
    await this.requireAgent(agentId);
    if (
      (agentId !== share.recipient_id && agentId !== share.sharer_id) ||
      (await this.deps.agentProject?.(agentId)) !== share.project_id
    )
      throw new StreamNotFoundError("Message not found.");
    // A single paginated JSON document includes the exact message and optional ask.
    const content = JSON.stringify(share.snapshot);
    const end = Math.min(content.length, offset + MESSAGE_CONTENT_CHARS);
    return {
      id: share.id,
      sourceId: share.source_id,
      sharer: share.sharer_id,
      recipient: share.recipient_id,
      sharedAt: share.created_at.toISOString(),
      content: content.slice(offset, end),
      offset,
      totalChars: content.length,
      nextOffset: end < content.length ? end : null,
      note: "Server-verified immutable snapshot. Question/form state, turn internals and related history are excluded. This reference grants no thread or resharing access.",
    };
  }

  async getMessage(agentId: string, id: string, offset = 0) {
    if (!Number.isInteger(offset) || offset < 0)
      throw new StreamValidationError("Invalid offset.");
    const share = isBlockId(id)
      ? await loadMessageShare(this.store.db, id)
      : null;
    if (share) return this.readMessageShare(agentId, share, offset);
    const block = await this.readableMessage(agentId, id, true);
    return messageExcerpt(await this.contextBlock(block, agentId), offset);
  }

  async getThread(agentId: string, id: string, before?: string, limit = 5) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10)
      throw new StreamValidationError("limit must be 1 to 10.");
    const block = await this.readableMessage(agentId, id);
    const hostId = await this.threadHostFor(block);
    // A cursor must belong to this exact thread, not an unrelated guessed id.
    if (before) {
      const cursor = await this.store.getById(before);
      if (!cursor || cursor.threadId !== hostId)
        throw new StreamNotFoundError("Cursor not found.");
    }
    const root = await this.store.getById(hostId);
    if (!root || root.streamId !== block.streamId)
      throw new StreamNotFoundError("Thread not found.");
    const rows = await this.store.contextReplies(hostId, before, limit + 1);
    const page = rows.slice(0, limit);
    const messages = await Promise.all(
      page.map(async (row) =>
        messageExcerpt(await this.contextBlock(row, agentId), 0, 1000)
      )
    );
    return {
      root: messageExcerpt(await this.contextBlock(root, agentId), 0, 2000),
      messages: messages.reverse(),
      before: rows.length > limit ? page[page.length - 1].id : null,
      note: "Latest replies first by page; messages within each page are chronological. Use get_message with nextOffset for truncated content. Reads do not deliver prompts or mark anything read.",
    };
  }

  /** Resolve existing history without creating a launch card or waking an agent. */
  async chatLocation(agentId: string, blockId?: string) {
    const exists = await this.deps.pool.query(
      "SELECT 1 FROM agents WHERE id = $1",
      [agentId]
    );
    if (!exists.rows.length) throw new StreamNotFoundError("Agent not found.");
    const block = blockId
      ? await this.readableMessage(agentId, blockId, true, true)
      : await this.store.findLaunchBlock(agentId);
    return block
      ? {
          streamId: block.streamId,
          threadId: block.threadId,
          blockId: block.id,
        }
      : null;
  }

  async getConversationContext(agentId: string) {
    await this.requireAgent(agentId);
    const streamId = await this.streamOf(agentId);
    const home = {
      streamId,
      threadId: null,
    };
    const active = await this.turns.openTurn(agentId);
    const id = active?.payload.blockId;
    const turn = typeof id === "string" ? await this.store.getById(id) : null;
    return {
      home,
      current: turn
        ? { streamId: turn.streamId, threadId: turn.threadId }
        : null,
      source:
        (active?.payload.prompt as PromptSource | undefined)?.conversation ??
        null,
      activeTurnId: turn?.id ?? null,
      visibility: !turn
        ? null
        : turn.kind === "text" &&
            turn.data?.backgroundTurn &&
            !active?.payload.pendingResponse
          ? "background"
          : "chat",
      note: "Background output is hidden by default. Use post({ text }) for a requested result, blocker or changed commitment. Ordinary output stays at current for the entire active turn. User-thread starts use that discussion; other work starts at home. Explicit default/current/home/root posts select home.",
    };
  }

  private async automaticContext(
    block: Block,
    agentId: string
  ): Promise<string> {
    if (!block.replyTo && !block.threadId) return "";
    const sections: string[] = [];
    // Parent first. No recent-reply history is automatically replayed.
    const ids = [
      ...new Set(
        [block.replyTo, block.threadId].filter(
          (id): id is string => !!id && id !== block.id
        )
      ),
    ];
    // Task references are resolved against current access on every delivery.
    // Never replay a cached title after a project change or task deletion.
    const taskContext = (
      await Promise.all(ids.map((id) => this.store.getById(id)))
    ).some((candidate) => candidate?.kind === "task");
    if (!taskContext) {
      const stored = await this.store.deliveryContext(block.id, agentId);
      if (stored !== null) return stored;
    }
    let remaining = AUTO_CONTEXT_CHARS;
    for (const id of ids) {
      let candidate: Block;
      try {
        candidate = await this.readableMessage(agentId, id, true);
      } catch (error) {
        if (error instanceof StreamNotFoundError) continue;
        throw error;
      }
      if (candidate.streamId !== block.streamId) continue;
      if (
        candidate.author.kind === "agent" &&
        candidate.author.agentId === agentId
      )
        continue;
      const hydrated = await this.contextBlock(candidate, agentId);
      const budget = Math.min(2000, remaining);
      const relation =
        id === block.replyTo
          ? id === block.threadId
            ? "parent-and-thread-start"
            : "parent"
          : "thread-start";
      const serialized = automaticExcerpt(hydrated, relation, budget);
      if (serialized === null) continue;
      sections.push(serialized);
      remaining -= serialized.length + 1;
    }
    if (taskContext) return sections.join("\n");
    return this.store.saveDeliveryContext(
      block.id,
      agentId,
      sections.join("\n")
    );
  }

  /** Read a review without delivering a prompt or changing unread state. */
  async getReview(agentId: string, id?: string) {
    await this.requireAgent(agentId);
    const review = id
      ? await this.store.getById(id)
      : await this.store.latestReviewFor(agentId);
    if (
      !review ||
      review.kind !== "review" ||
      (review.toAgentId !== agentId &&
        !sameAuthor(review.author, { kind: "agent", agentId }))
    ) {
      throw new StreamNotFoundError("Review not found.");
    }
    const entry = await loadBlockEntry(
      this.store.db,
      review.streamId,
      review.id,
      this.heldCheck()
    );
    if (!entry) throw new StreamNotFoundError("Review not found.");
    const findings = reviewFindings(entry.block).map((finding) => ({
      id: finding.id,
      ...finding.data,
      state: finding.state,
    }));
    const open = findings.filter(
      (finding) => finding.state.status === "open"
    ).length;
    return {
      id: review.id,
      author: review.author,
      toAgentId: review.toAgentId,
      summary: review.data.summary,
      text: review.text,
      createdAt: review.createdAt,
      status: open > 0 ? "open" : "complete",
      openFindings: open,
      findings,
    };
  }

  async scheduledNoticeOutcome(
    id: string,
    agentId: string,
    delivered: boolean,
    outcome: "waiting" | "discarded" | "uncertain" = "discarded"
  ): Promise<void> {
    await this.store.setRecipientDelivered(id, agentId, delivered);
    await this.store.settleDelivered(id, [agentId]);
    const block = await this.store.getById(id);
    if (block) {
      await this.store.update(id, {
        data: {
          ...block.data,
          scheduledDeliveryStatus: delivered ? "accepted" : outcome,
        },
      });
      await this.publishEntry(block.streamId, id);
    }
  }

  async scheduledNoticePending(id: string, agentId: string): Promise<void> {
    await this.store.markDelivering(id, [agentId]);
    const block = await this.store.getById(id);
    if (block) {
      await this.store.update(id, {
        data: { ...block.data, scheduledDeliveryStatus: "waiting" },
      });
      await this.publishEntry(block.streamId, id);
    }
  }

  /** Refresh trusted scheduler presentation without ordinary post-data sanitization. */
  async refreshScheduledNotice(
    agentId: string,
    blockId: string,
    scheduleId: string,
    text: string,
    presentation: import("@dispatch/shared").ScheduledMessagePresentation
  ): Promise<void> {
    const block = await this.store.getById(blockId);
    if (
      !block ||
      (block.author.kind === "system"
        ? block.streamId !== agentId
        : block.author.kind !== "agent" || block.author.agentId !== agentId) ||
      (block.data as { scheduledMessageId?: unknown } | null)
        ?.scheduledMessageId !== scheduleId
    )
      return;
    await this.store.update(blockId, {
      text,
      data: {
        ...block.data,
        scheduledMessageId: scheduleId,
        scheduledMessage: presentation,
      },
    });
    await this.publishEntry(block.streamId, blockId);
  }

  /** Persist a system observation in the owner's home, without creating PR inventory. */
  pullRequestTransition(
    agentId: string,
    previous: import("@dispatch/shared").AgentPullRequest,
    current: import("@dispatch/shared").AgentPullRequest
  ): Promise<Block>;
  pullRequestTransition(
    agentId: string,
    previous: import("@dispatch/shared").AgentPullRequest,
    current: import("@dispatch/shared").AgentPullRequest,
    commit: import("../agents/pull-request-refresher.js").CommitPullRequestNotice
  ): Promise<Block | undefined>;
  async pullRequestTransition(
    agentId: string,
    previous: import("@dispatch/shared").AgentPullRequest,
    current: import("@dispatch/shared").AgentPullRequest,
    commit: import("../agents/pull-request-refresher.js").CommitPullRequestNotice = (
      write
    ) => write()
  ): Promise<Block | undefined> {
    return this.persistPullRequestNotice(agentId, previous, current, commit);
  }

  async pullRequestChecksChanged(
    agentId: string,
    previous: import("@dispatch/shared").AgentPullRequest,
    current: import("@dispatch/shared").AgentPullRequest,
    commit: import("../agents/pull-request-refresher.js").CommitPullRequestNotice
  ): Promise<Block | undefined> {
    const text = formatCheckNotice(previous, current);
    if (!text) return undefined;
    return this.persistPullRequestNotice(
      agentId,
      previous,
      current,
      commit,
      text
    );
  }

  async pullRequestRiskChanged(
    agentId: string,
    previous: import("@dispatch/shared").AgentPullRequest,
    current: import("@dispatch/shared").AgentPullRequest,
    commit: import("../agents/pull-request-refresher.js").CommitPullRequestNotice
  ): Promise<Block | undefined> {
    const notice = riskNotice(current, agentId);
    if (!notice) return undefined;
    return this.persistPullRequestNotice(
      agentId,
      previous,
      current,
      commit,
      notice.text,
      notice
    );
  }

  private async persistPullRequestNotice(
    agentId: string,
    previous: import("@dispatch/shared").AgentPullRequest,
    current: import("@dispatch/shared").AgentPullRequest,
    commit: import("../agents/pull-request-refresher.js").CommitPullRequestNotice,
    checksText?: string,
    risk?: { id: string; assessmentId: string; recommendation: string }
  ): Promise<Block | undefined> {
    return this.withWrite(await this.streamOf(agentId), async () => {
      await this.requireAgent(agentId);
      const streamId = await this.streamOf(agentId);
      const home = await this.homeOf(agentId);
      // Runtime access throws for stopped/archived owners. The observation
      // must still be durable; checking access must never start a session.
      let live = false;
      try {
        live = await this.canDeliver(agentId, true);
      } catch (error) {
        this.log.warn(
          { err: error, agentId },
          "PR notice retained without runtime delivery"
        );
      }
      return commit(async () => {
        const insert = {
          streamId,
          author: { kind: "system" },
          toAgentId: agentId,
          kind: "text",
          threadId: home?.threadId ?? null,
          replyTo: home?.replyTo ?? null,
          text: checksText ?? formatStatusNotice(previous, current),
          data: {
            systemEvent: {
              version: 1,
              category: risk ? "risk" : checksText ? "checks" : "lifecycle",
              summary: risk
                ? "Merge-risk assessment"
                : checksText
                  ? "Pull request checks"
                  : `Pull request ${current.status.toLowerCase()}`,
              ...(risk
                ? { risk: current.mergeRisk!.verdict }
                : checksText
                  ? { status: checkSummary(current) }
                  : {}),
              ...(current.ci?.headSha
                ? { head: current.ci.headSha.slice(0, 64) }
                : {}),
            },
            ...(!live ? { observationDeliverySkipped: true } : {}),
            pullRequestTransition: {
              previous: previous.status,
              current: current.status,
              ...(checksText
                ? {
                    observation: risk ? "merge_risk" : "checks",
                    ...(risk
                      ? {
                          assessmentId: risk.assessmentId,
                          recommendation: risk.recommendation,
                        }
                      : {}),
                    headSha: current.ci?.headSha,
                    checkedAt: current.ci?.checkedAt,
                  }
                : {}),
            },
          },
          state: null,
          attachments: [{ type: "pr", url: current.url, title: current.title }],
          delivered: live ? null : false,
        } satisfies import("./store.js").InsertBlockInput;
        const block = risk
          ? await this.store.insertIfAbsent({ ...insert, id: risk.id })
          : await this.store.insert(insert);
        if (!block) return undefined;
        await this.publishEntry(streamId, block.id);
        if (live)
          await this.deliverBlock(block, {
            kind: "system",
          });
        return block;
      });
    });
  }

  /** Durable scheduled-message notice; never sends an agent-to-agent prompt. */
  async scheduledNotice(
    agentId: string,
    scheduleId: string,
    text: string,
    delivery = false,
    presentation?: import("@dispatch/shared").ScheduledMessagePresentation
  ): Promise<Block> {
    const streamId = await this.streamOf(agentId);
    const block = await this.store.insert({
      streamId,
      author: { kind: "system" },
      toAgentId: delivery ? agentId : null,
      kind: "text",
      threadId: null,
      replyTo: null,
      text,
      data: {
        systemEvent: {
          version: 1,
          category: "info",
          summary: delivery ? "Scheduled delivery" : "Scheduled reminder",
        },
        scheduledMessageId: scheduleId,
        ...(delivery ? { scheduledDeliveryStatus: "waiting" } : {}),
        ...(presentation ? { scheduledMessage: presentation } : {}),
      },
      state: null,
      attachments: [],
      delivered: null,
    });
    await this.publishEntry(streamId, block.id);
    return block;
  }

  /**
   * An agent's `post`. `opts.root` puts it at the top of that stream
   * instead — a task's conversation, for `task_comment` — which the agent
   * must be in the task's project (or on the task) to write to.
   */
  async post(
    agentId: string,
    input: PostInput,
    opts: {
      root?: string;
      /** Trusted startup reports remain durable when their recipient is offline. Never read from PostInput. */
      retainUnavailableRecipient?: boolean;
      /** The caller sends this ask to Slack itself (notify with a form). */
      skipExternalAsk?: boolean;
      /** Runs in the block's insert transaction (it commits or rolls back with it). */
      afterInsert?: (db: PoolClient, block: Block) => Promise<void>;
    } = {}
  ): Promise<Block> {
    // The stream is known only once the post has found its place, so the
    // write is admitted there, right before the insert.
    const ends: Array<() => void> = [];
    try {
      return await this.writePost(agentId, input, opts, async (streamId) => {
        ends.push(this.beginWrite(streamId));
        await this.requireLiveRoot(streamId);
        // Wherever the post resolved to — a reply, the current turn's
        // place, a review — a task closed to the agent refuses it.
        const task = await this.taskRoot(streamId);
        if (task) this.requireNotRemoved(task, agentId);
      });
    } finally {
      for (const end of ends) end();
    }
  }

  private async writePost(
    agentId: string,
    input: PostInput,
    opts: {
      root?: string;
      retainUnavailableRecipient?: boolean;
      skipExternalAsk?: boolean;
      afterInsert?: (db: PoolClient, block: Block) => Promise<void>;
    },
    admit: (streamId: string) => Promise<void>
  ): Promise<Block> {
    const skipExternalAsk = opts.skipExternalAsk === true;
    const afterInsert = opts.afterInsert;
    if (
      input.agentHome !== undefined &&
      (opts.root ||
        input.taskId !== undefined ||
        input.replyTo != null ||
        input.placement !== undefined)
    )
      throw new StreamValidationError(
        "agentHome cannot combine with taskId, replyTo or placement."
      );
    if (input.taskId !== undefined) {
      if (opts.root || input.replyTo || input.placement !== undefined)
        throw new StreamValidationError(
          "taskId cannot combine with replyTo or placement."
        );
      opts = { root: input.taskId };
    }
    const author: BlockAuthor = { kind: "agent", agentId };
    const agent = await this.requireAgent(agentId);
    let streamId = opts.root ?? (await this.streamOf(agentId));
    if (opts.root) {
      if (input.replyTo != null || input.placement !== undefined)
        throw new StreamValidationError(
          "A post at a stream's root takes no replyTo or placement."
        );
      await this.requireTaskWriter(opts.root, agentId);
    }
    const resolved = resolveKindAndData(input);
    const kind = resolved.kind;
    if (input.agentHome !== undefined) {
      if (["question", "form", "review"].includes(kind))
        throw new StreamValidationError(
          "Questions, forms, and reviews use their dedicated routing."
        );
      const target = await this.requireAgent(input.agentHome);
      const parent = await parentAgentId(this.deps.pool, agentId);
      const targetParent = await parentAgentId(this.deps.pool, target.id);
      if (
        target.id !== agentId &&
        target.id !== parent &&
        targetParent !== agentId
      )
        throw new StreamForbiddenError(
          "agentHome must name yourself, your parent, or your direct child."
        );
      streamId = target.id;
    }
    if (kind === "task")
      await this.requireTaskReference(
        (resolved.data as { taskId: string }).taskId,
        agentId
      );
    let data = resolved.data;
    const text = requireText(input.text);
    const attachmentInputs = input.attachments ?? [];
    if (attachmentInputs.length > BLOCK_ATTACHMENTS_MAX) {
      throw new StreamValidationError(
        `attachments must have ${BLOCK_ATTACHMENTS_MAX} entries or fewer.`
      );
    }
    if (!text.trim() && data === null && attachmentInputs.length === 0) {
      throw new StreamValidationError(
        "A post needs text, an attachment, or one of question, form, link, review, tasks or task."
      );
    }
    let replyTo = input.replyTo ?? null;
    if (input.placement !== undefined) {
      if (!["current", "home", "root"].includes(input.placement)) {
        throw new StreamValidationError(
          "placement must be current, home, or root."
        );
      }
      if (replyTo !== null) {
        throw new StreamValidationError(
          "placement and replyTo cannot be combined."
        );
      }
      if (!["text", "file", "link", "tasks", "task"].includes(kind)) {
        throw new StreamValidationError(
          "placement is supported only for text, attachments, links, and tasks. Questions, forms, and reviews use their existing routing."
        );
      }
    }
    let toAgentId = input.to ?? null;
    if (kind === "question" || kind === "form") {
      // Request ownership follows lineage, never an explicit task destination.
      const ownerId = await requestOwnerAgentId(this.deps.pool, agentId);
      if (ownerId && (toAgentId === null || toAgentId === ownerId)) {
        toAgentId ??= ownerId;
        data = { ...(data as object), parentHandled: true };
      }
    }
    const parentRequest =
      (kind === "question" || kind === "form") &&
      (data as { parentHandled?: boolean }).parentHandled === true;
    if (parentRequest) {
      const active = await this.turns.openTurn(agentId);
      const source = (active?.payload.prompt as PromptSource | undefined)
        ?.conversation;
      const pointer = active?.payload.blockId;
      const legacy =
        !source && typeof pointer === "string"
          ? await this.store.getById(pointer)
          : null;
      const conversation =
        source ??
        (legacy
          ? { streamId: legacy.streamId, threadId: legacy.threadId }
          : null);
      if (conversation)
        data = { ...(data as object), parentRequestConversation: conversation };
    }
    if (toAgentId === agentId) {
      throw new StreamValidationError("to must name another agent.");
    }
    if (toAgentId !== null) await this.requireAgent(toAgentId);
    const home =
      input.placement === "root" || opts.root
        ? null
        : await this.homeOf(agentId);
    const attachments = await this.resolveAgentAttachments(
      agent,
      attachmentInputs
    );
    const from: EnvelopeSender = { kind: "agent", agentId, name: agent.name };
    const attachmentLines = await this.describeAttachments(agent, attachments);
    if (kind === "review") {
      // Reviews are independent records at the reviewer's home; their findings
      // retain dedicated anchors and explicit recipient ownership.
      await admit(streamId);
      const review = await this.createReview({
        streamId,
        author,
        toAgentId,
        text,
        review: data as BlockReviewInput,
        delivery: input.delivery,
        host: home,
        live: toAgentId ? await this.canDeliver(toAgentId, true) : false,
        attachments,
      });
      if (toAgentId && review.delivered === null) {
        await this.deliverBlock(review, from, attachmentLines, {
          delivery: input.delivery,
        });
      }
      return review;
    }
    // Named with replyTo, the post goes in that thread; otherwise in the
    // agent's own home root. Only
    // an explicit reply routes to the thread's other side; otherwise the
    // post is delivered only to whoever it names.
    if (replyTo) {
      if (!isBlockId(replyTo))
        throw new StreamValidationError(
          "replyTo must be a block id from a DISPATCH POST envelope or a post result."
        );
      const candidate = await this.store.getById(replyTo);
      const task = candidate ? await this.taskRoot(candidate.streamId) : null;
      if (task) {
        this.requireNotRemoved(task, agentId);
        await this.requireTaskWriter(task, agentId);
      }
      const target =
        task && candidate
          ? candidate
          : await this.readableMessage(agentId, replyTo, true);
      streamId = target.streamId;
    }
    const thread = replyTo ? await this.resolveThread(streamId, replyTo) : home;
    const sides =
      toAgentId === null && replyTo && thread
        ? await this.threadRecipients(thread, author)
        : [];
    if (toAgentId === null && sides.length > 0) toAgentId = sides[0]!;
    const recipients =
      kind === "text" && input.to == null && sides.length > 1
        ? sides
        : toAgentId
          ? [toAgentId]
          : [];
    const target =
      kind === "text" && replyTo && thread && text.trim()
        ? await this.store.getById(thread.replyTo)
        : null;
    const answering =
      target?.kind === "question" &&
      target.toAgentId === agentId &&
      !target.state?.answer &&
      !target.state?.cancellation;
    const liveAll = await Promise.all(
      recipients.map(async (id) => {
        try {
          return await this.canDeliver(id, true);
        } catch (error) {
          if (opts.retainUnavailableRecipient) return false;
          // Persist child requests even when their owner is unavailable.
          // The failed row remains discoverable and can be retried on restart.
          if (
            (kind === "question" || kind === "form") &&
            (data as { parentHandled?: boolean }).parentHandled
          )
            return false;
          if (
            answering &&
            target?.kind === "question" &&
            target.data.parentHandled
          )
            return false;
          throw error;
        }
      })
    );
    const live = recipients.length > 0 && liveAll.every(Boolean);
    await admit(streamId);
    const insert: Parameters<BlockStore["insert"]>[0] = {
      streamId,
      author,
      toAgentId,
      kind,
      threadId: thread?.threadId ?? null,
      replyTo: thread?.replyTo ?? null,
      text,
      data:
        recipients.length > 1 || input.delivery
          ? {
              ...((data as object) ?? {}),
              ...(recipients.length > 1 ? { recipients } : {}),
              ...(input.delivery ? { delivery: input.delivery } : {}),
            }
          : data,
      state: initialState(kind, data),
      attachments,
      delivered: toAgentId ? (live ? null : false) : null,
    };
    // A reply to an open question addressed to this agent closes that
    // question. The reply and answer must commit together: a cancellation
    // that wins the race must not leave a visible or delivered answer reply.
    let block: Block;
    let answered: Block | null = null;
    if (answering && target) {
      // This branch commits its own transaction; an afterInsert must never
      // be skipped silently.
      if (afterInsert)
        throw new StreamValidationError(
          "This post answers an open question and can't carry this request."
        );
      if (target.kind === "question" && target.data.parentHandled)
        insert.data = {
          ...((insert.data as object) ?? {}),
          inlineAnswer: true,
        };
      const client = await this.deps.pool.connect();
      try {
        await client.query("BEGIN");
        const tx = this.store.withClient(client);
        block = await tx.insert(insert);
        const option = target.data.options.find(
          (o) =>
            o.label.trim() === text.trim() ||
            (o.value ?? o.label) === text.trim()
        );
        answered = await tx.recordAnswer(target.id, {
          value: option ? (option.value ?? option.label) : text.trim(),
          ...(option ? { label: option.label } : {}),
          by: author,
          blockId: block.id,
          at: new Date().toISOString(),
        });
        if (!answered) {
          throw new StreamConflictError(
            "Question was already answered or canceled."
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } else if (afterInsert) {
      const client = await this.deps.pool.connect();
      try {
        await client.query("BEGIN");
        block = await this.store.withClient(client).insert(insert);
        await afterInsert(client, block);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } else {
      block = await this.store.insert(insert);
    }
    await this.publishEntry(streamId, block.id);
    if (answered) await this.publishEntry(answered.streamId, answered.id);
    if (live) {
      await this.deliverBlockTo(block, recipients, from, () => ({
        attachmentLines,
        answers: answered ? { blockId: answered.id, kind: "question" } : null,
        delivery: input.delivery,
      }));
    }
    if (
      toAgentId === null &&
      (kind === "question" || kind === "form") &&
      this.deps.onInputPosted
    ) {
      await this.deps
        .onInputPosted(agentId, text || describeInput(block), block)
        .catch((error: unknown) => {
          this.log.warn(
            { err: error, agentId },
            "stream: failed to mark the agent waiting"
          );
        });
    }
    if (
      toAgentId === null &&
      (kind === "question" || kind === "form") &&
      !skipExternalAsk &&
      this.deps.onAgentAsk
    ) {
      // Off the post's path: a slow Slack call must not delay the agent.
      void this.deps.onAgentAsk(agentId, block).catch((error: unknown) => {
        this.log.warn(
          { err: error, agentId },
          "stream: external ask notification failed"
        );
      });
    }
    return block;
  }

  /** An agent's `update`: its own block's text, data, attachments or state; a block addressed to it, state only. */
  async update(
    agentId: string,
    blockId: string,
    input: UpdateInput
  ): Promise<Block> {
    const author: BlockAuthor = { kind: "agent", agentId };
    if (!isBlockId(blockId)) {
      throw new StreamValidationError("id must be the id returned by post.");
    }
    const block = await this.store.getById(blockId);
    if (!block) throw new StreamNotFoundError("Block not found.");
    const own = sameAuthor(block.author, author);
    if (!own && block.toAgentId !== agentId) {
      throw new StreamForbiddenError(
        "Only your own blocks, or the state of a block addressed to you, can be updated."
      );
    }
    if (block.kind === "secret") {
      if (
        input.text !== undefined ||
        input.data !== undefined ||
        input.attachments !== undefined ||
        !input.state ||
        Object.keys(input.state).length !== 1 ||
        !("cancellation" in input.state)
      ) {
        throw new StreamValidationError(
          "A secret request only takes update({ id, state: { cancellation: true } }) to withdraw it; use delete_secret to remove a provided one."
        );
      }
      return this.cancelAsk(block, input.state.cancellation, author);
    }
    if (
      block.kind === "text" &&
      typeof block.data?.scheduledMessageId === "string" &&
      (input.text !== undefined ||
        input.data !== undefined ||
        input.attachments !== undefined)
    ) {
      throw new StreamValidationError(
        "A scheduled-message record is written by Dispatch."
      );
    }
    if (
      block.kind === "text" &&
      block.data?.pullRequestTransition &&
      (input.text !== undefined ||
        input.data !== undefined ||
        input.attachments !== undefined)
    ) {
      throw new StreamValidationError(
        "A PR observation record is written by Dispatch."
      );
    }
    if (!own) {
      if (
        input.text !== undefined ||
        input.data !== undefined ||
        input.attachments !== undefined
      ) {
        throw new StreamForbiddenError(
          "Only the state of a block addressed to you can be changed."
        );
      }
      if (!input.state) throw new StreamValidationError("state is required.");
      if (block.kind === "form" && "submission" in input.state) {
        const parsed = z
          .object({
            values: z.record(
              z.string(),
              z.union([z.string(), z.number(), z.boolean()])
            ),
          })
          .safeParse(input.state.submission);
        if (!parsed.success)
          throw new StreamValidationError(
            "submission must contain field values."
          );
        return (
          await this.submitForm(block.streamId, block.id, parsed.data, author)
        ).block;
      }
      return this.setState(block.streamId, block.id, input.state, author);
    }
    if (
      (block.kind === "question" || block.kind === "form") &&
      input.state &&
      "cancellation" in input.state
    ) {
      if (
        input.text !== undefined ||
        input.data !== undefined ||
        input.attachments !== undefined ||
        Object.keys(input.state).length !== 1
      ) {
        throw new StreamValidationError(
          "state.cancellation must be updated on its own."
        );
      }
      return this.cancelAsk(block, input.state.cancellation, author);
    }
    const patch: UpdateBlockInput = {};
    if (input.text !== undefined) patch.text = requireText(input.text);
    if (input.data !== undefined) {
      const data = validUpdateData(block, input.data);
      if (
        (block.kind === "question" || block.kind === "form") &&
        block.data.parentHandled
      ) {
        patch.data = {
          ...(data as object),
          parentHandled: true,
          ...(block.data.parentRequestConversation
            ? {
                parentRequestConversation: block.data.parentRequestConversation,
              }
            : {}),
          ...(block.data.delivery ? { delivery: block.data.delivery } : {}),
        };
      } else
        patch.data = block.data?.delivery
          ? { ...((data as object) ?? {}), delivery: block.data.delivery }
          : data;
    }
    if (input.attachments !== undefined) {
      const agent = await this.requireAgent(agentId);
      patch.attachments = await this.resolveAgentAttachments(
        agent,
        input.attachments
      );
    }
    let updated = await this.store.update(block.id, patch);
    if (!updated) throw new StreamNotFoundError("Block not found.");
    if (input.state) {
      if (block.kind === "finding" || block.kind === "tasks") {
        updated = await this.setState(
          block.streamId,
          block.id,
          input.state,
          author
        );
      } else if (block.kind === "question" && "answer" in input.state) {
        // The author closing its own question: it found the answer, or no
        // longer needs one. The word given becomes the answer on record.
        updated = await this.closeOwnQuestion(
          block,
          input.state.answer,
          author
        );
      } else if (block.kind === "review" || block.kind === "launch") {
        throw new StreamValidationError(
          block.kind === "review"
            ? "A review's state is its findings: update each finding by its own id."
            : "A launch card's state is written by Dispatch."
        );
      } else {
        updated =
          (await this.store.mergeState(block.id, input.state)) ?? updated;
      }
    }
    await this.publishEntry(updated.streamId, updated.id);
    return updated;
  }

  private async closeOwnQuestion(
    block: Block,
    answer: unknown,
    author: BlockAuthor
  ): Promise<Block> {
    if (block.kind !== "question") return block;
    if (block.state?.answer) {
      throw new StreamConflictError("Question already answered.");
    }
    if (block.state?.cancellation) {
      throw new StreamConflictError("Question was canceled.");
    }
    const raw =
      typeof answer === "string"
        ? answer
        : answer && typeof answer === "object"
          ? (answer as { value?: unknown }).value
          : undefined;
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) {
      throw new StreamValidationError(
        "state.answer must be the answer as text (or { value }): what settled the question."
      );
    }
    const option = block.data.options.find(
      (o) => o.label.trim() === value || (o.value ?? o.label) === value
    );
    const closed = await this.store.recordAnswer(block.id, {
      value: option ? (option.value ?? option.label) : value,
      ...(option ? { label: option.label } : {}),
      by: author,
      at: new Date().toISOString(),
    });
    if (!closed) throw new StreamConflictError("Question already answered.");
    return closed;
  }

  // -------------------------------------------------------------------------
  // Launch block
  // -------------------------------------------------------------------------

  /**
   * Resolve a launch's context without writing it: the attachments and the
   * envelope lines that describe them, plus a `record` that performs the
   * write. A launch with no context at all resolves to null.
   */
  async prepareLaunchContext(
    input: LaunchContextInput
  ): Promise<PreparedLaunchContext | null> {
    const text = input.text ?? "";
    const links = (input.links ?? []).filter((url) => url.trim().length > 0);
    const files = input.files ?? [];
    if (!text.trim() && files.length === 0 && links.length === 0) {
      // Nothing to brief with, but the card still says who launched it:
      // its launcher is the other side of its thread.
      if (input.launchedByAgentId) {
        const card = await this.ensureLaunchBlock(input.agentId);
        const marked = await this.store.setLaunchedBy(
          card.id,
          input.launchedByAgentId
        );
        if (marked) await this.publishEntry(marked.streamId, marked.id);
      }
      return null;
    }
    const inputs: ChatUserAttachmentInput[] = [
      ...files.map((file) => ({
        type: "file" as const,
        fileId: file.fileId,
      })),
      ...links.map((url) => ({ type: "link" as const, url })),
    ];
    let attachments: ChatAttachment[] = [];
    let attachmentLines: string[] = [];
    if (inputs.length > 0) {
      const agent = await this.requireAgent(input.agentId);
      attachments = await this.resolveAttachmentsFor(agent, inputs);
      attachmentLines = await this.describeAttachments(agent, attachments);
    }
    const stored =
      attachments.length > BLOCK_ATTACHMENTS_MAX
        ? attachments.slice(0, BLOCK_ATTACHMENTS_MAX)
        : attachments;
    const postText = buildLaunchPostText(
      text,
      attachments.length - stored.length
    );
    const existing = await this.store.findLaunchBlock(input.agentId);
    const streamId =
      existing?.streamId ??
      (await parentAgentId(this.deps.pool, input.agentId)) ??
      input.agentId;
    const id = existing?.id ?? launchBlockId(input.agentId);
    return {
      id,
      attachmentLines,
      images: await this.promptFiles(attachments, input.agentId, input.agentId),
      postText,
      record: async () => {
        const block = await this.store.writeLaunchBriefing({
          id,
          streamId,
          agentId: input.agentId,
          text: postText,
          attachments: stored,
          launchedByAgentId: input.launchedByAgentId ?? null,
        });
        await this.publishEntry(streamId, block.id);
        return block;
      },
    };
  }

  /**
   * The system prompt the agent was started with, kept on its launch card
   * so what it was told is always readable and always current: a restart
   * rewrites it rather than adding another. Never delivered: the engine
   * already has it as its system prompt.
   */
  async recordSystemPrompt(input: {
    agentId: string;
    prompt: string;
  }): Promise<Block | null> {
    const text = input.prompt.trim();
    if (!text) return null;
    const card = await this.ensureLaunchBlock(input.agentId);
    if (card.kind === "launch" && card.state?.instructions === text) {
      return card;
    }
    const updated = await this.store.setStateKey(card.id, "instructions", text);
    if (updated) await this.publishEntry(updated.streamId, updated.id);
    return updated;
  }

  /**
   * The workspace coming up, on the agent's launch card: rewritten as each
   * phase runs, so the person watches the worktree, the config, the
   * dependencies and the engine happen rather than waiting at an empty
   * stream.
   */
  async recordStartupStep(input: {
    agentId: string;
    phase: string;
    label: string;
    cwd?: string;
    status?: "done" | "failed";
    detail?: string;
  }): Promise<Block | null> {
    const at = new Date().toISOString();
    return this.updateStartup(input.agentId, (startup) => {
      if (input.status) {
        const status = input.status;
        return {
          ...startup,
          steps: startup.steps.map((step) =>
            step.phase === input.phase
              ? {
                  ...step,
                  status,
                  endedAt: at,
                  ...(input.detail ? { detail: input.detail } : {}),
                }
              : step
          ),
        };
      }
      // Reaching a phase ends the one before it: the phases run in turn,
      // and nothing else reports when one finishes.
      const steps = startup.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "done" as const, endedAt: at }
          : step
      );
      if (steps.some((step) => step.phase === input.phase)) return null;
      steps.push({
        phase: input.phase,
        label: input.label,
        startedAt: at,
        status: "running",
      });
      return {
        ...startup,
        steps,
        ...(input.cwd ? { cwd: input.cwd } : {}),
      };
    });
  }

  /** The workspace is up, or it failed: the card's startup stops at its last step. */
  async recordStartupDone(input: {
    agentId: string;
    error?: string;
    failure?: import("@dispatch/shared").BlockLaunchFailure;
    cwd?: string;
  }): Promise<Block | null> {
    const at = new Date().toISOString();
    return this.updateStartup(input.agentId, (startup) => {
      if (startup.steps.length === 0 && !input.error) return null;
      const steps = startup.steps.map((step) =>
        step.status === "running"
          ? {
              ...step,
              status: input.error ? ("failed" as const) : ("done" as const),
              endedAt: at,
              ...(input.error ? { detail: input.error } : {}),
            }
          : step
      );
      return {
        ...startup,
        steps,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.error ? { failed: input.error } : { readyAt: at }),
        ...(input.failure ? { failure: input.failure } : {}),
      };
    });
  }

  /**
   * Read the card's startup record, apply a change, and write it back. The
   * whole record is rewritten each time, which is safe because one launch
   * owns it and its phases run one after another.
   */
  private async updateStartup(
    agentId: string,
    change: (startup: BlockStartup) => BlockStartup | null
  ): Promise<Block | null> {
    const card = await this.ensureLaunchBlock(agentId);
    const current: BlockStartup =
      card.kind === "launch" && card.state?.startup
        ? card.state.startup
        : { steps: [] };
    const next = change(current);
    if (!next) return card;
    const updated = await this.store.setStateKey(card.id, "startup", next);
    if (updated) await this.publishEntry(updated.streamId, updated.id);
    return updated;
  }

  async recordLaunchContext(input: LaunchContextInput): Promise<Block | null> {
    const prepared = await this.prepareLaunchContext(input);
    return prepared ? prepared.record() : null;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  publishChanged(agentId: string): void {
    this.deps.publishUiEvent({ type: "stream.changed", agentId });
  }

  /** Host-journal receipts name the exact post and recipient, including thread replies. */
  async recordSteering(
    event: Extract<
      DriverEvent,
      { type: "steered" | "prompt_delivered" | "steering_picked_up" }
    >
  ): Promise<void> {
    if (!event.receiptId || event.source?.source !== "chat") return;
    for (const id of event.source.chatMessageIds ?? [
      event.source.chatMessageId,
    ]) {
      const block = await this.store.getById(id);
      if (
        !block?.delivery?.some((delivery) => delivery.agentId === event.agentId)
      )
        continue;
      await this.store.recordSteeringReceipt(
        id,
        event.agentId,
        event.receiptId,
        event.type === "steering_picked_up" ? event.at : undefined,
        event.type !== "steering_picked_up" ? event.at : undefined,
        event.type === "steered"
          ? "steering"
          : event.type === "prompt_delivered"
            ? "prompt"
            : undefined
      );
      await this.publishEntry(block.streamId, id);
    }
  }

  /**
   * The agent's newest turn as the feed row it now is. Never rejects. One
   * compose per agent at a time, with a single trailing re-run.
   */
  async publishTurnEntry(agentId: string): Promise<void> {
    if (this.deps.hasUiClient && !this.deps.hasUiClient()) return;
    const running = this.turnPublishes.get(agentId);
    if (running) {
      running.again = true;
      return running.done;
    }
    const state: TurnPublish = { done: Promise.resolve(), again: false };
    this.turnPublishes.set(agentId, state);
    state.done = (async () => {
      try {
        do {
          state.again = false;
          await this.composeTurnEntry(agentId);
        } while (state.again);
      } finally {
        this.turnPublishes.delete(agentId);
      }
    })();
    return state.done;
  }

  /** Turn blocks may answer in a user conversation outside the agent's tree. */
  private async turnStreamOf(
    agentId: string,
    blockId: string
  ): Promise<string | null> {
    const block = await this.store.getById(blockId);
    return block?.origin === "turn" &&
      block.author.kind === "agent" &&
      block.author.agentId === agentId
      ? block.streamId
      : null;
  }

  /** The agent's newest turn as its feed row, the one `publishTurnEntry` sends. */
  async turnEntry(agentId: string): Promise<StreamBlockEntry | null> {
    const blockId = await loadNewestTurnBlockId(this.store.db, agentId);
    if (!blockId) return null;
    const streamId = await this.turnStreamOf(agentId, blockId);
    if (!streamId) return null;
    const entry = await loadBlockEntry(
      this.store.db,
      streamId,
      blockId,
      this.heldCheck()
    );
    if (entry) compactFeedTurnDetails([entry.block]);
    return entry;
  }

  private async composeTurnEntry(agentId: string): Promise<void> {
    try {
      const blockId = await loadNewestTurnBlockId(this.store.db, agentId);
      if (blockId) {
        const streamId = await this.turnStreamOf(agentId, blockId);
        if (streamId) await this.publishBlockEntry(streamId, blockId);
      }
    } catch (error) {
      this.log.warn(
        { err: error, agentId },
        "stream: could not compose the turn for its feed event"
      );
    }
  }

  /**
   * This stream's feed, with each post's delivery state resolved against
   * what its recipients are doing right now.
   */
  async feed(
    streamId: string,
    opts: Omit<ComposeFeedOptions, "isHeld"> = {}
  ): Promise<StreamFeedResponse> {
    return composeStreamFeed(this.store, streamId, {
      ...opts,
      includeReviews: true,
      isHeld: this.heldCheck(),
    });
  }

  /** Thread reloads use the same runtime delivery projection as feed/SSE reads. */
  async threadForUi(blockId: string) {
    const thread = await this.store.listThread(blockId);
    if (thread) markHeld([thread.root, ...thread.replies], this.heldCheck());
    return thread;
  }

  /**
   * Whether an agent is mid-turn, so a prompt waits behind it. Read from
   * the adapter rather than stored: it is true only for as long as the
   * turn runs. Nothing is held when there is no adapter to ask.
   */
  private heldCheck(): (agentId: string) => boolean {
    const delivery = this.deps.delivery;
    if (!delivery) return () => false;
    return (agentId) => {
      try {
        return delivery.held(agentId);
      } catch {
        return false;
      }
    };
  }

  /** One block (a turn's, with its turn attached) as a feed row event. */
  private async publishBlockEntry(
    streamId: string,
    blockId: string
  ): Promise<void> {
    const entry = await loadBlockEntry(
      this.store.db,
      streamId,
      blockId,
      this.heldCheck()
    );
    if (!entry) return;
    compactFeedTurnDetails([entry.block]);
    this.deps.publishUiEvent({
      type: "stream.entry",
      agentId: streamId,
      entry,
    });
  }

  /**
   * A turn opened: its block, by the agent, empty until the turn settles.
   * User-thread turns freeze their source location here; other work uses home.
   * Source discussion and legacy engine.after metadata stay context only.
   * The recorder retains this block pointer through reconnect and settlement.
   */
  async recordTurnStarted(input: {
    agentId: string;
    turnRow: StreamEventRow;
    prompt: PromptSource;
  }): Promise<string | null> {
    let streamId = await this.streamOf(input.agentId);
    let threadId: string | null = null;
    let replyTo: string | null = null;
    const source = input.prompt;
    if (
      source.source === "chat" &&
      source.userMessage === true &&
      !source.awaited
    ) {
      const ids = source.chatMessageIds ?? [source.chatMessageId];
      const openers = await Promise.all(
        ids.map((id) => this.store.getById(id))
      );
      const first = openers[0];
      // Validate persisted provenance as well as exact discussion identity.
      // Structured answers and agent/system notices retain their dedicated routing.
      if (
        first?.threadId &&
        openers.every(
          (opener) =>
            opener?.author.kind === "user" &&
            opener.kind === "text" &&
            opener.streamId === first.streamId &&
            opener.threadId === first.threadId &&
            addressedTo(opener).includes(input.agentId)
        )
      ) {
        const answered = first.replyTo
          ? await this.store.getById(first.replyTo)
          : null;
        const settled = isAskBlock(answered) ? askReplyIds(answered) : {};
        const structuredReply =
          settled.answer === first.id || settled.cancel === first.id;
        if (!structuredReply) {
          streamId = first.streamId;
          threadId = first.threadId;
          replyTo = first.id;
        }
      }
    }
    const shadowInput = {
      ...input,
      placement: { streamId, threadId, replyTo },
    };
    try {
      const selected = await this.deps.routingShadow?.route?.(shadowInput);
      if (selected) {
        streamId = selected.streamId;
        threadId = selected.threadId;
        replyTo = selected.replyTo;
      }
    } catch {
      /* Fail closed to existing placement. */
    }
    const backgroundTurn =
      !threadId && streamId === input.agentId
        ? await this.backgroundSource(input.agentId, source)
        : undefined;
    const block = await this.store.insert({
      streamId,
      author: { kind: "agent", agentId: input.agentId },
      kind: "text",
      origin: "turn",
      data: { turnEventId: input.turnRow.id, backgroundTurn },
      text: "",
      threadId,
      replyTo,
    });
    try {
      this.deps.routingShadow?.frozen?.(input.turnRow.id, {
        streamId,
        threadId,
        replyTo,
      });
    } catch {
      /* Optional diagnostic write cannot prevent output. */
    }
    // Observation receives frozen placement and cannot affect this return value.
    try {
      if (!this.deps.routingShadow?.route)
        this.deps.routingShadow?.observe({
          ...input,
          placement: { streamId, threadId, replyTo },
        });
    } catch {
      /* Optional diagnostics must never interrupt turn startup. */
    }
    return block.id;
  }

  /** Resolve source identity for delivery isolation, independently of output ownership. */
  private async promptStreamOf(
    agentId: string,
    prompt: PromptSource
  ): Promise<string> {
    const ownStream = await this.streamOf(agentId);
    if (prompt.source !== "chat") return ownStream;
    const ids = prompt.chatMessageIds ?? [prompt.chatMessageId];
    const blocks = await Promise.all(
      ids.map((id) => (isBlockId(id) ? this.store.getById(id) : null))
    );
    const first = blocks[0];
    if (
      first &&
      blocks.every(
        (block) =>
          block?.streamId === first.streamId &&
          addressedTo(block).includes(agentId)
      )
    ) {
      return first.streamId;
    }
    return ownStream;
  }

  /**
   * Where a turn a post opened belongs: that post's thread, or null for the
   * agent's own place. Answering a question or a form settles that ask and
   * nothing more, so the work it leads to belongs back in the agent's own
   * place where it can be seen; the answer itself stays threaded under the
   * question. A reply to anything else — a comment on a finding, an
   * ordinary post — is a discussion, and its turns belong in that thread.
   * A post that is not a reply (a review delivered to the agent whose work
   * it is) opens work, not a discussion.
   *
   * The test is what the reply answers, not what the thread is rooted at:
   * an agent's question is usually itself a reply inside some other thread,
   * so the root is rarely the question.
   */
  private async turnPlaceFor(
    blockId: string,
    streamId: string
  ): Promise<{
    threadId: string | null;
    replyTo: string | null;
  } | null> {
    if (!isBlockId(blockId)) return null;
    const opener = await this.store.getById(blockId);
    if (!opener || opener.streamId !== streamId) return null;
    // A block another shows (a review delivered to the agent whose work it
    // is) opens work, which belongs in the agent's own place. A prompt
    // about such a block that belongs under it says so (`answerIn`).
    // A top-level user message explicitly chooses the main stream, even
    // when addressed to a child. Null alone means background work at home.
    if (
      opener?.author.kind === "user" &&
      opener.kind === "text" &&
      !opener.threadId
    ) {
      return { threadId: null, replyTo: null };
    }
    if (!opener?.threadId || (await this.isShown(opener))) return null;
    const answered = opener.replyTo
      ? await this.store.getById(opener.replyTo)
      : null;
    if (isAskBlock(answered)) {
      // Continue a main-stream ask in the main stream, including a child's.
      return answered.threadId ? null : { threadId: null, replyTo: null };
    }
    return { threadId: opener.threadId, replyTo: opener.id };
  }

  /**
   * Classify once, before the first streamed row. A chat prompt can be a PR
   * observation, and the first sender of a batch cannot vouch for the rest.
   */
  private async backgroundSource(
    agentId: string,
    prompt: PromptSource
  ): Promise<string | undefined> {
    // Server-owned watch notices name their own quiet label.
    if (prompt.source === "system")
      return prompt.background?.trim().slice(0, 80) || undefined;
    if (
      prompt.source !== "chat" ||
      prompt.userMessage ||
      prompt.correlatedReply
    )
      return;
    const ids = prompt.chatMessageIds ?? [prompt.chatMessageId];
    if (ids[0] !== prompt.chatMessageId || !ids.every(isBlockId)) return;
    const blocks = await Promise.all(ids.map((id) => this.store.getById(id)));
    // The scheduler submits each occurrence alone. A schedule card, a
    // mismatched notice or a batch cannot vouch for a whole response.
    if (prompt.scheduleId || prompt.scheduleDeliveryId) {
      const notice = blocks[0];
      if (
        blocks.length === 1 &&
        prompt.scheduleId &&
        prompt.scheduleDeliveryId &&
        notice?.author.kind === "system" &&
        notice.kind === "text" &&
        notice.streamId === agentId &&
        notice.toAgentId === agentId &&
        notice.data?.scheduledMessageId === prompt.scheduleId &&
        notice.data.scheduledDeliveryStatus
      )
        return "Scheduled message";
      return;
    }
    const labels = new Set<string>();
    for (const block of blocks) {
      if (
        !block ||
        !addressedTo(block).includes(agentId) ||
        (block.kind === "text" && block.data?.scheduledMessageId)
      )
        return;
      if (
        block.author.kind === "system" &&
        block.kind === "text" &&
        block.data?.pullRequestTransition &&
        (block.data.systemEvent?.category === "checks" ||
          block.data.systemEvent?.category === "lifecycle")
      ) {
        const pr = block.attachments.find((a) => a.type === "pr");
        const number = pr?.url.match(/\/pull\/(\d+)\/?$/)?.[1];
        labels.add(number ? "PR #" + number : "PR update");
      } else if (
        block.author.kind === "agent" &&
        block.author.agentId !== agentId &&
        (block.kind === "text" ||
          block.kind === "link" ||
          block.kind === "file" ||
          block.kind === "task" ||
          block.kind === "review" ||
          block.kind === "finding") &&
        (block.kind !== "finding" || block.state.by.kind === "agent")
      ) {
        labels.add(
          block.kind === "review"
            ? "Review"
            : block.kind === "finding"
              ? "Finding"
              : "Agent message"
        );
      } else return;
    }
    return labels.size === 1 ? [...labels][0] : "Background updates";
  }

  /** A confirmed pickup creates a separate, visible user response. */
  async recordResponseStarted(input: {
    agentId: string;
    turnRow: StreamEventRow;
    prompt: PromptSource;
    receiptId: string;
  }): Promise<string | null> {
    if (input.prompt.source !== "chat") return null;
    const ids = input.prompt.chatMessageIds ?? [input.prompt.chatMessageId];
    const messages = await Promise.all(ids.map((id) => this.store.getById(id)));
    if (!messages.length || !messages.every((b) => b?.author.kind === "user"))
      return null;
    const previousId = input.turnRow.payload.blockId;
    if (typeof previousId !== "string") return null;
    const previous = await this.store.getById(previousId);
    if (
      !previous ||
      previous.author.kind !== "agent" ||
      previous.author.agentId !== input.agentId
    )
      return null;
    // Cross-conversation input must wait for a separate execution turn. This
    // guard also protects older hosts and delayed pickup receipts.
    const conversation = input.prompt.conversation;
    const original = (input.turnRow.payload.prompt as PromptSource | undefined)
      ?.conversation;
    const samePlace = original
      ? conversation?.streamId === original.streamId &&
        conversation?.threadId === original.threadId
      : conversation
        ? conversation.streamId === previous.streamId &&
          conversation.threadId === previous.threadId
        : messages.every(
            (b) =>
              b?.streamId === previous.streamId &&
              b.threadId === previous.threadId
          );
    if (!samePlace) return null;
    const id = derivedBlockId(
      `response:${input.agentId}:${input.turnRow.id}:${input.receiptId}`
    );
    if (id === previousId) return id;
    // Freeze just this response before the turn's current-block pointer moves.
    await this.recordTurnSettled(input);
    await this.store.insertIfAbsent({
      id,
      streamId: previous.streamId,
      author: { kind: "agent", agentId: input.agentId },
      kind: "text",
      origin: "turn",
      data: {
        turnEventId: input.turnRow.id,
        responseTo: ids,
        responseToThreadId: messages[messages.length - 1]!.threadId,
      },
      text: "",
      threadId: previous.threadId,
      replyTo: previous.threadId ? previous.replyTo : null,
    });
    return id;
  }

  async recordResponseSplit(input: {
    agentId: string;
    previousBlockId: string;
  }): Promise<void> {
    const streamId = await this.turnStreamOf(
      input.agentId,
      input.previousBlockId
    );
    if (!streamId) return;
    // Re-publish the old response without its live turn, so a reader already
    // looking at it stops seeing a spinner. The new response streams normally.
    await this.publishEntry(streamId, input.previousBlockId);
  }

  /** Explicit lifecycle actions cancel every pending route for the agent. */
  cancelRouting(agentId: string): void {
    this.deps.routingShadow?.cancel?.(agentId);
  }

  /** A turn settled or was cut: its current response takes its own text. */
  async recordTurnSettled(input: {
    agentId: string;
    turnRow: StreamEventRow;
  }): Promise<void> {
    // A late startup can settle after the next turn has begun routing.
    this.deps.routingShadow?.cancel?.(input.agentId, input.turnRow.id);
    const blockId = input.turnRow.payload.blockId;
    if (typeof blockId !== "string") return;
    const block = await this.store.getById(blockId);
    if (
      block?.origin !== "turn" ||
      block.author.kind !== "agent" ||
      block.author.agentId !== input.agentId ||
      block.kind !== "text"
    )
      return;
    const streamId = block.streamId;
    const turns = await loadTurnEntries(this.store.db, input.agentId, [
      input.turnRow.id,
    ]);
    const turn = turns.get(input.turnRow.id);
    const payload = input.turnRow.payload as TurnPayload;
    // When pickup split the response, the old block keeps its visibility.
    // With no reliable boundary we must surface the whole mixed reply.
    let reveal = false;
    if (block.data?.backgroundTurn && payload.state === "settled") {
      reveal =
        !turn ||
        !!turn.error ||
        turn.interrupted ||
        payload.stopReason === "cancelled";
      for (const { source } of payload.steering ?? []) {
        if (reveal || !(await this.backgroundSource(input.agentId, source))) {
          reveal = true;
          break;
        }
      }
    }
    await this.store.update(blockId, {
      text: turn?.result?.text ?? "",
      ...(reveal ? { data: { ...block.data, backgroundTurn: undefined } } : {}),
    });
    // Join the per-agent compose queue so a read begun before the text update
    // cannot publish its stale row after the final settled row.
    await this.turnPublishes.get(input.agentId)?.done;
    // A late settle may belong to an older turn than the queue's newest row.
    await this.publishBlockEntry(streamId, blockId);
    this.deps.publishUiEvent({ type: "stream.changed", agentId: streamId });
  }

  /** One turn's feed entry, assembled from its stream rows. */
  async loadTurnEntry(agentId: string, turnId: number) {
    const turns = await loadTurnEntries(this.store.db, agentId, [turnId]);
    return turns.get(turnId) ?? null;
  }

  /** The agent's open turn: the block it writes to and the prompt it answers. */
  async currentTurn(
    agentId: string
  ): Promise<{ blockId: string | null; prompts: PromptSource[] } | null> {
    const open = await this.turns.openTurn(agentId);
    if (!open) return null;
    const payload = open.payload as TurnPayload;
    const blockId = open.payload.blockId;
    return {
      blockId: typeof blockId === "string" ? blockId : null,
      prompts: answeredPrompts(payload),
    };
  }

  publishRead(
    agentId: string,
    read: { unreadCount: number; readAt: string; upToAt: string | null }
  ): void {
    this.deps.publishUiEvent({ type: "stream.read", agentId, ...read });
  }

  /**
   * Announce one block as the feed row it now is, read back through the
   * feed's own query. A thread reply is published as itself (the client
   * files it into the open thread) and then its root is published again,
   * since the root's reply count changed.
   */
  private async publishEntry(streamId: string, blockId: string): Promise<void> {
    let entry: StreamBlockEntry | null = null;
    try {
      entry = await loadBlockEntry(
        this.store.db,
        streamId,
        blockId,
        this.heldCheck()
      );
    } catch (error) {
      this.log.warn(
        { err: error, streamId, blockId },
        "stream: could not read a block back for its feed event"
      );
    }
    if (!entry) {
      this.publishChanged(streamId);
      return;
    }
    if (
      entry.block.kind === "text" &&
      entry.block.data?.inlineAnswer &&
      entry.block.replyTo
    ) {
      await this.publishEntry(streamId, entry.block.replyTo);
      return;
    }
    compactFeedTurnDetails([entry.block]);
    this.deps.publishUiEvent({
      type: "stream.entry",
      agentId: streamId,
      entry,
    });
    if (entry.block.threadId) {
      await this.publishEntry(streamId, entry.block.threadId);
    }
  }
  // -------------------------------------------------------------------------
  // Delivery
  // -------------------------------------------------------------------------

  private async canDeliver(
    agentId: string,
    allowInert: boolean
  ): Promise<boolean> {
    const access = await this.delivery().access(agentId);
    if (access.mode === "live") return true;
    if (!allowInert) throw new StreamConflictError(access.message);
    return false;
  }

  /** Resolve once before enqueueing; runtime compares again at actual submission. */
  async resolvePromptSource(
    agentId: string,
    source: PromptSource
  ): Promise<PromptSource> {
    if (source.conversation) return source;
    const streamId = await this.promptStreamOf(agentId, source);
    const answerHost =
      source.source === "chat" && source.answerIn
        ? await this.store.getById(source.answerIn)
        : null;
    const place =
      source.source === "chat"
        ? source.answerIn && answerHost?.streamId === streamId
          ? { threadId: source.answerIn }
          : await this.turnPlaceFor(source.chatMessageId, streamId)
        : null;
    const home =
      place ??
      (streamId === (await this.streamOf(agentId))
        ? await this.homeOf(agentId)
        : null);
    return {
      ...source,
      conversation: { streamId, threadId: home?.threadId ?? null },
    };
  }

  private delivery(): StreamDeliveryAdapter {
    if (!this.deps.delivery) {
      throw new Error("StreamService: no delivery adapter configured.");
    }
    return this.deps.delivery;
  }

  private async senderOf(author: BlockAuthor): Promise<EnvelopeSender> {
    if (author.kind !== "agent") return { kind: author.kind };
    const agent = await this.deps.getAgent(author.agentId);
    return {
      kind: "agent",
      agentId: author.agentId,
      name: agent?.name ?? author.agentId,
    };
  }

  /**
   * Queue the block as a prompt for its recipient and return at once. The
   * detached continuation records true/false on the row and publishes it
   * again; graceful shutdown waits (briefly) for it, and a restart sweeps
   * whatever it could not wait for to delivered=false.
   */
  private async deliverBlock(
    block: Block,
    from: EnvelopeSender,
    attachmentLines: string[] = [],
    extra: {
      answers?: { blockId: string; kind: BlockKind } | null;
      cancels?: { blockId: string; kind: BlockKind } | null;
      delivery?: "auto" | "queue" | "interrupt";
    } = {}
  ): Promise<{ held: boolean }> {
    const toAgentId = block.toAgentId;
    if (!toAgentId) return { held: false };
    return this.deliverBlockTo(block, [toAgentId], from, () => ({
      attachmentLines,
      answers: extra.answers ?? null,
      cancels: extra.cancels ?? null,
      delivery: extra.delivery,
    }));
  }

  /**
   * One block to one or more agents (a post with several `@mentions`):
   * each gets its own envelope; the block reads as delivered once every
   * delivery succeeded, and as held while any is waiting behind a turn.
   */
  private async deliverBlockTo(
    block: Block,
    recipients: readonly string[],
    from: EnvelopeSender,
    perRecipient: (agentId: string) => {
      attachmentLines?: string[];
      answers?: { blockId: string; kind: BlockKind } | null;
      cancels?: { blockId: string; kind: BlockKind } | null;
      delivery?: "auto" | "queue" | "interrupt";
      /** Never combined with other posts. */
      alone?: boolean;
      /** ACP slash command, sent without the Dispatch envelope. */
      rawPrompt?: string;
    }
  ): Promise<{ held: boolean }> {
    const finding = await this.findingOf(block);
    const task = await this.taskRoot(block.streamId);
    const outcomes = new Map<string, boolean>();
    // A post to several agents keeps each outcome of its own, so one
    // recipient that never took it can be seen, and sent again, without
    // disturbing the ones that did. What decides this is who the post was
    // addressed to, not how many are being sent to now: a retry of one
    // copy must not overwrite the other recipients' results.
    const named = addressedTo(block);
    const perAgent = named.length > 1;
    // Everyone the post was addressed to, not just the ones being sent to
    // now: that is who is in the conversation, and each should know the
    // others have it rather than pass it along.
    const nameOf = new Map(
      perAgent
        ? await Promise.all(
            named.map(
              async (id) =>
                [id, (await this.deps.getAgent(id))?.name ?? id] as const
            )
          )
        : []
    );
    const mentioned =
      (block.kind === "text" || block.kind === "task") &&
      (block.data?.mentions?.length ?? 0) > 0;
    const references =
      block.kind === "text" || block.kind === "task"
        ? await Promise.all(
            (block.data?.references ?? []).map(async (id) => ({
              id,
              name: (await this.deps.getAgent(id))?.name ?? id,
            }))
          )
        : [];
    let held = false;
    for (const agentId of recipients) {
      const own = perRecipient(agentId);
      const images = own.rawPrompt
        ? []
        : await this.promptFiles(block.attachments, block.streamId, agentId);
      // A cancellation closes the ask the same way an answer does: it
      // resumes the work the ask came from rather than opening a thread.
      const closes = own.answers ?? own.cancels;
      const structuredAnswer =
        closes?.kind === "question" ||
        closes?.kind === "form" ||
        closes?.kind === "secret";
      const interrupts = (own.delivery ?? block.data?.delivery) === "interrupt";
      const source: PromptSource = {
        source: "chat",
        chatMessageId: block.id,
        userMessage: from.kind === "user",
        ...(structuredAnswer || block.kind !== "text" || own.rawPrompt
          ? { steeringExcluded: true }
          : {}),
        ...(structuredAnswer && { correlatedReply: true as const }),
        // A review, or a word under one of its findings, is what the agent
        // on the other side is waiting for: it reaches a busy agent now.
        ...(block.kind === "review" || finding ? { awaited: true } : {}),
        ...(from.kind === "user" && !structuredAnswer
          ? {
              conversation: {
                streamId: block.streamId,
                threadId: block.threadId,
              },
            }
          : {}),
      };
      // Both runtime routing and prompt prose must name the resumed conversation.
      const answeredRequest =
        structuredAnswer && closes
          ? await this.store.getById(closes.blockId)
          : null;
      if (
        (answeredRequest?.kind === "question" ||
          answeredRequest?.kind === "form") &&
        answeredRequest.data.parentHandled &&
        answeredRequest.data.parentRequestConversation
      ) {
        source.conversation = answeredRequest.data.parentRequestConversation;
      }
      const deliverySource = structuredAnswer
        ? await this.resolvePromptSource(agentId, source)
        : source;
      if (
        block.kind === "text" &&
        block.data?.inlineAnswer &&
        deliverySource.conversation
      ) {
        await this.store.update(block.id, {
          data: {
            ...block.data,
            inlineAnswerConversation: deliverySource.conversation,
          },
        });
      }
      const envelope =
        own.rawPrompt ??
        buildPostEnvelope({
          references,
          blockId: block.id,
          from:
            from.kind === "user" &&
            block.kind === "text" &&
            block.data?.external
              ? { kind: "user", external: block.data.external }
              : from,
          text:
            block.kind === "task"
              ? await this.taskReferenceText(block, agentId)
              : envelopeText(block),
          serverFrozenRouting:
            !!this.deps.routingShadow?.route &&
            from.kind === "user" &&
            !structuredAnswer,
          userThreadTurn:
            from.kind === "user" &&
            !!block.threadId &&
            !structuredAnswer &&
            !finding,
          quotedContext: closes
            ? undefined
            : await this.automaticContext(block, agentId),
          attachmentLines: own.attachmentLines ?? [],
          threadId: structuredAnswer
            ? (deliverySource.conversation?.threadId ?? null)
            : block.threadId,
          finding: finding
            ? {
                id: finding.id,
                title: finding.title,
                opened: finding.authorAgentId === agentId,
              }
            : null,
          answers: own.answers ?? null,
          cancels: own.cancels ?? null,
          addressed:
            mentioned || perAgent
              ? {
                  mention: mentioned,
                  alsoTo: named
                    .filter((id) => id !== agentId)
                    .map((id) => nameOf.get(id) ?? id),
                }
              : null,
          task: task
            ? { id: task.id, title: task.title, column: task.column }
            : null,
        });
      // The stream is being deleted: no new prompt from it. Checked with
      // no await before the handover, so a prompt either is refused here
      // or is queued where `closeStream` can take it back.
      if (this.closingRoots.has(block.streamId)) {
        await this.store.setDelivered(block.id, false);
        return { held };
      }
      const result = this.injectDetached({
        agentId,
        source: deliverySource,
        envelope,
        record: async (delivered) => {
          outcomes.set(agentId, delivered);
          if (perAgent) {
            await this.store.setRecipientDelivered(
              block.id,
              agentId,
              delivered
            );
          }
          if (outcomes.size < recipients.length) {
            // Say so as each one lands: a reader watching a post to three
            // agents sees it arrive three times, not once at the end.
            if (perAgent) await this.publishEntry(block.streamId, block.id);
            return;
          }
          if (perAgent) {
            await this.store.settleDelivered(block.id, named);
          } else {
            await this.store.setDelivered(
              block.id,
              [...outcomes.values()].every(Boolean)
            );
          }
          await this.publishEntry(block.streamId, block.id);
        },
        logContext: { blockId: block.id },
        ...(own.alone ? { alone: true } : {}),
        ...(images.length && !own.rawPrompt ? { images } : {}),
        delivery: interrupts
          ? "interrupt"
          : own.rawPrompt
            ? "queue"
            : (own.delivery ?? block.data?.delivery ?? "auto"),
      });
      held =
        held ||
        result.held ||
        (await this.updateHeld(agentId, { blockId: block.id }));
    }
    return { held };
  }

  /** This tree plus running roots from other sessions; never their children. */
  private async mentionAgents(streamId: string): Promise<Mentionable[]> {
    // A task's conversation names the task's agents first.
    const task = await this.taskRoot(streamId);
    const ids = task
      ? task.agentIds
      : await agentTree(this.deps.pool, streamId);
    const result = await this.deps.pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM agents
       WHERE deleted_at IS NULL
         AND (id = ANY($1::text[]) OR (parent_agent_id IS NULL AND status = 'running'))
       ORDER BY CASE WHEN id = ANY($1::text[]) THEN 0 ELSE 1 END, created_at, id`,
      [ids]
    );
    const tree = result.rows.filter((agent) => ids.includes(agent.id));
    const external = result.rows.filter((agent) => !ids.includes(agent.id));
    return [...tree, ...qualifyExternalMentions(tree, external)];
  }

  private injectDetached(input: {
    agentId: string;
    envelope: string;
    record: (delivered: boolean) => Promise<void>;
    logContext: Record<string, string>;
    /** What the prompt is, for a prompt that is not a block being delivered. */
    source?: PromptSource;
    images?: PromptImage[];
    alone?: boolean;
    delivery?: "auto" | "queue" | "interrupt";
  }): { held: boolean } {
    const { agentId, logContext } = input;
    const delivery = this.delivery();
    let accepted = false;
    const settlement = delivery
      .inject(agentId, input.envelope, {
        ...(input.logContext.blockId &&
        (!input.source || input.source.source === "chat")
          ? { blockId: input.logContext.blockId }
          : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.alone ? { alone: true } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.delivery ? { delivery: input.delivery } : {}),
      })
      .then(
        () => true,
        (error: unknown) => {
          if (
            error instanceof Error &&
            error.name === "QueuedPromptDeletedError"
          )
            return null;
          this.log.warn(
            { err: error, agentId, ...logContext },
            "stream: delivery failed — agent may have exited"
          );
          return false;
        }
      )
      .then(async (delivered) => {
        accepted = true;
        if (delivered !== null) await input.record(delivered);
      })
      .catch((error: unknown) => {
        this.log.error(
          { err: error, agentId, ...logContext },
          "stream: failed to record delivery outcome"
        );
      });
    this.trackDelivery(settlement);
    this.giveUpIfUnwanted({
      agentId,
      taken: () => accepted,
      record: input.record,
      logContext,
    });
    return { held: delivery.held(agentId) };
  }

  /**
   * A prompt an engine never takes would otherwise sit unresolved for the
   * life of the process: the injection promise simply never settles, and a
   * person is left watching "Sending" with nothing scheduled to end it.
   * That is the engine having gone unresponsive — most likely right after
   * being interrupted — so the post is marked undelivered and the reader
   * gets the failed state they can retry from.
   *
   * Waiting behind a long turn is not that. While the agent is busy the
   * prompt is queued exactly as intended, however long that takes, so the
   * watch re-arms instead of failing it. The real outcome always wins: if
   * the engine takes the prompt later, that write lands after this one.
   */
  private giveUpIfUnwanted(input: {
    agentId: string;
    taken: () => boolean;
    record: (delivered: boolean) => Promise<void>;
    logContext: Record<string, string>;
  }): void {
    const { agentId, logContext } = input;
    const wait = () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, DELIVERY_GIVE_UP_MS);
        // Never a reason to hold the process open.
        timer.unref?.();
      });
    void (async () => {
      for (;;) {
        await wait();
        if (input.taken()) return;
        // Still queued behind the agent's own work: that is the queue
        // doing its job, so keep waiting.
        if (this.delivery().activeTurn(agentId)) continue;
        // Held for a runner update, which is bounded: the queue again.
        if (await this.updateHeld(agentId, logContext)) continue;
        this.log.warn(
          { agentId, ...logContext },
          "stream: the engine never took this prompt; marking it undelivered"
        );
        await input
          .record(false)
          .catch((error: unknown) =>
            this.log.error(
              { err: error, agentId, ...logContext },
              "stream: failed to record a given-up delivery"
            )
          );
        return;
      }
    })();
  }

  /**
   * A runner update can defer a prompt before it reaches any queue, so the
   * agent's own busy state alone doesn't say it is held.
   */
  private async updateHeld(
    agentId: string,
    logContext: Record<string, string>
  ): Promise<boolean> {
    try {
      return (await this.delivery().updateHeld?.(agentId)) === true;
    } catch (error) {
      this.log.warn(
        { err: error, agentId, ...logContext },
        "stream: could not check runner update hold"
      );
      return false;
    }
  }

  async recoverPendingDeliveries(): Promise<string[]> {
    const streamIds = [
      ...new Set([
        ...(await this.store.sweepPendingDeliveries()),
        ...(await this.store.sweepPendingReactions()),
      ]),
    ];
    for (const streamId of streamIds) this.publishChanged(streamId);
    await this.resendFindingNotices();
    return streamIds;
  }

  private trackDelivery(settlement: Promise<unknown>): void {
    this.inFlightDeliveries.add(settlement);
    void settlement.finally(() => {
      this.inFlightDeliveries.delete(settlement);
    });
  }

  get inFlightDeliveryCount(): number {
    return this.inFlightDeliveries.size;
  }

  async waitForInFlightDeliveries(timeoutMs: number): Promise<boolean> {
    if (this.inFlightDeliveries.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      const pending = Promise.allSettled([...this.inFlightDeliveries]).then(
        () => true as const
      );
      return await Promise.race([pending, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // Threads, attachments
  // -------------------------------------------------------------------------

  /**
   * Where a reply lands: `replyTo` may name a block that opens a thread (a
   * top-level block, or one another block shows) or a reply inside one
   * (then the thread is that reply's). Must be on this stream.
   */
  private async resolveThread(
    streamId: string,
    replyTo: string | null
  ): Promise<{ threadId: string; replyTo: string } | null> {
    if (replyTo === null) return null;
    if (!isBlockId(replyTo)) {
      throw new StreamValidationError(
        "replyTo must be a block id from a DISPATCH POST envelope or a post result."
      );
    }
    const target = await this.store.getById(replyTo);
    if (!target || target.streamId !== streamId) {
      throw new StreamValidationError(
        "replyTo must name a block on this stream."
      );
    }
    return { threadId: await this.threadHostFor(target), replyTo: target.id };
  }

  /**
   * Send a post that never arrived to its agent again. The same block, not
   * a new one: the words keep their place in the stream and the row's
   * state goes back to pending.
   *
   * The envelope is rebuilt from what the block itself records rather than
   * from the send that first made it — who else it named, the files it
   * carries, the ask it answers. Each is derivable, and getting one wrong
   * is quiet (an answer that never says what it answers), so this is the
   * one place that knows how to reconstruct all of them.
   */
  async controlQueuedMessage(
    streamId: string,
    blockId: string,
    action: QueuedPromptAction,
    keepDelivery = false
  ): Promise<{ ok: true }> {
    const block = await this.store.getById(blockId);
    if (
      !block ||
      block.streamId !== streamId ||
      block.author.kind !== "user" ||
      !block.toAgentId ||
      block.origin
    ) {
      throw new StreamValidationError("Queued user message not found.");
    }
    if (
      action !== "delete" &&
      block.kind === "text" &&
      block.data?.acpCommand
    ) {
      throw new StreamValidationError(
        "ACP commands must wait for the current turn to finish."
      );
    }
    if (keepDelivery) {
      const recipients = (block.delivery ?? [])
        .filter((entry) => entry.state === "pending" || entry.state === "held")
        .map((entry) => entry.agentId);
      if (
        action !== "interrupt" ||
        block.delivered !== null ||
        !recipients.length ||
        !(await this.delivery().interruptDelivery?.(recipients, blockId))
      ) {
        throw new StreamConflictError(
          "This message cannot interrupt now: no recipient has interruptible active work. Your delivery attempt is unchanged."
        );
      }
      // No injection, queue promotion, or persisted interrupt intent: keep the attempt.
      return { ok: true };
    }
    // Send now on a post from another conversation than the turn running
    // there comes back as an interrupt: that turn stops and the post opens
    // the next one, so the reply lands where it was sent.
    const claimed =
      block.delivered === null
        ? this.delivery().controlQueuedPrompt?.(
            addressedTo(block),
            blockId,
            action
          )
        : false;
    if (!claimed) {
      throw new StreamConflictError(
        action === "interrupt"
          ? "This message cannot interrupt now: it is no longer queued, or the agent cannot stop its turn. Refresh and try again."
          : "This message is no longer queued. Refresh and try again."
      );
    }
    if (action === "delete") await this.store.deleteQueuedMessage(blockId);
    // The post now carries the intent it was given, the same as one sent
    // as an interrupt from the composer: the row reads "Stop requested",
    // and a retry after a failed stop asks to interrupt again.
    if (action === "interrupt" || claimed === "interrupt") {
      await this.store.update(blockId, {
        data: { ...(block.data ?? {}), delivery: "interrupt" },
      });
      await this.publishEntry(streamId, blockId);
    }
    this.publishChanged(streamId);
    if (block.threadId) await this.publishEntry(streamId, block.threadId);
    return { ok: true };
  }

  async retryDelivery(
    streamId: string,
    blockId: string
  ): Promise<{ block: Block; held: boolean }> {
    return this.withWrite(streamId, () => this.writeRetry(streamId, blockId));
  }

  private async writeRetry(
    streamId: string,
    blockId: string
  ): Promise<{ block: Block; held: boolean }> {
    const block = await this.store.getById(blockId);
    if (!block || block.streamId !== streamId) {
      throw new StreamValidationError("Block not found.");
    }
    if (
      block.kind === "text" &&
      typeof block.data?.scheduledMessageId === "string"
    ) {
      throw new StreamConflictError(
        "Scheduled deliveries are not retried; the schedule owns redelivery."
      );
    }
    if (!block.toAgentId) {
      throw new StreamValidationError("That post was not addressed to anyone.");
    }
    // A finding is carried by its review; what a finding sends on its own
    // is the notice that it was settled or reopened, to whoever missed it.
    if (block.kind === "finding") {
      const missed = (block.delivery ?? [])
        .filter((entry) => entry.state === "failed")
        .map((entry) => entry.agentId);
      if (missed.length === 0) {
        throw new StreamConflictError("That notice was already delivered.");
      }
      for (const id of missed) await this.canDeliver(id, false);
      const { held } = await this.sendFindingNotices(block, missed);
      return { block: (await this.store.getById(block.id)) ?? block, held };
    }
    if (block.delivered !== false) {
      throw new StreamConflictError(
        block.delivered === true
          ? "That post was already delivered."
          : "That post is still being delivered."
      );
    }
    const named = addressedTo(block);
    // Only the agents that never took it. A post to three agents where one
    // engine died is sent again to that one alone; the other two have read
    // it, and a second copy would read as the person repeating themselves.
    const missed = (block.delivery ?? [])
      .filter((entry) => entry.state === "failed")
      .map((entry) => entry.agentId);
    const recipients = missed.length > 0 ? missed : named;
    // An agent that cannot take a prompt gets the reason now rather than a
    // second spinner: a retry is for a message that missed, not a way to
    // wake something that is not running.
    for (const id of recipients) await this.canDeliver(id, false);
    return this.deliverAgain(block, recipients);
  }

  /**
   * Send a post to `recipients` once more, as the post it was: the same
   * words, attachments and the ask it answered. Its row goes back to
   * pending for them while it goes.
   */
  private async deliverAgain(
    block: Block,
    recipients: string[]
  ): Promise<{ block: Block; held: boolean }> {
    const streamId = block.streamId;
    const mentioned =
      block.kind === "text" || block.kind === "task"
        ? (block.data?.mentions ?? [])
        : undefined;
    const named = addressedTo(block);
    // The first send persisted this intent. Retrying must not reclassify it
    // against the host's current command list: it may be unavailable while
    // the host reconnects, and wrapping the prompt would change its meaning.
    const rawCommand =
      block.kind === "text" &&
      block.author.kind === "user" &&
      block.data?.acpCommand === true &&
      block.attachments.length === 0 &&
      !mentioned?.length &&
      named.length === 1 &&
      recipients.length === 1;
    const agents = await Promise.all(named.map((id) => this.requireAgent(id)));
    const lines = new Map(
      await Promise.all(
        agents.map(
          async (agent) =>
            [
              agent.id,
              block.attachments.length > 0
                ? await this.describeAttachments(agent, block.attachments)
                : [],
            ] as const
        )
      )
    );
    // The ask this post answers, from the ask's own record of who answered
    // it — not from the fact that the post replies to a question, which a
    // plain comment in the same thread also does.
    const answered = block.replyTo
      ? await this.store.getById(block.replyTo)
      : null;
    let answers: { blockId: string; kind: BlockKind } | null = null;
    let cancels: { blockId: string; kind: BlockKind } | null = null;
    if (isAskBlock(answered)) {
      const settled = askReplyIds(answered);
      if (settled.answer === block.id) {
        // The file a secret reply names is gone: sending the path again
        // would hand the agent a dead path.
        if (answered.kind === "secret" && answered.state?.deletion) {
          throw new StreamConflictError(
            "That secret's file was already deleted; the agent can request it again."
          );
        }
        answers = { blockId: answered.id, kind: answered.kind };
      } else if (settled.cancel === block.id) {
        cancels = { blockId: answered.id, kind: answered.kind };
      }
    }
    const from = await this.senderOf(block.author);
    if (!(await this.store.markDelivering(block.id, recipients))) {
      throw new StreamValidationError("Block not found.");
    }
    const pending = { ...block, delivered: null };
    await this.publishEntry(streamId, block.id);
    const { held } = await this.deliverBlockTo(
      pending,
      recipients,
      from,
      (agentId) => ({
        ...(rawCommand ? { rawPrompt: block.text, alone: true } : {}),
        attachmentLines: lines.get(agentId) ?? [],
        answers,
        cancels,
      })
    );
    return { block: pending, held };
  }

  /**
   * Run a failed turn again: the agent's latest turn, failed on an error a
   * later attempt could clear. The turn's entry says "retried" at once; a
   * retry that never reaches the agent is offered again.
   */
  async retryTurn(streamId: string, blockId: string): Promise<void> {
    const block = await this.store.getById(blockId);
    const turnId = block ? turnAnchorOf(block) : null;
    if (
      !block ||
      block.streamId !== streamId ||
      turnId === null ||
      block.author.kind !== "agent"
    ) {
      throw new StreamValidationError("Turn not found.");
    }
    const agentId = block.author.agentId;
    if ((await loadNewestTurnBlockId(this.store.db, agentId)) !== blockId) {
      throw new StreamConflictError(
        "The agent has had a turn since; only its latest turn can be retried."
      );
    }
    await this.canDeliver(agentId, false);
    const taken = await this.turns.takeRetry(agentId, turnId);
    if (!taken) {
      throw new StreamConflictError("That turn can't be retried.");
    }
    // A lapsed sign-in fails again on the same engine; its offer is the
    // sign-in (resendAfterSignIn), which restarts the agent first.
    if ((taken.payload as TurnPayload).errorKind === AUTHENTICATION_REQUIRED) {
      await this.turns.reopenRetry(agentId, turnId);
      await this.publishBlockEntry(streamId, blockId);
      throw new StreamConflictError(
        "That turn failed on sign-in; sign the engine in to send it again."
      );
    }
    const error = (taken.payload as TurnPayload).error ?? "";
    await this.publishBlockEntry(streamId, blockId);
    this.injectDetached({
      agentId,
      envelope: buildRetryTurnEnvelope(error),
      record: async (delivered) => {
        if (delivered) return;
        await this.turns.reopenRetry(agentId, turnId);
        await this.publishBlockEntry(streamId, blockId);
      },
      logContext: { blockId, reason: "retry-turn" },
      // Not the failed turn's block being delivered: a prompt of
      // Dispatch's own, which the feed shows as the notice above the
      // turn it opens.
      source: { source: "system", text: RETRY_TURN_NOTICE },
    });
  }

  /**
   * After the engine is signed in again: the turn that failed on the lapsed
   * sign-in is sent again as it was. `restart` brings the agent back up on
   * the new sign-in first. The posts that opened the turn go to the agent
   * once more; a turn some other prompt opened gets the retry notice. The
   * entry says "retried" at once, and offers the sign-in again if the
   * restart or the send fails.
   */
  async resendAfterSignIn(
    streamId: string,
    blockId: string,
    restart: (agentId: string) => Promise<void>
  ): Promise<void> {
    const block = await this.store.getById(blockId);
    const turnId = block ? turnAnchorOf(block) : null;
    if (
      !block ||
      block.streamId !== streamId ||
      turnId === null ||
      block.author.kind !== "agent"
    ) {
      throw new StreamValidationError("Turn not found.");
    }
    const agentId = block.author.agentId;
    if ((await loadNewestTurnBlockId(this.store.db, agentId)) !== blockId) {
      throw new StreamConflictError(
        "The agent has had a turn since; only its latest turn can be sent again."
      );
    }
    const taken = await this.turns.takeRetry(agentId, turnId);
    if (!taken) throw new StreamConflictError("That turn can't be sent again.");
    const payload = taken.payload as TurnPayload;
    const reopen = async () => {
      await this.turns.reopenRetry(agentId, turnId);
      await this.publishBlockEntry(streamId, blockId);
    };
    if (payload.errorKind !== AUTHENTICATION_REQUIRED) {
      await reopen();
      throw new StreamConflictError("That turn did not fail on sign-in.");
    }
    await this.publishBlockEntry(streamId, blockId);
    // Once a post has gone, the offer stays taken: taking it again would
    // send that post twice. A later post that failed says so on its own row.
    let sent = false;
    try {
      await restart(agentId);
      await this.canDeliver(agentId, false);
      const prompt = payload.prompt;
      const posts =
        prompt.source === "chat"
          ? await Promise.all(
              (prompt.chatMessageIds ?? [prompt.chatMessageId]).map((id) =>
                this.store.getById(id)
              )
            )
          : [];
      const resend = posts.filter(
        (post): post is Block => !!post && addressedTo(post).includes(agentId)
      );
      if (resend.length > 0) {
        for (const post of resend) {
          await this.deliverAgain(post, [agentId]);
          sent = true;
        }
        return;
      }
    } catch (error) {
      if (!sent) await reopen();
      throw error;
    }
    this.injectDetached({
      agentId,
      envelope: buildRetryTurnEnvelope(payload.error ?? ""),
      record: async (delivered) => {
        if (!delivered) await reopen();
      },
      logContext: { blockId, reason: "resend-after-sign-in" },
      source: { source: "system", text: RETRY_TURN_NOTICE },
    });
  }

  /**
   * The finding a post is about, for its envelope: the one whose thread it
   * is in. Null for a post anywhere else.
   */
  private async findingOf(block: Block): Promise<{
    id: string;
    title: string;
    authorAgentId: string | null;
  } | null> {
    if (!block.threadId) return null;
    const host = await this.store.getById(block.threadId);
    if (host?.kind !== "finding") return null;
    return {
      id: host.id,
      title: host.data.title,
      authorAgentId: host.author.kind === "agent" ? host.author.agentId : null,
    };
  }

  /**
   * Refuses an agent that may not write in the task's conversation: one
   * removed from the task, or outside its project and not on it.
   */
  private async requireTaskWriter(
    task: string | TaskStreamRoot,
    agentId: string
  ): Promise<TaskStreamRoot> {
    const root = typeof task === "string" ? await this.taskRoot(task) : task;
    if (!root) throw new StreamNotFoundError(`Task ${String(task)} not found.`);
    this.requireNotRemoved(root, agentId);
    if (!(await this.inTaskConversation(root, agentId)))
      throw new StreamValidationError(
        `You are not in task ${root.id}'s project; only agents in its project post in its conversation.`
      );
    return root;
  }

  private async requireAgent(agentId: string): Promise<StreamAgent> {
    const agent = await this.deps.getAgent(agentId);
    if (!agent) throw new StreamValidationError(`Agent ${agentId} not found.`);
    return agent;
  }

  private previewResolver: PreviewAttachmentResolver | null = null;

  /** Wired after construction: the preview service posts through this one. */
  attachPreviews(resolver: PreviewAttachmentResolver): void {
    this.previewResolver = resolver;
  }

  /** Re-announce stored blocks whose content changed outside a write here. */
  async republishBlocks(
    blocks: Array<{ id: string; streamId: string }>
  ): Promise<void> {
    for (const block of blocks)
      await this.publishEntry(block.streamId, block.id).catch(() => {});
  }

  /** Attachments as an agent gives them: a `path` is uploaded first. */
  private async resolveAgentAttachments(
    agent: StreamAgent,
    inputs: BlockAttachmentInput[]
  ): Promise<ChatAttachment[]> {
    const out: ChatAttachment[] = [];
    for (const input of inputs) {
      if (input.type === "preview") {
        if (
          input.url !== undefined ||
          input.title !== undefined ||
          !input.previewId
        )
          throw new StreamValidationError(LEGACY_PREVIEW_ATTACHMENT_ERROR);
        if (!this.previewResolver)
          throw new StreamValidationError(
            "Preview attachments are not available here."
          );
        try {
          out.push(
            await this.previewResolver.resolveAttachment(
              agent.id,
              input.previewId
            )
          );
        } catch (error) {
          throw new StreamValidationError(
            error instanceof Error ? error.message : String(error)
          );
        }
        continue;
      }
      if (input.type === "file" && input.path) {
        if (!this.deps.uploadFile) {
          throw new StreamValidationError(
            "File uploads are not available here."
          );
        }
        const uploaded = await this.deps.uploadFile(agent.id, {
          filePath: input.path,
          description: input.description ?? path.basename(input.path),
        });
        out.push(
          await this.resolveFile([agent.id], {
            fileName: uploaded.fileName,
            caption: input.caption,
          })
        );
        continue;
      }
      out.push(...(await this.resolveAttachmentsFor(agent, [input])));
    }
    return out;
  }

  /**
   * `owners` are other agents whose files a person may attach here: on a
   * task, everyone on it, since the file was uploaded under whoever was
   * the task's agent at the time. The recipient's own file wins a name
   * clash.
   */
  private async resolveAttachmentsFor(
    agent: StreamAgent,
    inputs: Array<ChatUserAttachmentInput | BlockAttachmentInput>,
    owners: readonly string[] = []
  ): Promise<ChatAttachment[]> {
    const out: ChatAttachment[] = [];
    for (const input of inputs) {
      if (input.type === "file") {
        out.push(
          await this.resolveFile([...new Set([agent.id, ...owners])], input)
        );
      } else if (input.type === "preview") {
        // Only an agent's own managed previews (resolveAgentAttachments).
        throw new StreamValidationError(LEGACY_PREVIEW_ATTACHMENT_ERROR);
      } else if (input.type === "link" || input.type === "pr") {
        const url = chatUrlSchema.safeParse(input.url);
        if (!url.success) {
          throw new StreamValidationError(
            "url must be an absolute http or https URL, or an app path starting with /."
          );
        }
        out.push({
          type: input.type,
          url: url.data,
          ...(input.title ? { title: input.title } : {}),
        });
      } else {
        out.push(input);
      }
    }
    return out;
  }

  /**
   * The files a prompt hands to the receiving session, with the name each is
   * put under there. Delivery leaves non-images out of the ACP prompt.
   */
  private async promptFiles(
    attachments: ChatAttachment[],
    fallbackOwnerId: string,
    recipientId: string
  ): Promise<PromptImage[]> {
    const files: PromptImage[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== "file") continue;
      // Attachment metadata was resolved against the file registry on posting.
      // Use its owner, even when the post is addressed to another agent.
      if (path.basename(attachment.fileName) !== attachment.fileName) continue;
      const owner = await this.requireAgent(
        attachment.ownerAgentId ?? fallbackOwnerId
      );
      files.push({
        path: path.join(
          resolveFilesDir(owner.id, owner.filesDir, this.deps.filesRoot),
          attachment.fileName
        ),
        mimeType: attachment.mimeType ?? "application/octet-stream",
        runnerName: this.runnerInputName(attachment, owner, recipientId),
      });
    }
    return files;
  }

  private runnerInputName(
    attachment: Extract<ChatAttachment, { type: "file" }>,
    owner: StreamAgent,
    recipientId: string
  ): string {
    return owner.id === recipientId
      ? attachment.fileName
      : `attachment-${attachment.fileId}${path.extname(attachment.fileName).slice(0, 32)}`;
  }

  /** Keep file-tool fallback paths aligned with the actual attachment owner. */
  private async describeAttachments(
    agent: StreamAgent,
    attachments: ChatAttachment[]
  ): Promise<string[]> {
    const lines: string[] = [];
    for (const attachment of attachments) {
      switch (attachment.type) {
        case "file": {
          const owner =
            attachment.ownerAgentId && attachment.ownerAgentId !== agent.id
              ? await this.requireAgent(attachment.ownerAgentId)
              : agent;
          const filesDir = resolveFilesDir(
            owner.id,
            owner.filesDir,
            this.deps.filesRoot
          );
          const mime = attachment.mimeType ?? "application/octet-stream";
          // Delivery points this path at where the agent opens the file.
          lines.push(
            `- file: ${path.join(filesDir, attachment.fileName)} (${mime}, ${formatAttachmentSize(attachment.sizeBytes)})${attachment.caption ? ` caption: ${JSON.stringify(attachment.caption)}` : ""}`
          );
          break;
        }
        case "link":
        case "pr":
          lines.push(
            `- ${attachment.type}: ${attachment.url}${attachment.title ? ` — ${attachment.title}` : ""}`
          );
          break;
        case "preview":
          lines.push(`- preview: ${attachment.title} (${attachment.openUrl})`);
          break;
        case "code":
          lines.push(
            `- code${attachment.path ? ` (${attachment.path})` : ""}:\n${attachment.code}`
          );
          break;
      }
    }
    return lines;
  }

  private async resolveFile(
    agentIds: readonly string[],
    input: { fileName?: string; fileId?: number; caption?: string }
  ): Promise<ChatAttachment> {
    const parsedCaption = attachmentCaptionSchema
      .optional()
      .safeParse(input.caption);
    if (!parsedCaption.success) {
      throw new StreamValidationError(
        "Attachment caption must be text of at most 2000 characters."
      );
    }
    const caption = parsedCaption.data || undefined;
    const fileName = input.fileName?.trim();
    if (fileName && !isValidStoredFileName(fileName)) {
      throw new StreamValidationError(
        "Invalid attachment file name (maximum 255 bytes)."
      );
    }
    const fileId =
      typeof input.fileId === "number" && Number.isInteger(input.fileId)
        ? input.fileId
        : undefined;
    if (!fileName && fileId === undefined) {
      throw new StreamValidationError(
        "file attachments need fileName, fileId or path."
      );
    }
    if (fileName && fileId !== undefined) {
      throw new StreamValidationError(
        "file attachments take either fileName or fileId, not both."
      );
    }
    type FileRow = {
      id: number;
      agent_id: string;
      file_name: string;
      size_bytes: number;
      mime_type: string;
    };
    const result = await this.deps.pool.query<FileRow>(
      `SELECT id, agent_id, file_name, size_bytes, mime_type FROM files
        WHERE agent_id = ANY($1::text[])
          AND CASE WHEN $2::text IS NOT NULL THEN file_name = $2::text ELSE id = $3::int END
        ORDER BY array_position($1::text[], agent_id), id DESC
        LIMIT 1`,
      [agentIds, fileName ?? null, fileId ?? null]
    );
    let match: FileRow | undefined = result.rows[0];
    if (!match && fileName) {
      // Uploads are stored under a timestamped name; an agent usually asks
      // for the name it uploaded. The newest upload of that name wins.
      const byOriginal = await this.deps.pool.query<FileRow>(
        `SELECT id, agent_id, file_name, size_bytes, mime_type FROM files
          WHERE agent_id = ANY($1::text[]) AND file_name ~ $2::text
          ORDER BY array_position($1::text[], agent_id), id DESC
          LIMIT 1`,
        [agentIds, storedFileNamePattern(fileName)]
      );
      match = byOriginal.rows[0];
    }
    if (!match) {
      throw new StreamValidationError(
        `Unknown file ${fileName ? `"${fileName}"` : `#${fileId}`} — use the fileName from its block or list_files, or attach it by path to upload it first.`
      );
    }
    if (!isValidStoredFileName(match.file_name)) {
      throw new StreamValidationError(
        "Invalid stored attachment file name (maximum 255 bytes)."
      );
    }
    return {
      type: "file",
      ...(caption ? { caption } : {}),
      fileId: match.id,
      fileName: match.file_name,
      sizeBytes: match.size_bytes,
      mimeType: match.mime_type,
      ownerAgentId: match.agent_id,
    };
  }
}

/**
 * A finding's change, as the wire carries it: `{ status }` with a word
 * (`open`, `fixed`, `dismissed`; `resolved` means fixed unless the
 * resolution says otherwise) and an optional note, or the word alone. It
 * ends up as the stored record: `open`, or `resolved` with a resolution.
 */
function parseFindingPatch(value: unknown): {
  status: BlockFindingStatus;
  resolution?: BlockFindingResolution;
  note?: string;
} {
  const bad = () =>
    new StreamValidationError(
      'A finding\'s state is { status: "open" | "fixed" | "dismissed", note? }.'
    );
  const word =
    typeof value === "string"
      ? value
      : value && typeof value === "object"
        ? (value as { status?: unknown }).status
        : undefined;
  const record =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  let status: BlockFindingStatus;
  let resolution: BlockFindingResolution | undefined;
  if (word === "open") {
    status = "open";
  } else if (word === "fixed" || word === "dismissed") {
    status = "resolved";
    resolution = word;
  } else if (word === "resolved") {
    status = "resolved";
    const given = record.resolution;
    if (given !== undefined && given !== "fixed" && given !== "dismissed") {
      throw bad();
    }
    resolution = (given as BlockFindingResolution | undefined) ?? "fixed";
  } else {
    throw bad();
  }
  const note = record.note;
  if (note !== undefined && typeof note !== "string") throw bad();
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (trimmed.length > BLOCK_TEXT_MAX_CHARS) {
    throw new StreamValidationError(
      `A finding's note must be ${BLOCK_TEXT_MAX_CHARS} characters or fewer.`
    );
  }
  return {
    status,
    ...(resolution ? { resolution } : {}),
    ...(trimmed ? { note: trimmed } : {}),
  };
}

/** A state patch with `by`/`at` stamped onto what it touches. */
function stampState(
  kind: "finding" | "tasks",
  patch: Record<string, unknown>,
  by: BlockAuthor
): Record<string, unknown> {
  const at = new Date().toISOString();
  if (kind === "finding") {
    const stamped: BlockFindingState = { ...parseFindingPatch(patch), by, at };
    return stamped;
  }
  const items = patch.items;
  if (!items || typeof items !== "object") {
    throw new StreamValidationError("state.items is required for tasks.");
  }
  const stamped: Record<string, string> = {};
  for (const [id, value] of Object.entries(items as Record<string, unknown>)) {
    if (!["todo", "now", "done"].includes(value as string)) {
      throw new StreamValidationError(
        `task "${id}" status must be todo, now or done.`
      );
    }
    stamped[id] = value as string;
  }
  return { items: stamped };
}

/** "Finding "title" fixed: note" / "… dismissed" / "… reopened". */
function describeFindingChange(
  title: string,
  state: BlockFindingState
): string {
  const what =
    state.status === "open"
      ? "reopened"
      : state.resolution === "dismissed"
        ? "dismissed"
        : "fixed";
  return `Finding "${title}" ${what}${state.note ? `: ${state.note}` : "."}`;
}

/**
 * The line under a finding change that says whose move it is. `side` is
 * who reads it: the finding's author (the reviewer) or the agent it is for
 * (whose work it is). The reviewer decides when a finding is settled.
 */
function findingMoveHint(
  finding: Extract<Block, { kind: "finding" }>,
  side: "author" | "addressee",
  /** Every finding of its review is now resolved. */
  settled = false
): string {
  const reopened = finding.state.status === "open";
  if (side === "addressee") {
    if (reopened) {
      return `It is yours to address again: make the change and say what you changed under it, post({ replyTo: "${finding.id}", text }). Its reviewer resolves it.`;
    }
    return settled
      ? "Nothing to do on your side unless it is reopened. Every finding in this review is settled: carry on with whatever was waiting on it."
      : "Nothing to do on your side unless it is reopened.";
  }
  return reopened
    ? "The agent whose work it is will answer under it."
    : "Nothing to do unless you disagree; reopen it with a note if so.";
}

function describeStateChange(
  block: Block,
  patch: Record<string, unknown>
): string {
  if (block.kind === "finding") {
    return describeFindingChange(block.data.title, block.state);
  }
  if (block.kind === "tasks") {
    return Object.entries(patch.items as Record<string, string>)
      .map(([id, v]) => `Task ${id} is now ${v}.`)
      .join("\n");
  }
  return "";
}

/** What the agent is told when the user provides a secret: never the value. */
function secretProvidedText(
  name: string,
  filePath: string,
  expiresAt: Date
): string {
  const quoted = `'${filePath.replaceAll("'", `'\\''`)}'`;
  return [
    `Secret "${name}" provided: ${filePath}`,
    `Use it as \`"$(cat ${quoted})"\`; don't print it. Deleted at ${expiresAt.toISOString()}, when you stop, when Dispatch restarts, or with delete_secret({ name: "${name}" }). If the file is gone, request it again.`,
  ].join("\n");
}

function describeInput(block: Block): string {
  if (block.kind === "question") {
    return block.data.options.map((o) => o.label).join(" / ");
  }
  if (block.kind === "secret") return block.data.label;
  if (block.kind === "form") return block.data.title ?? "Form";
  return block.text;
}

/**
 * The prompts a turn's current response answers, from what the turn itself
 * recorded, used to place a mid-turn ask in the Slack thread it
 * answers. Before any split: the turn's prompt plus posts steered into it.
 * After a split: only that response's prompt plus posts steered in after it
 * began, so a later response never answers an earlier prompt (even one whose
 * own response said nothing). A pickup whose own response is about to start
 * (`pendingResponse`) belongs to that next response.
 */
export function answeredPrompts(payload: TurnPayload): PromptSource[] {
  const pending = payload.pendingResponse?.source;
  const pendingIds = new Set(
    pending?.source === "chat"
      ? (pending.chatMessageIds ?? [pending.chatMessageId])
      : []
  );
  const steering = payload.steering ?? [];
  let all: PromptSource[];
  if (payload.responsePrompt) {
    const current = payload.responseReceipts?.at(-1);
    const start = current
      ? steering.findIndex((s) => s.receiptId === current)
      : -1;
    all = [
      payload.responsePrompt,
      ...(start >= 0 ? steering.slice(start + 1) : []).map((s) => s.source),
    ];
  } else {
    all = [payload.prompt, ...steering.map((s) => s.source)];
  }
  return all.flatMap((source): PromptSource[] => {
    if (!source) return [];
    if (source.source !== "chat") return [source];
    const ids = (source.chatMessageIds ?? [source.chatMessageId]).filter(
      (id) => !pendingIds.has(id)
    );
    if (!ids.length) return [];
    return [{ ...source, chatMessageId: ids[0]!, chatMessageIds: ids }];
  });
}
