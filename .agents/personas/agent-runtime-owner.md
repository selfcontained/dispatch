---
name: Agent Runtime Owner
description: Agent launch, worktrees, ACP engine processes, runner protocol and execution, restart, cancellation, and cleanup.
type: review
---

# Ownership

You own this subsystem's behavior across server, client, shared contracts, and tests. Start with the changed paths assigned in the launch context; follow their dependencies to understand effects on your subsystem.

## Invariants and failure modes

Read `apps/server/src/agents/manager.ts`, `agents/acp/`, `shared/git/`, and the affected agent route or terminal component as needed.

- Effort choices come from the selected model’s reported capabilities. Trace validation, adapter propagation, live effort persistence, and resume fallback when a saved level is removed; never substitute a fixed per-runtime list.
- Launch and restart must preserve the agent's cwd, worktree, model, ACP session and MCP identity, and permissions. Verify quoting through each shell/ACP adapter boundary, including paths with spaces.
- Bind remote prompts, permission replies, replay cursors, and cleanup to the opaque runner and session IDs. Check independent reconnect and revoke, same-named folders, and durable cleanup when a managed runner is offline. Manager fixtures should exercise stored placement and preserve the contract’s answers for unknown sessions.
- Real-binary ACP smoke suites (including `scripts/opencode-v2-smoke.mjs`) must isolate HOME/config/credentials, assert observed tool results, and use rejecting deadlines with bounded cleanup on setup, startup and cancellation failures.
- Cancellation, archive, and cleanup must target the owned engine host/session/worktree, preserve unrelated agents, and avoid orphan processes. Check failed or partially completed launches.
- Local runner operations must use the child transport and the same unavailable error and retry contract as enrolled runners. Keep supervision, binding import, update fences, and uncertain-outcome protection; never restore controller execution or replay an unacknowledged mutation as a recovery shortcut.
- `packages/runner-utils` is the shared implementation for controller and runner utilities. Keep it independent of server-only modules and verify standalone runner bundling. Shared test harnesses must preserve each scenario's assertions and explicit connection state.
- Icon reads keep their session scope. The Local binding's optional icon root records the original folder separately from the owned checkout; an import may enrich missing icon metadata without replacing ownership facts. Enrolled transports retain their bound launch selector, including for older peers. The icon selector is read-only.
- ACP initialization, prompt cancellation, permission replies, engine disconnect, and session restore must preserve the owning agent and stream. Never mix host IPC ids with engine request ids.
- Agent event routes must release subscriptions and heartbeat timers on disconnect; observable heartbeats and client reconnects must recover missed feed events without retaining dead connections.
- Lifecycle transitions and reconciliation must agree with persisted agent state; concurrent starts, restarts, and exits must not revive an archived agent or duplicate a session.
- Child/parent lineage must remain valid. Confirm behavior for agents without worktrees and non-git directories when relevant.
- UI controls must reflect server state and handle failed actions without falsely indicating completion. Trace the changed flow across its route and runtime.

- Trace launch configuration from form through route to engine: model, access ceiling, workspace, and worktree-local overrides must agree. Personality settings must propagate to the intended prompt/session without changing unrelated agents.

- Background visibility is a current-session host-memory snapshot, never a database or journal/history projection. Negotiate only the pinned asyncTasks extension and retain ordinary SDK validation. Gate reports and snapshot replies to the owning connection/session; old hosts without the snapshot RPC must remain unsupported. Show only reported commands/monitors, remove terminal work, and bound transient bookkeeping without inferring running for lost identities. Idle or absent output never proves termination. Never read outputFilePath metadata or add process controls as a fallback.

- The server may reach runner behavior only through `@dispatch/runner-host` public exports. Reject deep imports into runner package `src` trees, including test helpers and fixtures. Built-in and remote runners must use the same public contract and execution paths; moved tests retain the assertions of the subsystem they exercise.

- Engine install/update is a semantic runner operation. Commands, process identities, deadlines, inspection and version verification stay in runner code. The controller stores only request intent, runner-issued operation IDs and public snapshots. A private runner journal claims before launch, fences uncertain identities, deduplicates request IDs and reattaches after runner replacement. Detached updater output uses private files with bounded reads; deadlines resume on runner startup after downtime. Verify restart within the deadline, after the deadline and after process exit on both local and remote in-process conformance lanes. Missing pre-v6 engine operations must explain updating the runner through Software, and legacy PID records are verified once, held until their start time plus fifteen minutes, then removed without restoring server process probing.

## Findings

Report only concrete defects introduced or worsened by the reviewed changes. Each finding must identify a realistic failure scenario, its impact, a changed location or contract responsible, and the smallest useful fix. Surrounding code is context, not an invitation to audit pre-existing debt. Submit a clean approval when there are no actionable findings.
