# API Specification

## Conventions

- Operator API base path: `/api/v1`
- Auth: cookie-based session after password login
- Response format: JSON unless noted otherwise
- Real-time: Server-Sent Events (SSE) for live updates

## Agent Model

```json
{
  "id": "agt_01abc2def345",
  "name": "fix-auth-bug",
  "status": "running",
  "type": "claude",
  "role": "standard",
  "cwd": "/home/user/projects/myproject",
  "effectiveCwd": "/home/user/projects/myproject/.dispatch/worktrees/fix-auth-bug",
  "fullAccess": true,
  "setupPhase": null,
  "parentAgentId": null,
  "persona": null,
  "worktreePath": "/home/user/projects/myproject/.dispatch/worktrees/fix-auth-bug",
  "worktreeBranch": "fix-auth-bug",
  "createdAt": "2026-03-07T19:20:00Z",
  "updatedAt": "2026-03-07T19:22:00Z"
}
```

## Authentication

| Method | Path                    | Description                                         |
| ------ | ----------------------- | --------------------------------------------------- |
| GET    | `/auth/status`          | Check auth state and whether password is configured |
| POST   | `/auth/setup`           | Set initial password (first-run only)               |
| POST   | `/auth/login`           | Authenticate and create session cookie              |
| POST   | `/auth/logout`          | Invalidate session                                  |
| POST   | `/auth/change-password` | Change password (requires valid session)            |

## Agent Lifecycle

| Method | Path                            | Description                                  |
| ------ | ------------------------------- | -------------------------------------------- |
| GET    | `/agents`                       | List all active agents                       |
| GET    | `/agents/:id`                   | Get agent details                            |
| POST   | `/agents`                       | Create new agent                             |
| POST   | `/agents/:id/start`             | Start a stopped agent                        |
| POST   | `/agents/:id/stop`              | Stop a running agent                         |
| PATCH  | `/agents/:id/review-agent-type` | Set preferred agent type for persona reviews |
| GET    | `/agents/:id/diff-stats`        | Get worktree diff stats for an agent         |
| POST   | `/agents/:id/prompt-rename`     | Prompt a running agent to rename its session |
| DELETE | `/agents/:id`                   | Delete agent (soft delete)                   |

### `POST /agents` — Create Agent

```json
{
  "cwd": "/path/to/repo",
  "name": "fix-auth-bug",
  "type": "claude",
  "model": "opus",
  "fullAccess": true,
  "useWorktree": true,
  "createNewBranch": true,
  "worktreeBranch": "fix-auth-bug",
  "baseBranch": "main",
  "autoReview": false,
  "initialPrompt": "Start by reading CONTRIBUTING.md..."
}
```

`type` is the engine, `claude` or `codex`, and defaults to `codex` if omitted. The type must be enabled in app settings.

`model` optionally pins the agent to an id from the curated per-type catalog (`GET /agent-models`); ids outside the catalog, or turned off in Settings → Agents, are rejected with 400, and omitting the field uses the CLI default. When `model` is set, any explicit `--model`/`-m` flags in `agentArgs` are stripped in its favor. The model persists with the agent and is reused on resume.

`useWorktree` requests a managed git worktree; `createNewBranch` (default: true when worktree is created) controls whether a fresh branch named `worktreeBranch` forks from `baseBranch`, or `baseBranch` itself is checked out in the worktree — in which case `worktreeBranch` is ignored. Placement (sibling vs. `.dispatch/worktrees/`) comes from the instance-wide setting at `/agents/settings`, not from this payload. `autoReview` adds the Autonomous Review rule to the agent's launch guidance: before finishing it opens a draft PR, launches reviewer personas with `launch_agent`, and works the `review` blocks they post back. `initialPrompt` is piped into the agent CLI as its first user turn.

This endpoint also accepts `multipart/form-data` to attach up to 10 startup files (20 MB each); array/boolean fields like `agentArgs` and `fullAccess` are accepted as JSON-encoded strings in that form.

Persona agents are not created through this endpoint. An agent launches one with the `launch_agent` MCP tool and `persona: <slug>` (or the UI does through `POST /agents/:id/launch-persona`); the record carries `persona`, `parentAgentId`, and the briefing as `personaContext`.

### `POST /agents/:id/stop`

```json
{ "force": false }
```

### `DELETE /agents/:id`

Query params: `cleanupWorktree=auto|keep|force` (default: `auto` — cleans up worktree if no unmerged/uncommitted changes; `keep` preserves worktree; `force` always removes)

## Agent Setup

Used during agent initialization to track setup progress.

| Method | Path                         | Description                                                  |
| ------ | ---------------------------- | ------------------------------------------------------------ |
| POST   | `/agents/:id/setup/phase`    | Report setup phase (`worktree` → `env` → `deps` → `session`) |
| POST   | `/agents/:id/setup/complete` | Mark setup complete with resolved paths                      |
| POST   | `/agents/:id/setup/error`    | Report setup failure (worktree create, env copy, deps, etc.) |

### `POST /agents/:id/setup/complete`

```json
{
  "effectiveCwd": "/resolved/working/directory",
  "worktreePath": "/path/to/worktree",
  "worktreeBranch": "branch-name"
}
```

### `POST /agents/:id/setup/error`

```json
{ "message": "Could not create worktree: branch is checked out elsewhere." }
```

Marks the agent as `stopped` with `last_error` set to `message` (defaults to `"Setup failed."` if omitted) and records the setup failure.

## Agent Events & State

| Method | Path                          | Description                                                 |
| ------ | ----------------------------- | ----------------------------------------------------------- |
| POST   | `/focus`                      | Track which agent the user is viewing                       |
| GET    | `/events`                     | SSE stream of real-time UI events                           |
| GET    | `/agents/git-context`         | Get git context for agents (filtered by `ids` query param)  |
| GET    | `/agents/:id/worktree-status` | Check worktree for unmerged commits and uncommitted changes |

The sidebar's current step comes from the live ACP turn stream. Open questions and failed turns trigger attention notifications directly from those actions.

### `GET /events` (SSE)

Server-Sent Events stream. Used by the frontend for real-time UI updates. Event types:

