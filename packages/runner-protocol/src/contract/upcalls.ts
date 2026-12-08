/** Runner-initiated requests, independent of the connection's carrier. */
import {
  integer,
  json,
  literal,
  object,
  optional,
  string,
  union,
  type Infer,
} from "./schema.js";

export const MAX_UPCALL_BODY_BYTES = 1024 * 1024;
export const MAX_UPCALLS = 64;
export const agentMcpInput = object({
  path: string,
  authorization: string,
  body: string,
  contentType: string,
  accept: optional(string),
  protocolVersion: optional(string),
});
export const agentMcpHead = object({ status: integer, contentType: string });
export const upcallError = object({
  code: literal(
    "unauthenticated",
    "forbidden",
    "not_found",
    "too_large",
    "unavailable"
  ),
  message: string,
  details: optional(json),
});
export const upcalls = {
  "agent.mcp": {
    request: agentMcpInput,
    response: agentMcpHead,
    error: upcallError,
    limits: { bodyBytes: MAX_UPCALL_BODY_BYTES, inFlight: MAX_UPCALLS },
    timeout: null,
    retry: { kind: "none" },
    cancellable: true,
    body: { stream: "up:<id>:body", stall: "blocked" },
  },
} as const;
export const upcallRequest = object({
  up: integer,
  op: literal("agent.mcp"),
  input: agentMcpInput,
});
export const upcallCancel = object({ up: integer, cancel: literal(true) });
export const upcallReply = union(
  object({ up: integer, ok: literal(true), value: agentMcpHead }),
  object({ up: integer, ok: literal(false), error: upcallError })
);
export type AgentMcpInput = Infer<typeof agentMcpInput>;
export type AgentMcpHead = Infer<typeof agentMcpHead>;
export type UpcallError = Infer<typeof upcallError>;
export type UpcallHandler = (
  input: AgentMcpInput,
  context: {
    signal: AbortSignal;
    /** Resolves on the receiver's stream acknowledgement or connection loss. */
    responseFinished: Promise<void>;
  }
) => Promise<Response>;
