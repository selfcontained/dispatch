/*
 * The host's own names for what it reports, taken from the session
 * contract rather than from any one caller's model. A caller with its own
 * types (the controller's shared package) receives the same shapes.
 */
import type { PromptImage as WirePromptImage } from "./session.js";
import type {
  Infer,
  hostMessage,
  permissionRequest,
} from "./contract/index.js";

type ResultOf<T extends ContractHostMessage["type"]> = Extract<
  ContractHostMessage,
  { type: T; result: unknown }
>["result"];
type ContractHostMessage = Infer<typeof hostMessage>;

/** A live engine request for permission, held by the host until answered. */
export type PermissionRequest = Infer<typeof permissionRequest>;

/** A live snapshot of the engine's background work. */
export type BackgroundSnapshot = ResultOf<"background_work_result">;
export type BackgroundItem = BackgroundSnapshot["items"][number];

/** A v1 host names its agent in every inventory result. */
export type McpInventoryResult = ResultOf<"mcp_inventory_result"> & {
  agentId: string;
};
export type McpInventory = NonNullable<McpInventoryResult["inventory"]>;

/** An engine effort level, as the engine names it. */
export type Effort = string;

/** Launch speed tier; omitted or null means standard speed. */
export type Speed = "standard" | "fast" | "ultrafast";

/** The `errorKind` a turn carries when the engine's sign-in has lapsed. */
export const AUTHENTICATION_REQUIRED = "authentication_required";

/**
 * A caller's metadata for a prompt: the host keeps it with the turn and
 * hands it back on the turn's events, and never reads it. A caller that
 * wants it typed augments this interface with `{ source: T }`.
 */
export interface CallerSourceRegistry {}
export type CallerSource = CallerSourceRegistry extends { source: infer S }
  ? S
  : unknown;

/** A prompt attachment. A runner name marks an input to stage before ACP submission. */
export type PromptImage = WirePromptImage & { runnerName?: string };

import type {
  SessionEvent,
  SessionSetting,
  SessionCommand as EngineSessionCommand,
} from "./contract/session-events.js";
type WithCallerSource<E> = E extends unknown
  ? Omit<E, "source"> &
      (E extends { type: "settings" }
        ? { source: "engine" | "override" }
        : "source" extends keyof E
          ? { source?: CallerSource }
          : {}) & { agentId: string }
  : never;
export type DriverEvent = WithCallerSource<SessionEvent>;

/** The engines the ACP runtime can drive. `agents.type` names one of these. */
export const ACP_ENGINE_IDS = [
  "claude",
  "codex",
  "opencode",
  "antigravity",
] as const;
export type AcpEngineId = (typeof ACP_ENGINE_IDS)[number];

export function isAcpEngine(type: string): type is AcpEngineId {
  return (ACP_ENGINE_IDS as readonly string[]).includes(type);
}

export type EngineBins = {
  /** Absolute path to the host's `claude`, for `CLAUDE_CODE_EXECUTABLE`. */
  claudeBin: string;
  /** Absolute path to the host's `codex`, for `CODEX_PATH`. */
  codexBin: string | null;
  /** OpenCode provides its own native ACP command. */
  opencodeBin?: string | null;
  antigravityBin?: string | null;
  /**
   * Runs the adapter instead of this binary's own mode. Only the tests set
   * it, to stand a fake engine in place of a real one.
   */
  adapter?: { bin: string; args?: string[] };
};

import {
  parseSessionCommand,
  type HostWelcome,
  type JournalEntry as RunnerJournalEntry,
  type SessionCommand,
  type SessionReply,
} from "./session.js";
import type { RemoteLaunch } from "./execution.js";
/**
 * What the server writes into an agent's state directory before spawning
 * its host. Everything the host needs to run the engine is here, so the
 * host takes no arguments beyond the directory. Mode 0600: it carries the
 * MCP token and the system prompt.
 */
/** Versioned requirements of a host's session protocol, independent of its address. */
export type HostSessionPolicy = {
  version: 1 | 2;
  durableProjectionRequired: boolean;
  journalPrompts: boolean;
  contiguousJournal: boolean;
  replayBeforeInput: boolean;
  recoverAcknowledgements: boolean;
  validateFrames: boolean;
};

/** Hosts without a policy handshake retain main-release session semantics. */
export const LEGACY_HOST_SESSION_POLICY: Readonly<HostSessionPolicy> = {
  version: 1,
  durableProjectionRequired: false,
  journalPrompts: false,
  contiguousJournal: false,
  replayBeforeInput: false,
  recoverAcknowledgements: false,
  validateFrames: false,
};