| Event type                    | Payload                                                           |
| ----------------------------- | ----------------------------------------------------------------- |
| `snapshot`                    | Full agent list (sent on initial connection)                      |
| `agent.upsert`                | Single agent record (created or updated)                          |
| `agent.checkout_changed`      | Reread open Files and Changes views for this agent ID             |
| `agent.diff_state_changed`    | Diff stats for an agent (or `null` when cleared)                  |
| `agent.deleted`               | Agent ID that was deleted                                         |
| `files.changed`               | Agent ID whose file list changed                                  |
| `files.seen`                  | Agent ID + array of file keys marked seen                         |
| `stream.entry`                | Agent ID + one feed entry to upsert (a block, with its reactions) |
| `stream.changed`              | Agent ID whose stream changed; refetch the feed                   |
| `stream.read`                 | Agent ID + the read boundary after `POST /streams/:rootId/read`   |
| `agent.tool_invoked`          | `{ agentId, tool, at }` — an agent called an MCP tool (ephemeral) |
| `job.changed`                 | (no payload) — job config or run state changed                    |
| `template.changed`            | (no payload) — template created, updated, or deleted              |
| `notification`                | Web notification payload (id, agent, event, message)              |
| `release.cached_info_changed` | Latest release-info snapshot (or `null`)                          |
| `preview.updated`             | `{ preview }`: a live preview's current `PreviewMetadata`         |
| `preview.closed`              | `{ previewId, agentId }`: a live preview closed                   |

## Quick Phrases

Reusable text snippets that can be sent to an agent as a prompt.

| Method | Path                         | Description                                                 |
| ------ | ---------------------------- | ----------------------------------------------------------- |
| GET    | `/quick-phrases`             | List all phrases (with parsed template args)                |
| POST   | `/quick-phrases`             | Create a phrase (`text` required, `label` optional)         |
| PATCH  | `/quick-phrases/:id`         | Update phrase `text` and/or `label`                         |
| DELETE | `/quick-phrases/:id`         | Delete a phrase                                             |
| POST   | `/agents/:id/prompts/phrase` | Render a phrase with its args and queue it as the next turn |

The phrase endpoint accepts `phraseId`, optional `args` (key-value map for template variables), and optional `submit` (default `true`; `false` only renders the text and returns it). Text is capped at 1000 chars per phrase, 2000 chars per arg value, and 10000 chars after variable substitution.

## Files

| Method | Path                      | Description                                                 |
| ------ | ------------------------- | ----------------------------------------------------------- |
| GET    | `/agents/:id/files`       | List files with seen/unseen status                          |
| GET    | `/agents/:id/files/:file` | Download a file                                             |
| POST   | `/agents/:id/files`       | Upload a file (multipart form: file + source + description) |
| POST   | `/agents/:id/files/seen`  | Mark files as seen                                          |

## Streams

Every agent's product is a stream of blocks (`docs/design/blocks.md`). Wire types live in `packages/shared/src/block-types.ts`. `:rootId` is the stream's root agent; a child's posts land in its parent's stream.

| Method | Path                                                | Description                                                                                           |
| ------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| GET    | `/chat/unread`                                      | Per-agent `{ unread, pendingQuestions }` for every live agent with a non-zero count                   |
| GET    | `/streams/:rootId/blocks?cursor=<c>&limit=<n>`      | Feed: blocks (with reactions and thread reply counts), turns, and system status marks, time ascending |
| GET    | `/streams/:rootId/blocks/:blockId/thread`           | A top-level block and the replies under it                                                            |
| POST   | `/streams/:rootId/blocks`                           | A user post (`{ id?, to?, text, replyTo?, attachments? }`), delivered to the agent as a prompt        |
| POST   | `/streams/:rootId/blocks/:blockId/answer`           | Answer a `question` block (`{ value, label?, attachments? }`); creates the reply and sets `state`     |
| POST   | `/streams/:rootId/blocks/:blockId/submit`           | Submit a `form` block (`{ values }`); creates the reply and sets `state`                              |
| PATCH  | `/streams/:rootId/blocks/:blockId/state`            | Merge into a block's `state` (`{ state }`): resolve, reopen, tick                                     |
| POST   | `/streams/:rootId/blocks/:blockId/reactions`        | React to a block (`{ emoji }`); a user reaction is injected into the agent as a reaction envelope     |
| DELETE | `/streams/:rootId/blocks/:blockId/reactions/:emoji` | Take the user's reaction back off (chip only; nothing is injected)                                    |
| POST   | `/streams/:rootId/read`                             | Mark agent blocks read (`{ upTo? }` block id); returns `{ unreadCount }`                              |

The feed is composed at read time from `blocks` and the agent's turns. The response carries `hasMore`, `unreadCount`, and an opaque `nextCursor` — pass it back as `cursor` to page backwards. A block with `to_agent_id` is a prompt for that agent: the write routes respond as soon as it is queued, with `delivered: null` until delivery settles, at which point the row flips to `true`/`false`. `answer` resolves the chosen option from the stored question (unknown values are `400` unless `allowFreeform`) and returns `409` once a question has been answered; `submit` does the same for a form. Every write publishes a `stream.entry` (one entry upserted) or `stream.changed` (refetch) SSE event; `read` publishes `stream.read`.

Agents write to the stream with the `post` / `update` / `react` MCP tools. `post` without `to` goes to the agent's own stream; `to: <agentId>` addresses another agent, and the separate `notify` tool requests an immediate Slack alert. `kind` defaults from the data given (`question`, `form`, `link`, `review`, `tasks`) and otherwise to `text`; a file is an attachment (`{ type: "file", path }`, uploaded on post). `update` on the author's own block may change `text`, `data`, `attachments` and `state`; on a block addressed to the agent, `state` only. `react` takes a block id and an emoji.

Reactions go both ways: the user reacts to agent blocks through the routes above, and the agent reacts to user blocks with `react`. Each shows on its block as `reactions: [{ id, authorKind, emoji, delivered, createdAt }]`, one per author and emoji; every change republishes the block as a `stream.entry`. A user reaction is delivered like a user post — `delivered: null` while pending — in a `--- DISPATCH REACTION ---` envelope naming the block. Agent reactions are display-only. Adding an emoji already there is a no-op; removing a reaction never notifies the other side.

Launching an agent with context records one launch post in its stream: a user block with `origin: "launch"`, the initial prompt as `text`, and attachments for each startup file (`file`) and startup link (`link`). When another agent created the agent (`launch_agent`), the post is attributed to that agent. The agent's first user turn is that post wrapped in the same `--- DISPATCH POST (id: …) ---` envelope any user post is delivered with, so an agent replies where it was launched. A launch with no prompt, files, or links records nothing.

User posts take up to `BLOCK_ATTACHMENTS_MAX` attachments: `{ type: "file", fileId }` for a file uploaded first via `POST /agents/:id/files`, or `{ type: "link", url, title? }`. The body is zod-validated (`400` on shape errors, unknown file ids); `text` may be blank when at least one attachment is present. The injected envelope lists each attachment after the text.

