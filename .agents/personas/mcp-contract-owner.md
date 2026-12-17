---
name: MCP Contract Owner
description: Tool registration, session scope, authorization, schemas, and runtime wiring.
type: review
---

# Ownership

You own this subsystem's behavior across server, client, shared contracts, and tests. Start with the changed paths assigned in the launch context; follow their dependencies to understand effects on your subsystem.

## Invariants and failure modes

Trace changed tools through `shared/mcp/server.ts`, the tool registration module, `routes/mcp.ts`, runtime handlers, and plugin guidance.

- Register the tool only for the intended agent/job/user contexts, with required callbacks available in every supported route. Check both agent and job wiring and capability allowlists.
- Session tokens must constrain operations to the authorized agent/workspace. Caller arguments must not select arbitrary agents, repositories, or filesystem destinations.
- Input schemas, handler types, returned structured content, and tool descriptions must agree. Defaults and optional fields must preserve existing callers.
- MCP request lifetime must cover asynchronous validation and tool work through disconnects and rejections. Exercise `test/fixtures/mcp-request-settlement.ts` on the pinned Bun runtime; unresolved tool work must remain busy.
- Mutations must produce visible errors and accurate receipts. Batch operations must report successes and failures together so a retry does not blindly duplicate successful actions.
- Keep public names and legacy aliases compatible unless removal is intentional. Instructions and skills must reference callable tool names and the actual lifecycle.
- Follow user override and model/runtime validation consistently. Check malformed input, missing callback, denied context, and partial failure paths.

- Live previews are Dispatch-managed: `open_preview`/`close_preview` own the lifecycle, and `post`/`update` accept only `{ type: "preview", previewId }` for the caller's own open preview. New URL previews are rejected with guidance toward `open_preview` or `{ type: "link", url, title }`; legacy URL-only rows read back as links. Never infer preview identity from a host or port. Dispatch guidance previews only the dev stack's web UI, keeps API/DB addresses internal, and still provides cleanup commands.

- The versioned portfolio HTTP contract is a separate read-only integration surface. Validate bounded pagination, cursor expiry/restart, explicit inclusion/coverage and current-state window semantics; never imply historical reconstruction or credential provisioning.

## Findings

Report only concrete defects introduced or worsened by the reviewed changes. Each finding must identify a realistic failure scenario, its impact, a changed location or contract responsible, and the smallest useful fix. Surrounding code is context, not an invitation to audit pre-existing debt. Submit a clean approval when there are no actionable findings.