/** Every current host implements protocol v2, independent of its transport. */
export const HOST_SESSION_PROTOCOL_VERSION = 2 as const;
export const STRICT_HOST_SESSION_POLICY: Readonly<HostSessionPolicy> = {
  version: 2,
  durableProjectionRequired: true,
  journalPrompts: true,
  contiguousJournal: true,
  replayBeforeInput: true,
  recoverAcknowledgements: true,
  validateFrames: true,
};

export type HostLaunch = Omit<RemoteLaunch, "overflowNotice"> & {
  cwd: string;
  hostInstanceId?: string;
  bins: EngineBins;
  /** Environment the engine child gets on top of the host's own. */
  env: Record<string, string>;
  /** Directories prepended to the engine child's PATH. */
  pathPrefix: string[];
};

/** One journal line: an event with its position in the host's stream. */
export type JournalEntry = RunnerJournalEntry<DriverEvent>;

export type PromptReceiptState =
  | "accepted"
  | "claimed"
  | "unclaimed"
  | "rotated";

type PromptReceiptQuery = {
  type: "prompt_receipt";
  id: string;
  journalId: string;
};
export type ClientMessage =
  | SessionCommand<CallerSource>
  | PromptReceiptQuery
  | { type: "quiesce" | "release_quiesce"; id: string }
  | { type: "shutdown"; quiesceId: string };

function validRequestId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 128;
}

export function parseClientMessage(value: unknown): ClientMessage | null {
  if (
    value &&
    typeof value === "object" &&
    "type" in value &&
    value.type === "prompt_receipt"
  ) {
    if (
      !("id" in value) ||
      typeof value.id !== "string" ||
      !("journalId" in value) ||
      typeof value.journalId !== "string" ||
      value.id.length === 0 ||
      value.id.length > 128 ||
      value.journalId.length === 0 ||
      value.journalId.length > 128
    )
      return null;
    return { type: "prompt_receipt", id: value.id, journalId: value.journalId };
  }
  if (value && typeof value === "object" && "type" in value) {
    if (value.type === "quiesce" || value.type === "release_quiesce") {
      return "id" in value && validRequestId(value.id)
        ? { type: value.type, id: value.id }
        : null;
    }
    if (value.type === "shutdown" && "quiesceId" in value) {
      return validRequestId(value.quiesceId) && !("force" in value)
        ? { type: "shutdown", quiesceId: value.quiesceId }
        : null;
    }
  }
  // A prompt's `source` is the caller's metadata: carried, never read.
  // The caller validates what comes back on the turn's events.
  return parseSessionCommand(value) as ClientMessage | null;
}

/** The build a host was started from. */
type HostBuild = { version: string; revision: string | null };

type Welcome = HostWelcome & {
  hostBuild?: HostBuild;
  promptReceiptSupported?: true;
  quiesceSupported?: true;
  /** Answers `hello {replayComplete}` with `replay_complete`. Hosts from
   * origin/main and v1.7.28 lack it. */
  replayCompleteSupported?: true;
  hostInstanceId?: string;
  /** The open turn, if one is running. */
  turn: { seq: number; startedAt: string; source?: CallerSource } | null;
  /** Current ACP commands, including skills; refreshed on each reconnect. */
  commands: EngineSessionCommand[];
  /** The session's config options as they stand; absent from older hosts. */
  settings: SessionSetting[];
  permissions?: PermissionRequest[];
};

export type HostMessage =
  | SessionReply<DriverEvent, Welcome>
  | {
      type: "prompt_receipt_result";
      id: string;
      journalId: string;
      state: PromptReceiptState;
      /** A crashed host closed the turn; state stays claimed for older clients. */
      outcome?: "interrupted";
    }
  | { type: "quiesce_result"; id: string; state: "idle" | "busy" }
  | { type: "quiesce_shutdown_result"; id: string; accepted: boolean }
  /** A set_config took; the engine's options after it. */
  | { type: "config_set"; id: string; settings: SessionSetting[] }
  | { type: "permissions"; requests: PermissionRequest[] }
  | {
      type: "mcp_inventory_result";
      id: string;
      result: McpInventoryResult;
    }
  | { type: "background_work_result"; id: string; result: BackgroundSnapshot };

export type DriverLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
  debug: (obj: Record<string, unknown>, msg: string) => void;
};