Agent-to-agent traffic is the same table: a block with `to_agent_id` set. There is no separate messages API.

Agent `post`/`update` attachments include `{ type: "pr", url, title? }` and
`{ type: "preview", previewId }`. A preview attachment names one of the
caller's own open previews from `open_preview` (see [Live previews](#live-previews));
the server stores a display snapshot (`title`, `port`, `path`, `runnerLabel`,
`openUrl`, and `url` as a deprecated alias of `openUrl`). A URL-only
`{ type: "preview", url, title }` is rejected with guidance to call
`open_preview` for a dev server or to send `{ type: "link", url, title }` for an
external URL. Historical URL-only preview rows read back as `link` attachments.
Generic `link` cards stay in the stream; only typed PR/preview resources and
legacy PR-shaped links enter the Inbox, and closed previews drop out of it.
Updates replace the whole attachment list. The first-page `threadLinks` wire
field now supplements direct and thread resource posts (newest 20, filtered
before limit); the Inbox deduplicates by `previewId` or exact URL and shows 8.
See [Inbox resources](design/blocks.md#inbox-resources) for scope and cache
semantics.

## Live Previews

A live preview is a Dispatch-managed record (`prv_…`) of a dev server an
agent's runner can reach, proxied to the browser through the runner tunnel. Scope,
non-goals and the security model are in [Live previews](live-previews.md).
Types live in `packages/shared/src/preview-types.ts`.

| Method | Path                      | Wakes | Auth                   | Description                                                               |
| ------ | ------------------------- | ----- | ---------------------- | ------------------------------------------------------------------------- |
| GET    | `/previews?ids=<id>,<id>` | no    | API                    | Authoritative metadata: `{ previews: { [id]: PreviewMetadata } }`         |
| POST   | `/previews/:id/session`   | yes   | browser session only   | Start a framed session: `PreviewSessionResponse`                          |
| GET    | `/previews/:id/open`      | yes   | browser session only   | Shareable navigation: `302` to the proxy, or a sign-in/bootstrap redirect |
| POST   | `/previews/dev-session`   | no    | dev stack, same origin | Mint the passwordless dev stack's signed preview cookie: `{ ok: true }`   |
| GET    | `/agents/:id/preview`     | no    | API                    | The agent's latest posted, still-open preview: `AgentPreviewResponse`     |

```ts
type PreviewMetadata = {
  id: string; // prv_…
  agentId: string;
  runnerId: string;
  runnerLabel: string | null;
  title: string;
  port: number; // target port on the runner
  path: string; // starts with "/"
  status: "open" | "closed";
  openUrl: string; // /api/v1/previews/<id>/open
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
};
```

**`GET /previews`** never binds a port or contacts a runner. It takes at most
50 comma-separated ids (`400` above that); malformed and unknown ids are omitted
from the result. Responses are `Cache-Control: no-store`.

**`POST /previews/:id/session`** checks the runner can reach the target, binds
the preview's proxy listener if needed, and answers `200` for every status:

```ts
type PreviewSessionResponse =
  | {
      status: "ready";
      frameUrl: string;
      frameOrigin: string;
      preview: PreviewMetadata;
    }
  | {
      status:
        | "closed"
        | "runner_offline"
        | "runner_upgrade_required"
        | "proxy_unavailable"
        | "unreachable"
        | "blocked";
      preview: PreviewMetadata;
      reason?: string; // e.g. password_required, proxy_disabled, agent_moved, external_tls
    };
```

`frameOrigin` is `<scheme>://<the Host Dispatch was reached by>:<proxy port>`;
`frameUrl` is that origin plus the preview's path. On a passwordless LAN install
it returns `{ status: "proxy_unavailable", reason: "password_required" }`. On a
passwordless dev stack, an origin-checked call also mints the dev preview cookie.

**`GET /previews/:id/open`** is what `openUrl` points at. A ready preview
redirects (`302`) to `frameUrl`. A signed-out HTML navigation redirects to
`/login?next=/api/v1/previews/<id>/open`; on a dev stack without the preview
cookie it redirects to `/preview-open/<id>`, which calls
`POST /previews/dev-session` and returns. A closed preview answers `410`, any
other unavailable status `503` with `{ error, status, reason? }`. `HEAD` answers
`405` and prefetches `403`, so neither wakes anything. Responses carry
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

**Browser-only routes.** `/session`, `/open` and `/dev-session` authenticate with
the browser's session cookie (or the dev cookie) and refuse any `Authorization`
header. Errors are `401`/`403` with
`{ error, code: "bearer_refused" | "session_required" | "dev_session_required" | "password_required" }`.
`/dev-session` is `404` outside a dev stack and `403` for a foreign `Origin` or a
bearer.

**`GET /agents/:id/preview`** returns
`{ preview: { id, url, title, port, path, runnerLabel, status } | null }`, where
`url` is the preview's `openUrl`. It picks the agent's most recent posted preview
that is still open, so previews opened with `postToStream: false` and never
posted are not returned.

**SSE.** `preview.updated` carries the full `PreviewMetadata` after an open,
rename or path change; `preview.closed` carries `{ previewId, agentId }`. Runner
availability changes arrive as the existing `runners.changed`. Clients refetch
`GET /previews` after an SSE reconnect.

### MCP tools

| Tool            | Input                                                      | Result                                                       |
| --------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| `open_preview`  | `{ port, title, path?, host?, postToStream?, requestId? }` | `{ previewId, title, port, path, openUrl, postId?, posted }` |
| `close_preview` | `{ previewId }`                                            | `{ previewId, status: "closed" }`                            |

- `port` is `1..65535` on the agent's runner; `title` is `1..200` characters;
  `path` is relative and starts with `/` (default `/`; `//`, `/\`, control
  characters and authority changes are rejected). `host` is the IP address or
  host name the runner dials: `127.0.0.1` by default, and `localhost` is
  stored as `127.0.0.1`.
- Opening the same open target again (agent, runner, host, port) reuses its
  record and `previewId` and updates its title and path. Closing and reopening
  gives a new id.
- `postToStream` (default `true`) posts the preview card with normal post
  routing. A call with the preview's latest `requestId` (default `"default"`)
  reuses that card instead of posting again; a new `requestId` posts a fresh
  card. `postToStream: false` never posts. `posted` says whether this call
  posted a new card; `postId` is that card, or the reused one, and is absent
  with `postToStream: false` or while a concurrent call with the same
  `requestId` is still posting.
- `close_preview` is owner-only. It closes the record, tears down the proxy
  listener and sockets, and keeps the port answering `410 Gone` with
  `Clear-Site-Data: "cache", "storage"` for about 60 seconds.
- A recipient's prompt lists a preview attachment as `- preview: <title> (<openUrl>)`.

## Personas

| Method | Path                         | Description                                                                            |
| ------ | ---------------------------- | -------------------------------------------------------------------------------------- |
| GET    | `/personas`                  | List available personas (`.agents/personas/` in the repo at `cwd`, plus the built-ins) |
| POST   | `/agents/:id/launch-persona` | Launch one or more persona agents as children of agent `:id`                           |

### `GET /personas`

Query params: `cwd=/path/to/repo`. The server tries the worktree root first, then the repo root.

Dispatch's built-in personas are appended after the repo's own, so the list is never empty — currently just `code-review` ("General Code Review"). A repo persona with the same slug replaces the built-in rather than appearing alongside it.

The response also carries `codeowners: boolean` — whether the worktree root has a `.agents/owners.json`, so the UI can offer owner-routed reviews (see [Code owner reviews](code-owner-reviews.md)).

### `POST /agents/:id/launch-persona`

```json
{
  "personas": ["mcp-contract-owner", "review-lifecycle-owner"],
  "codeowners": true,
  "agentType": "claude",
  "model": "opus",
  "note": "focus on the auth changes"
}
```

Launches one child agent per slug with that persona's instructions, the same launch an agent makes with `launch_agent` and `persona`. `personas` is an array of up to 20 unique slugs, each matching `[a-zA-Z0-9_-]+` (max 100 chars); the legacy singular `persona` field is still accepted but deprecated. `codeowners` (optional, default `false`) additionally asks the agent to call `launch_owner_reviews`, which routes reviewers by `.agents/owners.json` and the files it changed; with it set, `personas` may be empty. One of the two is required. `agentType` must be `claude` or `codex`. `model` is optional and must come from the curated catalog for `agentType` (`GET /agent-models`); omit or pass `null` for the CLI default. Reviewers inspect the material described by the persona and briefing themselves; code owner reviews additionally receive their matched files and review base. `note` is optional free text (max 2,000 characters, `null` allowed) used as the briefing; without it the briefing is "Review the agent's current work in this worktree." Returns `{ ok: true, launched: [...] }`.

A reviewer persona finishes its pass by posting one `review` block (`{ summary, findings }`) to the parent; it lands on the reviewer's launch card, and each finding becomes a `finding` block whose thread is its discussion (a reply with `replyTo` = the finding). The reviewer (or a person, via `PATCH /streams/:rootId/blocks/:findingId/state` with `{ state: { status, note? } }`) resolves each finding as fixed or dismissed, or reopens it. There is no separate review API.

## Personalities

| Method | Path                    | Description                                             |
| ------ | ----------------------- | ------------------------------------------------------- |
| GET    | `/personalities`        | List all personalities and the active personality ID    |
| POST   | `/personalities`        | Create a personality (`{ name, prompt }`)               |
| PATCH  | `/personalities/:id`    | Update name and/or prompt (both optional)               |
| DELETE | `/personalities/:id`    | Delete a personality                                    |
| POST   | `/personalities/active` | Set the active personality (`{ id }` or `{ id: null }`) |

### `POST /personalities`

```json
{ "name": "Concise reviewer", "prompt": "Be brief and direct..." }
```

`name` is required (max 80 chars, unique — returns `409` on duplicate). `prompt` is required (max 1,000 chars). Returns `201` with the new personality.

### `POST /personalities/active`

```json
{ "id": "<personality-id>" }
```

Pass `{ "id": null }` to deactivate. Returns `404` if the ID doesn't match an existing personality.

## Token Usage

| Method | Path                         | Description                                                    |
| ------ | ---------------------------- | -------------------------------------------------------------- |
| GET    | `/activity/token-stats`      | Total token usage (input, output, cache creation, cache reads) |
| GET    | `/activity/token-daily`      | Daily token usage breakdown                                    |
| GET    | `/activity/token-by-project` | Token usage by project (top 20)                                |
| GET    | `/activity/token-by-model`   | Token usage by model                                           |
| POST   | `/agents/:id/harvest-tokens` | Harvest token usage from an agent's session                    |

All token endpoints accept `days` and `timezone` query params.

## History

| Method | Path                  | Description                                                 |
| ------ | --------------------- | ----------------------------------------------------------- |
| GET    | `/history/projects`   | List projects from archived agents (excludes active ones)   |
| GET    | `/history/agents`     | Paginated archived-agent history with filtering and sorting |
| GET    | `/history/agents/:id` | Detailed agent history including events, tokens, and files  |

### `GET /history/agents`

Query params: `search` (name substring), `project`, `type`, `sort` (`created_at` | `name` | `updated_at`), `order` (`asc` | `desc`, default `desc`), `limit` (max 100), `offset`. Only returns archived (finished) agents.

## Notifications

| Method | Path                      | Description                                |
| ------ | ------------------------- | ------------------------------------------ |
| GET    | `/notifications/settings` | Get the browser notification config        |
| POST   | `/notifications/settings` | Update the web-notify toggle or event list |
| POST   | `/notifications/ack`      | Acknowledge a web notification by ID       |

Slack goes through the Slack app (`/notifications/slack-app*`); there is no webhook setting.

### `POST /notifications/settings`

Both fields are optional — the request updates only the fields it contains.

```json
{
  "webNotifyEnabled": true,
  "webNotifyEvents": ["waiting_user", "blocked"]
}
```

`webNotifyEvents` is an array of event-type strings (`waiting_user`, `blocked`). When an agent asks a question or a turn fails, Dispatch sends an in-app notification via the SSE event stream if a browser client is connected.

### `POST /notifications/ack`

```json
{ "notificationId": "<id from the SSE event>" }
```

Returns `204` regardless of whether the notification was still pending.

## Settings

| Method | Path                         | Description                                                       |
| ------ | ---------------------------- | ----------------------------------------------------------------- |
| GET    | `/agents/settings`           | Get agent settings (worktree location, icon color, instance name) |
| POST   | `/agents/settings`           | Update agent settings (all fields optional)                       |
| GET    | `/app/settings/agent-types`  | Get enabled agent types                                           |
| POST   | `/app/settings/agent-types`  | Set enabled agent types (`claude`, `codex`)                       |
| GET    | `/app/settings/ides`         | Get enabled IDE integrations                                      |
| POST   | `/app/settings/ides`         | Set enabled IDE integrations                                      |
| GET    | `/agent-models`              | Per-type model catalog, defaults and filter                       |
| PATCH  | `/app/settings/agent-models` | Edit a type's filter                                              |

Avatar settings use authenticated GET/PUT `/app/settings/user-avatar`. Both return
`{ avatar }`; PUT accepts the same envelope. An avatar is
`{ kind: "builtin", id: "person" | "sun" | "cat" | "leaf" | "mountain" | "coffee" }`
or `{ kind: "image", dataUrl: "data:image/webp;base64,..." }`. Images must be
PNG/JPEG/WebP, square, at most 256 pixels per side and 100 KB decoded. Invalid
values return 400. Saving the `person` preset resets the avatar. The setting is
shared by all browsers connected to this instance.

## System

The `/health` field `runnerDownloads.verifiable` reports the controller's GitHub CLI capability. It does not report artifact verification results. `GET /api/v1/runners/installer` reports held bootstrap or architecture verification failures as `blocked.reason: "verification_failed"` and returns no command. This read uses stored state and never probes GitHub CLI or artifacts.

| Method | Path                         | Description                                                                     |
| ------ | ---------------------------- | ------------------------------------------------------------------------------- |
| GET    | `/health`                    | Database connectivity check                                                     |
| GET    | `/app/version`               | Current app version                                                             |
| GET    | `/app/branding`              | App branding info (icon color)                                                  |
| GET    | `/system/defaults`           | System defaults (home directory)                                                |
| GET    | `/system/path-info`          | Path validation (exists, isDirectory, isGitRepo)                                |
| GET    | `/system/path-completions`   | Directory path autocomplete                                                     |
| GET    | `/system/resources`          | Service resource metrics snapshot (`window` query: `15m` or `1h`, default `1h`) |
| POST   | `/system/resources/settings` | Enable or disable resource metrics collection (`{ "enabled": boolean }`)        |
| GET    | `/git/branches`              | List remote branches for a repo                                                 |
| POST   | `/clipboard/image`           | Write browser clipboard image to macOS pasteboard                               |
| POST   | `/energy-report`             | Report PWA energy metrics                                                       |

## Browser Extension

The Chrome extension (developer preview) pairs with Dispatch and submits page feedback to running agents. Pairing endpoints are unauthenticated but rate-limited; the extension data endpoints authenticate with the bearer token issued at pairing exchange rather than the browser session cookie.

| Method | Path                                            | Description                                                                                               |
| ------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| POST   | `/auth/browser-extension/pairings`              | Start a pairing — returns `pairingId`, a one-time `pairingSecret`, and a short verification `code`        |
| POST   | `/auth/browser-extension/pairings/:id/exchange` | Exchange an approved pairing for a bearer token                                                           |
| POST   | `/browser-extension/pairings/:id/approve`       | Approve a pending pairing by verification code (called from the Dispatch UI)                              |
| GET    | `/browser-extension/connections`                | List active extension connections (device name, created/expires/last-used)                                |
| DELETE | `/browser-extension/connections/:id`            | Revoke an extension connection                                                                            |
| GET    | `/browser-extension/agents`                     | List running agents eligible to receive feedback (bearer, scope `agents:read`; excludes reviewer agents)  |
| POST   | `/browser-extension/submissions`                | Submit page feedback to an agent (bearer, scope `submissions:write`; idempotent via `clientSubmissionId`) |
| DELETE | `/browser-extension/token`                      | Revoke the caller's own bearer token                                                                      |

## Release Management

| Method | Path                        | Description                                                               |
| ------ | --------------------------- | ------------------------------------------------------------------------- |
| GET    | `/release/status`           | Current deployed release tag and timestamp                                |
| GET    | `/release/info`             | Latest available version and unreleased commits                           |
| GET    | `/release/cached-info`      | Return the latest auto-check snapshot (or `null` if no check has run yet) |
| GET    | `/release/auto-update-mode` | Get automatic update-check mode (`off` or `check`)                        |
| POST   | `/release/auto-update-mode` | Set automatic update-check mode                                           |
| GET    | `/release/channel`          | Get current release channel (`stable` or `preview`)                       |
| POST   | `/release/channel`          | Set release channel                                                       |
| GET    | `/release/admin-check`      | Check if current instance is a release admin                              |
| POST   | `/release/promote`          | Promote a pre-release to stable (admin only)                              |
| GET    | `/releases`                 | List recent GitHub releases                                               |
| POST   | `/release`                  | Trigger new release (`versionType`: major/minor/patch)                    |
| POST   | `/release/update`           | One-click update to a specific tag                                        |
| GET    | `/release/create/stream`    | SSE stream for release-creation progress (backs the admin Releases page)  |
| GET    | `/release/update/stream`    | SSE stream for update-apply progress (backs the all-users Updates page)   |

### `POST /release/auto-update-mode`

```json
{ "mode": "check" }
```

`mode` must be `off` or `check`. When set to `check`, the server fires an immediate background check (in addition to the periodic 6-hour interval) and broadcasts a `release.cached_info_changed` SSE event when results arrive.

### `POST /release/update`

```json
{ "tag": "v1.0.1" }
```

Returns `202 Accepted` and runs the update asynchronously: download and verify the release artifact, atomically replace the fixed executable (keeping `.previous`), then restart the service. Returns `409` if an update is already in progress, and `409 MAC_APP_MANAGED` on a Mac app install, which updates through the app instead. On Linux the job fails before replacing anything unless `dispatch.service` has `KillMode=process` loaded, so running agents survive the restart.

### `POST /release/channel`

```json
{ "channel": "preview" }
```

`stable` follows promoted releases; `preview` follows every published release, prereleases included. When nothing has been saved, the installer's `DISPATCH_UPDATE_CHANNEL` decides, then `stable`. A saved pre-1.0 value of `latest` reads as `preview`.

## Jobs

| Method | Path            | Description                                          |
| ------ | --------------- | ---------------------------------------------------- |
| GET    | `/jobs`         | List all configured jobs                             |
| POST   | `/jobs`         | Create a job                                         |
| PATCH  | `/jobs`         | Update a job configuration                           |
| DELETE | `/jobs`         | Delete a job configuration                           |
| POST   | `/jobs/enable`  | Enable a job (registers cron schedule)               |
| POST   | `/jobs/disable` | Disable a job (removes cron schedule)                |
| POST   | `/jobs/run`     | Manually trigger a job run                           |
| GET    | `/jobs/stats`   | Get job run statistics                               |
| GET    | `/jobs/history` | Get job run history (filterable by `jobId`, `limit`) |

### `POST /jobs`

```json
{
  "name": "docs-audit",
  "directory": "~/dev/apps/dispatch",
  "displayName": "Documentation Audit",
  "prompt": "Audit the docs and fix drift.",
  "schedule": "0 3 * * *",
  "timeoutMs": 1800000,
  "needsInputTimeoutMs": 600000,
  "agentType": "claude",
  "useWorktree": true,
  "baseBranch": "main",
  "branchName": "job/docs-audit-{{run_id}}",
  "fullAccess": true,
  "autoArchive": true,
  "callable": false,
  "singleton": true,
  "defaultArgs": { "scope": "primary" },
  "enabled": true
}
```

`name` and `directory` are required on creation and must be unique together. The response contains the stable job `id`; pass it as `jobId` to subsequent operations. `~` in `directory` is expanded to the user's home directory. All other fields are optional:

- `displayName` — human-readable label shown in the UI.
- `prompt` — the job prompt (nullable; when null, falls back to a prompt file in `.dispatch/job-prompts/`).
- `schedule` — cron expression for automatic runs (nullable; null means manual-only).
- `timeoutMs` — maximum run duration in milliseconds.
- `needsInputTimeoutMs` — how long a run can stay in `needs_input` before timing out.
- `agentType` — `claude` or `codex`.
- `useWorktree` — run in a managed git worktree.
- `baseBranch` — branch to fork worktrees from (nullable).
- `branchName` — branch name for the worktree (nullable).
- `fullAccess` — grant full filesystem access to the agent.
- `autoArchive` — automatically archive the agent when the run completes.
- `callable` — expose in the command palette for on-demand runs.
- `singleton` — prevent concurrent runs of this job.
- `defaultArgs` — key-value pairs passed to the job prompt as default arguments.
- `enabled` — whether the cron schedule is active on creation.

### `PATCH /jobs`

`jobId` is required and identifies the saved job. All configuration fields are optional; `name` renames the job and `directory` changes its working directory without moving files. Blank names/directories and destination conflicts are rejected. The backing template is updated atomically; history, schedules and webhook identity stay attached to the same job ID.

### `DELETE /jobs`

```json
{ "jobId": "job_123" }
```

### `POST /jobs/enable` / `POST /jobs/disable`

```json
{ "jobId": "job_123" }
```

### `POST /jobs/run`

```json
{ "jobId": "job_123", "wait": false }
```

`jobId` identifies the job. `wait: true` blocks the response until the run reaches a terminal state; otherwise the response returns as soon as the run is queued. Manual runs are tagged with `triggerSource: "manual"` internally.

### `GET /jobs/history`

Query params: `jobId` (required), `limit` (1–100, optional).

## Templates

| Method | Path                    | Description                                               |
| ------ | ----------------------- | --------------------------------------------------------- |
| GET    | `/templates`            | List all templates (excludes job-backed templates)        |
| GET    | `/templates/:id`        | Get a template by ID (includes parsed `args` from prompt) |
| POST   | `/templates`            | Create a template                                         |
| PATCH  | `/templates/:id`        | Update a template                                         |
| DELETE | `/templates/:id`        | Delete a template                                         |
| POST   | `/templates/:id/launch` | Launch an agent from a template                           |

### `POST /templates`

```json
{
  "name": "Backend feature",
  "directory": "~/projects/myapp",
  "description": "Standard backend feature agent",
  "prompt": "You are working on {{feature_name}}. Focus on {{area}}.",
  "agentType": "claude",
  "useWorktree": true,
  "baseBranch": "main",
  "branchName": "feature/{{feature_name}}",
  "fullAccess": true,
  "callable": false,
  "allowFiles": true
}
```

`name` and `directory` are required. All other fields are optional. `agentType` must be `claude` or `codex`. `callable` controls whether the template appears in the command palette for on-demand use. `allowFiles` (defaults `true`) enables file attachments on launch. `~` in `directory` is expanded to the user's home directory.

Template prompts support `{{arg_name}}` placeholder syntax — arguments are parsed from the prompt and presented to the user in the launch dialog.

### `PATCH /templates/:id`

Same fields as `POST /templates` but all are optional. Only provided fields are updated.

### `POST /templates/:id/launch`

Launches an agent from a template. Accepts either JSON or `multipart/form-data` (for startup file uploads).

**JSON body:**

```json
{
  "args": { "feature_name": "auth-refactor", "area": "middleware" },
  "directory": "~/projects/myapp",
  "agentType": "codex",
  "model": "gpt-5.6-sol"
}
```

All fields are optional. `args` fills `{{placeholder}}` values in the template prompt. `directory` overrides the template's default directory. `agentType` overrides the template's configured agent type.

The template's prompt may be empty. A launch needs at least one of: the template's prompt, an appendix (a task launch appends the task briefing, which then becomes the whole prompt), or a persona (the agent starts with no initial prompt and the persona's instructions stand). With none of the three the launch returns `400`.

`model` overrides the template's saved model for this launch only, and is three-state: omit it to keep the template's saved model, send `null` to force the CLI default, or send a model id from the catalog for the launched agent type. An id the launched agent type cannot run returns `400`.

**Multipart body (for startup files):**

When `allowFiles` is enabled on the template, the launch endpoint accepts `multipart/form-data` with:

- `args` — JSON-encoded string of template arguments
- `directory` — override directory
- `agentType` — override agent type
- `model` — override model; an empty string means the CLI default, and omitting the field keeps the template's saved model
- `startupFiles` — up to 10 file uploads (images, video, documents, or text files)
- `startupLinks` — JSON array of URLs, attached to the agent's launch post as links

Returns `{ agent }` with the newly created agent record.

## Brain (Shared Memory)

Repo-scoped shared memory for agents. Writes go through the MCP tools (`brain_store_object`, `brain_list_push`, `brain_append_event`, …) — this HTTP API is what the **Brains** tab on the Automations page uses, so it covers reads and deletes only.

Every endpoint requires a `repoRoot` query param naming the project; omitting it returns `400`. Listing endpoints accept `limit` (default 50, max 200).

| Method | Path                               | Description                                                                            |
| ------ | ---------------------------------- | -------------------------------------------------------------------------------------- |
| GET    | `/brain/projects`                  | List projects with Brain data and their per-type entry counts                          |
| DELETE | `/brain/projects`                  | Delete every object, list, and event for `repoRoot`                                    |
| GET    | `/brain/collections`               | List collections with `objectCount` / `listCount` / `eventCount`                       |
| DELETE | `/brain/collections/:collection`   | Delete every entry in one collection                                                   |
| GET    | `/brain/objects`                   | List objects; optional `collection`, `prefix`                                          |
| GET    | `/brain/objects/:collection/:name` | Read one object (`404` when missing)                                                   |
| DELETE | `/brain/objects/:collection/:name` | Delete one object                                                                      |
| DELETE | `/brain/objects`                   | Bulk-delete objects in one scope                                                       |
| GET    | `/brain/lists`                     | List lists; optional `collection`                                                      |
| GET    | `/brain/lists/:collection/:name`   | Read list items; `limit`, `offset`, `order` (`asc` / `desc`, default `desc`)           |
| DELETE | `/brain/lists/:collection/:name`   | Delete one list and its items                                                          |
| DELETE | `/brain/lists`                     | Bulk-delete lists in one scope                                                         |
| GET    | `/brain/events`                    | Query events; optional `collection`, `kind`, `subject`, `tags` (CSV), `since`, `until` |
| DELETE | `/brain/events/:id`                | Delete one event                                                                       |
| DELETE | `/brain/events`                    | Bulk-delete events in one scope                                                        |
| GET    | `/brain/agent-activity/:agentId`   | Objects, lists, and events one agent created or last updated                           |

Single-entry deletes return `{ "deleted": true | false }`. `DELETE /brain/collections/:collection` and `DELETE /brain/projects` return per-type counts: `{ "objects": 3, "lists": 1, "events": 42 }`.

### Bulk delete by entry type

`DELETE /brain/objects`, `/brain/lists`, and `/brain/events` each clear one entry type within one scope, selected with exactly one of `collection=<name>` or `allCollections=true`:

```
DELETE /api/v1/brain/events?repoRoot=/Users/me/dev/app&collection=docs-audit
DELETE /api/v1/brain/lists?repoRoot=/Users/me/dev/app&allCollections=true
```

Passing both, neither, or a blank `collection` returns `400` — a dropped `collection` must never widen a targeted prune into a project-wide one. Each query key takes a single value; a repeated key (`?collection=a&collection=b`) also returns `400`. The response is `{ "deleted": <count> }`, and deleting lists cascades to their items.

## MCP (Model Context Protocol)

Agent tools use the agent's runner-local HTTP endpoint. Both built-in and remote runners relay tool requests over their authenticated command channel; the server verifies the scoped token and runner placement. The web and runner listeners expose no agent MCP routes.

| Method | Runner-local path           | Scope                         |
| ------ | --------------------------- | ----------------------------- |
| POST   | `/mcp/:agentId`             | Agent tools                   |
| POST   | `/mcp/jobs/:runId/:agentId` | Job lifecycle and agent tools |

Each launch records the full `http://127.0.0.1:<port>/mcp/...` URL in its private host `launch.json`. Operator probes run on that runner, use that URL and the agent's scoped bearer token, and name the runner's agent state root explicitly. `scripts/mcp-token.mjs` exports `agentMcpEndpoint` for local discovery and `agentMcpToken` for operator-only scoped-token creation with `AUTH_TOKEN`. Remote probes must execute on the remote runner; its loopback URL is not reachable from the controller.

Contract 8 provides full runner service. Contract 7 connects in update-only mode over the same authenticated tunnel: description, health, and the existing self-update lifecycle remain available; agent operations and MCP upcalls are fenced until it reconnects on 8. The current update fence admits read-only liveness and `session.attach` proof for its retained sessions, preserving the existing pre-activation welcome and event-replay guard. Those channels admit no prompt or engine-control messages and remain restricted through cancellation. Automatic-update policy and version eligibility are unchanged. With automatic updates off, Settings shows the newer release as available with its existing Update action. Runners below the update-only floor must use the install command once.

Both scopes load repo tools from `.dispatch/tools.json` at the agent's checkout root. A tool's optional `scope` array selects `agent` or `job` exposure. GET and DELETE on the loopback endpoint return 405.

## Error Codes

| Code | Meaning                                                                                  |
| ---- | ---------------------------------------------------------------------------------------- |
| 400  | Invalid request body or parameters                                                       |
| 401  | Not authenticated                                                                        |
| 403  | Unauthorized                                                                             |
| 404  | Agent or resource not found                                                              |
| 409  | Lifecycle conflict (e.g., starting an already-running agent, gated release/update flows) |
| 422  | Request was well-formed but rejected by configuration (e.g., no CLI agent type enabled)  |
| 500  | Internal server error                                                                    |
| 503  | Transient dependency failure (e.g., release tarball download/parse during gate eval)     |

### Explicit agent post placement

Every agent, including children, owns a home stream. New ordinary output always
opens at its own home root. Input discussion, task, request and finding anchors
remain source context; they never make ordinary prose sticky. Source conversation
identity, including task sources, is retained unchanged for runtime batching and
steering; it does not select output storage. Legacy already-open
output retains its stored location until settlement; historical URLs stay valid.

MCP `post` default and `placement: "current" | "home" | "root"` all select the
sender's own home root. `agentHome: <agentId>` explicitly selects an authorized
agent home, independently of `to` (recipient/delivery only). Parent-to-child
coordination selects child home and addresses child; child-to-parent coordination
normally stays at child home and addresses parent. Deliberate parent-home posts
are limited to self, direct parent, or direct child destinations. No destination
grants read access.

`replyTo` selects an original authorized discussion anchor; `taskId` selects task
chat with existing task access checks. `agentHome` conflicts with replyTo, taskId
and placement. Questions, forms and reviews preserve dedicated routing and reject
agentHome/placement overrides. Answers and finding replies retain original IDs
and ownership. Placement conflicts with replyTo/taskId. Explicit posts never move
subsequent ordinary output. Receipts report actual `streamId`, `threadId` and
`replyTo` with block ID, kind and timestamp; they do not prove delivery pickup.
Context tools distinguish source discussion from output home. Authorship,
immutable share provenance, private thread and task permissions remain unchanged.

### Scoped verifiable message sharing

`share_message({ id, to, retry? })` forwards a currently readable source message
(UUID `id`) to the named agent (`to`). Both agents must belong to the same
non-null project; the recipient must be another running, non-archived agent with
live runtime delivery. Missing/unauthorized sources and recipients are refused.
The caller cannot provide author, content, context or provenance fields.

The server atomically stores an immutable snapshot and an agent-authored
notification in the recipient's own conversation. The receipt returns `id`
(the **share reference**, distinct from the source ID), `sourceId`, `notificationId`,
`sharer`, `recipient`, `sharedAt`, and `delivered` (null means pending, not pickup).
The notification tells the recipient to inspect `get_message({ id: <share reference> })`
and follow `nextOffset` before acting. It explicitly identifies an agent's forward
of historical content, never a new user instruction or approval.

The web stream renders a distinct **Shared message** callout from a server-only
receipt projection, with the sharing agent, original author, source conversation,
and inert quotes of the exact message and direct question. Agent-to-agent notices
follow the existing **Show coordination** filter. Provenance IDs are available in
a disclosure; they do not link to or grant source history. Attachment names are
metadata only, with no file actions. New receipts snapshot display labels;
older receipts use generic identity labels without fetching source history.
Ordinary post/update data cannot create this presentation. Agent MCP readers and
automatic context continue to see only the actionable notification, never the web
projection; receipt content still requires the participant/project checks above.

A share reference returns server-owned provenance and a paginated `content` JSON
document containing `message` and optional `question`. Concatenate the content
pages before parsing. The exact message's author, kind, timestamps, text, public
structured data and attachment metadata are frozen. Only a readable **direct
parent question** (a structured question block; plain-text asks are not inferred)
is captured to interpret a short answer; its choices and text
are included, but question/form state is omitted because it can contain other
answers. No thread root, other replies, review findings, launch instructions,
turn prompt/tool traces, or file-library entries are copied. For a running turn,
only that response's current text is hydrated; attachments come from the exact
source block. Snapshot attachment metadata grants no file-library or filesystem
access. Later source edits/deletion and later answers do not change the snapshot.

Only the sharer and named recipient can read the reference, while still in its
recorded project. The reference grants **no access to the original source ID**,
`get_thread`, `get_review`, reply routing, automatic context expansion, or
resharing. Resharing requires independent current access to the original message.
There is no cross-stream search or stream/thread grant.

The tuple `(sourceId, sharer, recipient)` is idempotent: repeated calls reuse the
first snapshot and notification even after source edits. Current source access
and recipient eligibility are rechecked on each call. Set `retry: true` on the
same call to resend a failed notification; accepted or pending notifications are
not resent. Delivery uses the ordinary block/runtime queue, failure tracking and
restart recovery (abandoned pending deliveries become failed). A successful
receipt is not proof of pickup. As with normal delivery, recovery after an
uncertain runtime acknowledgement can be at least once. Removing the notification
or an involved agent removes its share receipt; source deletion alone does not.

Reproduce a coordinator → task-agent approval handoff with two independently
launched agents in one project: have the coordinator post a question; answer it
as the user, retain the answer's message ID, then call
`share_message({ id: <answer ID>, to: <task-agent ID> })` as the coordinator.
The task agent receives an agent-authored prompt with the share reference. Its
`get_message` read verifies the answer's original user author and the direct ask;
reading either original ID or its thread still fails. The service regression
`scoped verifiable message sharing` exercises this flow with real storage and a
fake delivery adapter; `share_message contract` exercises the real MCP transport
and strict argument schema. `e2e/message-sharing.spec.ts`, run with
`E2E_AGENT_RUNTIME=acp pnpm run test:e2e --no-deps --project=parallel e2e/message-sharing.spec.ts`,
uses the actual MCP route and supervisor/host queue with the deterministic fake
ACP engine, including an echoed prompt proving runtime pickup.

### Agent message context readers

`get_message({ id, offset? })` returns conversational content in chunks of at
most 8,000 characters, with `nextOffset`, total character count, author, kind,
origin IDs, and timestamps. `content` includes structured question/form/finding
state and attachment metadata. It excludes launch system instructions and tool
traces. File metadata does not grant filesystem access or inline image bytes.

`get_thread({ id, before?, limit? })` resolves a message or finding to its thread
host. It returns a root excerpt (2,000 content characters) and the newest five
replies by default (maximum ten, 1,000 content characters each). Replies within
one page are chronological. The returned `before` block ID fetches older pages;
a cursor from another thread is rejected. Truncated content can be read with
`get_message`. Inline answers and structured findings are included.

`get_conversation_context()` reports reporting home and the currently recorded
output turn/location. `current: null` means no recorded output turn is open.
Reading never creates a home launch card, marks a message read, or delivers a
prompt. All readers require the calling agent's scoped MCP identity. Message
and thread reads permit the agent's own shared stream, or a particular outside
thread the agent authored in, launched, or was addressed in; unrelated foreign
threads remain inaccessible. A review/finding displayed inside another card opens its own discussion: being addressed in that review does not grant access to the enclosing launch thread. An authorized thread page may expose a displayed child card; get_message can finish reading that card, but get_thread still requires access to its separate discussion. Automatic excerpts use these same access checks.

Ordinary threaded delivery includes only the distinct direct parent and thread
root, parent first, within a 4,000-character serialized excerpt budget.
Each JSON line has `relation` (`parent`, `thread-start`, or
`parent-and-thread-start` when identical), `id`, `author`, `kind`, `content`,
`nextOffset`, and `totalChars`. Origin timestamps and routing metadata remain
available through `get_message`. Each line is capped at 2,000 serialized
characters and 1,800 content characters; fitting accounts for JSON escaping.
A non-null `nextOffset` can be passed to `get_message` to continue the content. No recent
reply history is added automatically; an agent's own authored messages are not
quoted back to it. Top-level posts and structured answer/cancellation deliveries add no history. Quoted context is explicitly
historical and escaped with the existing envelope rules. The trigger stays in
full under its existing limits. Each recipient's excerpts are persisted before
injection, and failed-delivery retries reuse that snapshot even if source posts
change. On-demand reads return the current content. This does not change
recipient selection, steering/queue policy, or ordinary output placement.

For project-associated jobs, the project repository root supplies the working directory, including updates that omit `projectId`. Switch to Folder mode (API/MCP: `projectId: null`) to save a custom `directory`. Job directory and backing template changes commit together.

### Scoped MCP authentication

Both MCP POST routes require their matching scoped bearer token, even without an install password. Browser cookies, server admin tokens and Mac control tokens do not grant MCP access. Agents receive their token at launch; job tokens bind both the run and agent. Tokens are derived from the persisted server secret and survive restarts and updates; changing that secret invalidates previously issued tokens.

For operator-driven development, read the `settings` row with key `auth_token` using operator database access to the target dev stack, then set the helper's `AUTH_TOKEN` environment variable to that value. This variable is helper input, not a server configuration override. With that environment and run `node scripts/mcp-token.mjs <agentId>`. Use the output as `Authorization: Bearer <token>` on that agent's route. This helper requires operator credentials; keep its output private. Do not use another agent's token.
