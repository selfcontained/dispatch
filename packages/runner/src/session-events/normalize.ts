/** The ACP boundary. No raw update escapes this module. */
import type * as acp from "@agentclientprotocol/sdk";
import {
  sessionEvent,
  contentPart,
  tokenUsage,
  turnErrorKind,
  type SessionEvent,
  type ContentPart,
  type SessionSetting,
  type SessionCommand,
  type TokenUsage,
  type TurnErrorKind,
} from "@dispatch/runner-protocol/contract";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const clean = (v: Obj): Obj =>
  Object.fromEntries(Object.entries(v).filter(([, v]) => v != null));
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/+ \[\]-]{0,127}$/;
/** The resolved model id an adapter reported, or undefined when it is not a usable id. */
const modelId = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "<synthetic>" && MODEL_ID.test(v)
    ? v
    : undefined;
export function normalizeContent(value: unknown): ContentPart | null {
  const v = obj(value);
  let part: unknown;
  switch (v.type) {
    case "text":
      part = { type: "text", text: v.text };
      break;
    case "image":
      part = clean({
        type: "image",
        mimeType: v.mimeType,
        data: v.data,
        uri: v.uri,
      });
      break;
    case "resource_link":
      part = clean({
        type: "file",
        uri: v.uri,
        name: v.name,
        mimeType: v.mimeType,
      });
      break;
    case "resource": {
      const r = obj(v.resource);
      part = clean({
        type: "file",
        uri: r.uri,
        mimeType: r.mimeType,
        text: r.text,
      });
      break;
    }
    default:
      return null;
  }
  return contentPart.check(part) ? part : null;
}
export function inferToolKind(kind: unknown, title: string): string {
  if (typeof kind === "string" && kind !== "other") return kind;
  const name = title.toLowerCase();
  if (/^mcp__/.test(name)) return "other";
  if (/bash|shell|pwsh|exec|terminal|command/.test(name)) return "execute";
  if (/edit|write|str_replace|patch|create_file/.test(name)) return "edit";
  if (/^read|read_file|cat\b|view/.test(name)) return "read";
  if (/grep|glob|search|find|list|^ls\b/.test(name)) return "search";
  if (/fetch|web|http|browse/.test(name)) return "fetch";
  if (/think|plan|todo/.test(name)) return "think";
  return "other";
}
function airMetadata(option: Obj): Obj {
  return obj(obj(obj(option._meta).jetbrains).air);
}

/** Missing or malformed metadata means we still need a selected-model probe. */
function modelEfforts(choice: Obj) {
  const { values, recommended } = obj(airMetadata(choice).reasoningEfforts);
  if (
    !Array.isArray(values) ||
    !values.length ||
    !values.every(
      (v): v is string => typeof v === "string" && !!v.trim() && v.length <= 128
    )
  )
    return undefined;
  const levels = [...new Set(values.filter((v) => v !== "default"))];
  if (!levels.length) return undefined;
  return {
    values: levels,
    ...(typeof recommended === "string" &&
      levels.includes(recommended) && { recommended }),
  };
}

