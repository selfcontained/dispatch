/** Runner-owned session events. */
import {
  array,
  boolean,
  integer,
  number,
  json,
  literal,
  nullable,
  object,
  optional,
  string,
  union,
  type Infer,
} from "./schema.js";
import { permissionRequest } from "./permissions.js";
export const SESSION_EVENTS_VERSION = 1;
export const adapterIdentity = object({
  name: string,
  version: string,
  patched: boolean,
  tested: boolean,
});
export const sessionIdentity = object({
  eventsVersion: integer,
  adapter: nullable(adapterIdentity),
  engineProtocol: nullable(object({ name: literal("acp"), version: integer })),
});
export type SessionIdentity = Infer<typeof sessionIdentity>;
export const contentPart = union(
  object({ type: literal("text"), text: string }),
  object({
    type: literal("image"),
    mimeType: string,
    data: optional(string),
    uri: optional(string),
  }),
  object({
    type: literal("file"),
    uri: string,
    name: optional(string),
    mimeType: optional(string),
    text: optional(string),
  })
);
export const toolContent = union(
  object({ type: literal("text"), text: string }),
  object({
    type: literal("image"),
    mimeType: string,
    data: optional(string),
    uri: optional(string),
  }),
  object({
    type: literal("file"),
    uri: string,
    name: optional(string),
    mimeType: optional(string),
  }),
  object({
    type: literal("diff"),
    path: string,
    oldText: nullable(string),
    newText: string,
  }),
  object({ type: literal("terminal"), terminalId: string })
);
export const toolKind = literal(
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other"
);
export const toolStatus = literal(
  "pending",
  "in_progress",
  "completed",
  "failed"
);
const locations = array(object({ path: string, line: optional(integer) }));
export const turnErrorKind = literal(
  "authentication_required",
  "access_denied",
  "quota_exhausted",
  "rate_limited",
  "overloaded",
  "server_error",
  "transport_lost",
  "no_result",
  "bad_request",
  "context_exhausted",
  "unknown"
);
export const stopReason = literal(
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled"
);
export const tokenUsage = object({
  inputTokens: integer,
  outputTokens: integer,
  totalTokens: integer,
  thoughtTokens: optional(integer),
  cachedReadTokens: optional(integer),
  cachedWriteTokens: optional(integer),
});
export const settingRole = literal("model", "effort", "mode", "other");
const settingFields = {
  id: string,
  name: string,
  description: optional(string),
  role: settingRole,
  /** Optional on older hosts. Keep the closed v1 role set compatible. */
  category: optional(string),
};
export const sessionSetting = union(
  object({
    ...settingFields,
    kind: literal("select"),
    current: string,
    choices: array(
      object({
        value: string,
        name: string,
        description: optional(string),
        group: optional(string),
        /** Effort levels advertised for this model, independent of the active model. */
        reasoningEfforts: optional(
          object({ values: array(string), recommended: optional(string) })
        ),
        recommended: optional(boolean),
      })
    ),
  }),
  object({ ...settingFields, kind: literal("boolean"), current: boolean })
);
export const sessionCommand = object({
  name: string,
  description: string,
  inputHint: optional(string),
});
const receipt = { receiptId: string, source: optional(json), at: string };
/** Display-only plan windows reported by this session. Never include account
 * identifiers, provider-specific pools, credit balances or reset tokens. */
const sessionQuota = object({
  engine: literal("claude", "codex"),
  observedAt: string,
  windows: array(
    object({
      kind: literal("five_hour", "weekly"),
      usedPercent: number,
      resetsAt: optional(string),
    })
  ),
});
export type SessionQuota = Infer<typeof sessionQuota>;
export const sessionEvent = union(
  object({
    type: literal("steered"),
    text: string,
    source: optional(json),
    receiptId: optional(string),
    at: optional(string),
  }),
  object({ type: literal("prompt_delivered"), ...receipt }),
  object({ type: literal("steering_picked_up"), ...receipt }),
  object({ type: literal("permissions"), requests: array(permissionRequest) }),
  object({
    type: literal("turn"),
    state: literal("started"),
    text: string,
    origin: literal("prompt", "engine"),
    source: optional(json),
    model: optional(string),
    sessionId: optional(string),
  }),
  object({
    type: literal("turn"),
    state: literal("settled"),
    stopReason: optional(stopReason),
    usage: optional(tokenUsage),
    error: optional(string),
    errorKind: optional(turnErrorKind),
    engineErrorCode: optional(string),
    resetsAt: optional(string),
    /** A rejection can request a refresh without replacing the session's windows. */
    quotaRejectedAt: optional(string),
    quota: optional(sessionQuota),
  }),
  object({
    type: literal("message_chunk"),
    stream: literal("assistant", "thought"),
    messageId: optional(string),
    part: contentPart,
  }),
  object({
    type: literal("tool_call"),
    id: string,
    title: string,
    kind: toolKind,
    status: toolStatus,
    content: array(toolContent),
    locations,
    input: optional(json),
    parentId: optional(string),
  }),
  object({
    type: literal("tool_call_update"),
    id: string,
    title: optional(string),
    kind: optional(toolKind),
    status: optional(toolStatus),
    content: optional(array(toolContent)),
    locations: optional(locations),
    input: optional(json),
  }),
  object({
    type: literal("plan"),
    entries: array(
      object({
        content: string,
        status: literal("pending", "in_progress", "completed"),
        priority: optional(literal("high", "medium", "low")),
      })
    ),
  }),
  object({
    type: literal("compaction"),
    id: string,
    status: literal("in_progress", "completed", "failed", "cancelled"),
    summary: optional(string),
    error: optional(string),
  }),
  object({
    type: literal("compaction_summary_chunk"),
    id: string,
    text: string,
  }),
  object({
    type: literal("notice"),
    severity: literal("info", "warning", "error"),
    title: string,
    description: optional(string),
  }),
  object({
    type: literal("context_usage"),
    used: integer,
    size: integer,
    cost: optional(object({ amount: number, currency: string })),
    /** Resolved id of the model that produced this usage, when the engine reports one. */
    model: optional(string),
  }),
  object({
    type: literal("settings"),
    settings: array(sessionSetting),
    source: literal("engine", "override"),
  }),
  object({ type: literal("commands"), commands: array(sessionCommand) }),
  object({
    type: literal("session_info"),
    title: optional(string),
    updatedAt: optional(string),
    /** Account updates can arrive after a short turn has settled. */
    quota: optional(sessionQuota),
  }),
  object({
    type: literal("exit"),
    code: nullable(integer),
    signal: nullable(string),
    stderrTail: string,
    expected: boolean,
  })
);
export type SessionEvent = Infer<typeof sessionEvent>;
export type ContentPart = Infer<typeof contentPart>;
export type ToolContent = Infer<typeof toolContent>;
export type SessionSetting = Infer<typeof sessionSetting>;
export type SessionCommand = Infer<typeof sessionCommand>;
export type TokenUsage = Infer<typeof tokenUsage>;
export type TurnErrorKind = Infer<typeof turnErrorKind>;