export function normalizeSettings(options: unknown): SessionSetting[] {
  const settings: SessionSetting[] = [];
  for (const value of list(options)) {
    const v = obj(value);
    const id = str(v.id);
    const name = str(v.name);
    if (!id || !name) continue;
    const role =
      id === "model" || v.category === "model"
        ? "model"
        : v.category === "thought_level" ||
            /effort|reasoning|thinking/i.test(id)
          ? "effort"
          : id === "mode" || v.category === "mode"
            ? "mode"
            : "other";
    const base = {
      id,
      name,
      ...(str(v.description) !== undefined && {
        description: str(v.description),
      }),
      role,
      ...(v.category === "speed" && { category: "speed" }),
    } as const;
    if (v.type === "boolean" && typeof v.currentValue === "boolean")
      settings.push({ ...base, kind: "boolean", current: v.currentValue });
    else if (v.type === "select" && typeof v.currentValue === "string") {
      const choices: Extract<SessionSetting, { kind: "select" }>["choices"] =
        [];
      const add = (value: unknown, group?: string) => {
        const c = obj(value);
        const efforts = role === "model" ? modelEfforts(c) : undefined;
        if (typeof c.value === "string" && typeof c.name === "string")
          choices.push({
            value: c.value,
            name: c.name,
            ...(str(c.description) !== undefined && {
              description: str(c.description),
            }),
            ...(group !== undefined && { group }),
            ...(efforts && { reasoningEfforts: efforts }),
            ...(role === "effort" &&
              airMetadata(v).recommendedValue === c.value && {
                recommended: true,
              }),
          });
      };
      for (const choice of list(v.options)) {
        const c = obj(choice);
        if (Array.isArray(c.options))
          for (const item of c.options) add(item, str(c.name));
        else add(c);
      }
      settings.push({
        ...base,
        kind: "select",
        current: v.currentValue,
        choices,
      });
    }
  }
  const model = settings.find((s) => s.role === "model");
  const effort = settings.find((s) => s.role === "effort");
  if (
    model?.kind === "select" &&
    effort?.kind === "select" &&
    !effort.choices.some((c) => c.recommended)
  ) {
    const recommended = model.choices.find((c) => c.value === model.current)
      ?.reasoningEfforts?.recommended;
    const choice = effort.choices.find((c) => c.value === recommended);
    if (choice) choice.recommended = true;
  }
  return settings;
}
export function normalizeCommands(commands: unknown): SessionCommand[] {
  return list(commands).flatMap((value) => {
    const v = obj(value);
    return typeof v.name === "string" && typeof v.description === "string"
      ? [
          {
            name: v.name,
            description: v.description,
            ...(str(obj(v.input).hint) !== undefined && {
              inputHint: str(obj(v.input).hint),
            }),
          },
        ]
      : [];
  });
}
export function normalizeUsage(value: unknown): TokenUsage | undefined {
  const v = obj(value);
  const result = clean(
    Object.fromEntries(
      [
        "inputTokens",
        "outputTokens",
        "totalTokens",
        "thoughtTokens",
        "cachedReadTokens",
        "cachedWriteTokens",
      ].map((k) => [k, v[k]])
    )
  );
  return tokenUsage.check(result) ? result : undefined;
}
export function mapErrorKind(value: unknown): TurnErrorKind {
  const groups: Record<string, string[]> = {
    authentication_required: [
      "-32000",
      "authentication_failed",
      "oauth_org_not_allowed",
      "authentication_required",
    ],
    access_denied: ["verification_required", "cloud_credential_error"],
    quota_exhausted: [
      "-32003",
      "billing_error",
      "account_on_hold",
      "usage_limit",
    ],
    rate_limited: ["rate_limit"],
    transport_lost: ["transport_lost", "worker_shutdown"],
    bad_request: ["invalid_request", "model_not_found"],
    context_exhausted: ["max_output_tokens"],
  };
  const key = String(value);
  for (const [kind, values] of Object.entries(groups))
    if (values.includes(key) && turnErrorKind.check(kind)) return kind;
  return turnErrorKind.check(key) ? key : "unknown";
}
export interface NormalizerContext {
  adapter: { name: string; version: string } | null;
  /** One context per session: a dropped kind is reported only once. */
  droppedKinds: Set<string>;
  log: (details: {
    kind: string;
    adapter: NormalizerContext["adapter"];
  }) => void;
  source?: "engine" | "override";
}
export function normalizeUpdate(
  update: acp.SessionUpdate,
  ctx: NormalizerContext
): SessionEvent | null {
  const v = obj(update);
  const kind = String(v.sessionUpdate);
  let event: unknown;
  const text = (content: unknown) =>
    list(content)
      .map((c) => (obj(c).type === "text" ? (str(obj(c).text) ?? "") : ""))
      .join("");
  const validTextBlocks = (value: unknown): boolean =>
    Array.isArray(value) &&
    value.every((item) => {
      const block = obj(item);
      return (
        typeof block.type === "string" &&
        (block.type !== "text" || typeof block.text === "string")
      );
    });
  const locations = (value: unknown) =>
    list(value).map((l) => clean({ path: obj(l).path, line: obj(l).line }));
  const entries = (value: unknown) =>
    !Array.isArray(value)
      ? value
      : value.map((e) =>
          clean({
            content: obj(e).content,
            status: obj(e).status,
            priority: obj(e).priority,
          })
        );
  const contents = (content: unknown) =>
    list(content).flatMap<unknown>((c) => {
      const t = obj(c);
      if (t.type === "content") {
        const part = normalizeContent(t.content);
        return part
          ? [
              part.type === "file"
                ? clean({
                    type: "file",
                    uri: part.uri,
                    name: part.name,
                    mimeType: part.mimeType,
                  })
                : part,
            ]
          : [];
      }
      if (t.type === "diff")
        return [
          {
            type: "diff",
            path: t.path,
            oldText: t.oldText ?? null,
            newText: t.newText,
          },
        ];
      if (t.type === "terminal")
        return [{ type: "terminal", terminalId: t.terminalId }];
      return [];
    });
  switch (kind) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const part = normalizeContent(v.content);
      if (part)
        event = {
          type: "message_chunk",
          stream: kind === "agent_message_chunk" ? "assistant" : "thought",
          ...(str(v.messageId) ? { messageId: str(v.messageId) } : {}),
          part,
        };
      break;
    }
    case "tool_call":
      event = clean({
        type: "tool_call",
        id: v.toolCallId,
        title: v.title,
        kind: inferToolKind(v.kind, str(v.title) ?? ""),
        status: v.status ?? "pending",
        content: contents(v.content),
        locations: locations(v.locations),
        input: v.rawInput,
        parentId: obj(obj(v._meta).claudeCode).parentToolUseId,
      });
      break;
    case "tool_call_update":
      event = clean({
        type: "tool_call_update",
        id: v.toolCallId,
        title: v.title,
        kind:
          v.kind == null
            ? undefined
            : inferToolKind(v.kind, str(v.title) ?? ""),
        status: v.status,
        content: v.content == null ? undefined : contents(v.content),
        locations: v.locations == null ? undefined : locations(v.locations),
        input: v.rawInput,
      });
      break;
    case "plan":
      event = { type: "plan", entries: entries(v.entries) };
      break;
    case "plan_update":
      if (obj(v.plan).type === "items" && str(obj(v.plan).planId))
        event = { type: "plan", entries: entries(obj(v.plan).entries) };
      break;
    case "plan_removed":
      if (!str(v.planId)) break;
      event = { type: "plan", entries: [] };
      break;
    case "compaction_update":
      if (
        !str(v.compactionId) ||
        (v.summary != null && !validTextBlocks(v.summary))
      )
        break;
      event = clean({
        type: "compaction",
        id: v.compactionId,
        status: ["in_progress", "completed", "failed", "cancelled"].includes(
          String(v.status)
        )
          ? v.status
          : "in_progress",
        summary:
          v.summary === null
            ? ""
            : v.summary === undefined
              ? undefined
              : text(v.summary),
        error: v.error === null ? "" : v.error,
      });
      break;
    case "compaction_summary_chunk":
      if (
        !str(v.compactionId) ||
        !validTextBlocks(Array.isArray(v.content) ? v.content : [v.content]) ||
        !text(Array.isArray(v.content) ? v.content : [v.content])
      )
        break;
      event = {
        type: "compaction_summary_chunk",
        id: v.compactionId,
        text: text(Array.isArray(v.content) ? v.content : [v.content]),
      };
      break;
    case "notice":
      if (typeof v.title === "string" && v.title.trim())
        event = clean({
          type: "notice",
          title: v.title,
          severity: ["info", "warning", "error"].includes(String(v.severity))
            ? v.severity
            : "info",
          description: v.description,
        });
      break;
    case "usage_update":
      event = clean({
        type: "context_usage",
        used: v.used,
        size: v.size,
        cost:
          v.cost == null
            ? undefined
            : { amount: obj(v.cost).amount, currency: obj(v.cost).currency },
        model: modelId(obj(v._meta)["_claude/model"]),
      });
      break;
    case "config_option_update":
      event = {
        type: "settings",
        settings: normalizeSettings(v.configOptions),
        source: ctx.source ?? "engine",
      };
      break;
    case "available_commands_update":
      event = {
        type: "commands",
        commands: normalizeCommands(v.availableCommands),
      };
      break;
    case "session_info_update":
      // Private lifecycle markers are consumed by the driver.
      if (obj(v._meta)["dispatch/turn"] || obj(v._meta)["dispatch/steering"])
        return null;
      event = clean({
        type: "session_info",
        title: v.title,
        updatedAt: v.updatedAt,
      });
      break;
  }
  if (sessionEvent.check(event)) return event;
  if (!ctx.droppedKinds.has(kind)) {
    ctx.droppedKinds.add(kind);
    ctx.log({ kind, adapter: ctx.adapter });
  }
  return null;
}

/** Filter unknown notification tags before the SDK's closed union validator logs them repeatedly. */
export function sessionEventIngress(
  stream: acp.Stream,
  ctx: NormalizerContext,
  receiveUnstable: (
    notification: acp.SessionNotification
  ) => Promise<void> | void,
  receiveQuota: (snapshot: unknown) => void
): acp.Stream {
  const known = new Set([
    "agent_message_chunk",
    "agent_thought_chunk",
    "tool_call",
    "tool_call_update",
    "plan",
    "plan_update",
    "plan_removed",
    "compaction_update",
    "compaction_summary_chunk",
    "notice",
    "usage_update",
    "config_option_update",
    "available_commands_update",
    "session_info_update",
  ]);
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(
      new TransformStream<acp.AnyMessage, acp.AnyMessage>({
        async transform(message, controller) {
          // SDK extension handlers run asynchronously and can be overtaken by
          // the prompt response. Apply replacement snapshots in wire order.
          if (
            "method" in message &&
            message.method === "quota/status_update" &&
            !("id" in message)
          ) {
            receiveQuota(message.params);
            return;
          }
          if (
            "method" in message &&
            message.method === "session/update" &&
            !("id" in message)
          ) {
            const envelope = obj(message.params);
            const update = obj(envelope.update);
            if (
              [
                "notice",
                "compaction_update",
                "compaction_summary_chunk",
                "plan_update",
                "plan_removed",
              ].includes(String(update.sessionUpdate))
            ) {
              // These extensions are validated by our normalizer, independently of the SDK's unstable schema.
              if (typeof envelope.sessionId === "string")
                await receiveUnstable(
                  envelope as unknown as acp.SessionNotification
                );
              else if (!ctx.droppedKinds.has(String(update.sessionUpdate))) {
                ctx.droppedKinds.add(String(update.sessionUpdate));
                ctx.log({
                  kind: String(update.sessionUpdate),
                  adapter: ctx.adapter,
                });
              }
              return;
            }
            if (!known.has(String(update.sessionUpdate))) {
              normalizeUpdate(update as acp.SessionUpdate, ctx);
              return;
            }
          }
          controller.enqueue(message);
        },
      })
    ),
  };
}
