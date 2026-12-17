# Streams and blocks

Every agent's product is a stream of blocks. Chat renders it; the sidebar,
notifications and the Activity page derive from it. This is the contract the
`acp-runtime` branch builds against, replacing the Chat tab's message table,
cross-agent messages, file posts, pins, surfaces, whiteboards and reviews
one step at a time. It is not a description of what `main` does today.

## Goals

- One verb. An agent talks to the user, to another agent, and to the record
  the same way: it **posts a block into a stream**. There is no second
  channel for peers, no third for reviews.
- One stream per root agent. Children post into their parent's stream, so
  everything related to a piece of work reads in one place; threads keep the
  agent-to-agent traffic out of the main column.
- Blocks are typed and stateful. New feature = new block kind, not a new
  table, tool family or sidebar.
- Status is derived. Working is an open turn; Waiting is an open input block
  addressed to the user; Idle is neither; Blocked is a failed turn, an engine
  exit or a failed setup. Nothing is reported by the agent.
- Hard cutover. Each step deletes the tools, tables, routes and guidance it
  replaces. No aliases, no compatibility reads.

## Model

```
stream  = the root agent's id. A child has no stream of its own; its page is
          the parent's stream filtered to it.
block   = one post in a stream: who wrote it, whom it is for, what kind, its
          text and typed data, its mutable state, its thread.
thread  = the blocks that reply to one block: a top-level block, or a block
          another shows (a finding in a review). Collapsed in the stream to
          "3 replies", opened as a page in the right drawer.
shows   = a block may show other blocks inside it (`state.blocks`, ids in
          order): a launch card its agent's review, a review its findings.
          Each is a row of its own — its own state, its own thread — stored in
          the host's thread and drawn by the host, never listed as a reply.
          Read back resolved as `block.blocks`.
turn    = an agent's unit of work (prompt → steps → answer). The answer is a
          block (`origin: turn`) written empty when the turn opens and filled
          when it settles; the steps come from `agent_stream_events` and ride
          along as `block.turn` at read time. The stream is blocks only.
```

### `blocks`

| column            | type        | meaning                                                                   |
| ----------------- | ----------- | ------------------------------------------------------------------------- |
| `id`              | uuid        | client-mintable, so an optimistic row and the stored row are one          |
| `stream_id`       | text        | the root agent                                                            |
| `author_kind`     | text        | `agent` \| `user`                                                         |
| `author_agent_id` | text null   | which agent, when `author_kind = agent`                                   |
| `to_agent_id`     | text null   | the agent that must receive this as a prompt; null = for people           |
| `kind`            | text        | see block kinds                                                           |
| `thread_id`       | uuid null   | the block whose thread this is in; null for a top-level block             |
| `reply_to`        | uuid null   | the specific block replied to (inside `thread_id`)                        |
| `text`            | text        | markdown; may be blank when `data` or `attachments` carry the content     |
| `data`            | jsonb       | kind-specific, immutable after post except through `update` by the author |
| `state`           | jsonb       | kind-specific, mutable: an answer, item states, a resolution              |
| `attachments`     | jsonb       | `[]`; file, link, code references (the file row is the source of truth)   |
| `origin`          | text null   | `turn` for a turn's answer; else null                                     |
| `delivered`       | bool null   | blocks with `to_agent_id`: prompt delivery outcome, null while pending    |
| `read_at`         | timestamptz | when the user saw it (agent-authored, `to_agent_id` null)                 |
| `created_at`      | timestamptz |                                                                           |
| `updated_at`      | timestamptz |                                                                           |

`block_reactions (id, block_id, stream_id, author_kind, author_agent_id,
emoji, delivered, created_at)`, one row per (block, author, emoji).

Indexes: `(stream_id, created_at desc)`, `(thread_id, created_at)`,
`(stream_id) where author_kind = 'agent' and to_agent_id is null and read_at
is null` (unread), `(stream_id, to_agent_id) where delivered is null`
(recovery), and `(stream_id) where kind in ('question','form') and state
->> 'answered' is null` (waiting).

`agent_chat_messages`, `agent_chat_reactions` and `agent_messages` are
dropped. Rows are not migrated.

### Block kinds

| kind       | data                                                                            | state                                                                      | who posts                       |
| ---------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------- |
| `text`     | —                                                                               | —                                                                          | anyone                          |
| `question` | `{ options: [{label, value?}], allowFreeform? }`                                | `{ answer?: {value, label?, by, external?, blockId, at} }`                 | agent (to the user or an agent) |
| `form`     | `{ fields: [{id, label, type, options?, required?}] }`                          | `{ submission?: {values, by, external?, blockId, at} }`                    | agent                           |
| `file`     | — (the file is an attachment)                                                   | —                                                                          | agent, user                     |
| `link`     | `{ url, title? }` (a PR is a link)                                              | —                                                                          | agent, user                     |
| `review`   | `{ summary }` (posted with `findings: [{severity, title, body, path?, line?}]`) | `{ blocks: [finding ids] }`                                                | agent, user                     |
| `finding`  | `{ severity, title, body, path?, line? }`                                       | `{ status: open\|resolved, resolution?: fixed\|dismissed, note?, by, at }` | written with its review         |
| `launch`   | — (`text` is the briefing, `to_agent_id` the agent it launched)                 | `{ startup?, instructions?, blocks? }`                                     | Dispatch, one per agent         |
| `tasks`    | `{ items: [{id, text}] }`                                                       | `{ items: { [id]: done\|now\|todo } }`                                     | agent                           |
| `board`    | later: kanban, table                                                            |                                                                            |                                 |
| `preview`  | later: lifecycle block (live previews use typed `preview` attachments)          |                                                                            |                                 |

A `question` is a `form` with one field; it exists as its own kind because
it is the common case and renders as a row of buttons.

### Threads

`thread_id` is the id of the block a thread opens on: a top-level block, or
a block another shows (each finding is a thread of its own). A reply to a
reply carries the same `thread_id` and the parent in `reply_to`. The stream
shows a top-level block with a "_n_ replies" line; the drawer shows the
thread as a page (`?thread=<id>`), and a finding's thread as a page over its
review's (`&finding=<id>`). A reply goes to the agents on its thread's two
sides — the host's author (or launcher) and whoever the host is for: one
side's reply goes to the other; a person's goes to both; an answer to a
particular comment goes to that comment's author.

Every agent has a launch card, a `launch` block written when it starts: its
briefing, its startup steps and its instructions. Who it is (name, model,
persona, status) is read from the agent, so the card follows it. A child's
card is its one entry in its parent's stream and its default channel: a
child's posts and turns land in the card's thread unless they name another,
and so does a post addressed to the child with no `replyTo`. A child's
review goes on its card, which shows it.

Reviews: a review shows one `finding` block per item. A finding is `open`
until its reviewer (or a person) resolves it as `fixed` or `dismissed` (with
a note), and can be reopened, which tells the agent whose work it is; that
agent answers under the finding. Where a review stands — open, partially
resolved or resolved — comes from its findings alone.

### Delivery

A block with `to_agent_id` is a prompt for that agent, queued behind its
current turn like any other. The envelope is one shape for every author:

```
--- DISPATCH POST (id: <uuid>, from: user | <agent name> (<agent id>)) ---
<text>

Attachments:
- file: shot.png (/abs/path) · 12 KB
--- END DISPATCH POST ---
<one routing line: how to reply, if a reply is needed>
```

The routing line says: your reply appears in the stream as you write it;
`post` only for a question with options, a file, a link, a review, or to
reach another agent. A reply to a thread says `replyTo: <id>`.

A user's message is a block with `author_kind = user` and `to_agent_id` =
the agent: the same row and the same delivery path as an agent-to-agent
post. An answer to a `question` or `form` is a user block with `replyTo`
the input block, and the input block's `state` records it.

Reactions deliver as `--- DISPATCH REACTION ---` naming the block, as today.

### Current turn and attention

The sidebar reads the current step from the same ACP turn block shown in the
stream. It does not create a separate status label when the turn has no reported
step. An open `question` or `form` for the user and a failed turn trigger
attention notifications from those actions. A turn's error is recorded on its
block (`block.turn.error`).

## Tools

Agents get these, and only these, for the stream:

| tool     | input                                                                                     | returns             |
| -------- | ----------------------------------------------------------------------------------------- | ------------------- |
| `post`   | `{ to?, kind?, text?, replyTo?, question?, form?, review?, tasks?, link?, attachments? }` | `{ id, createdAt }` |
| `update` | `{ id, text?, data?, state?, attachments? }`                                              | `{ id, updatedAt }` |
| `react`  | `{ id, emoji, remove? }`                                                                  | reactions           |

`post` without `to` posts to your own stream (a child's goes to the parent's
stream, attributed to the child). `to: <agentId>` addresses another agent;
any agent may address any agent. `kind` defaults from the data given
(`question` present → question, `review` → review, …) and to `text`.
The separate `notify` tool requests the Slack notification; `post` only writes to a stream.

Slack answers: a person the owner allowed in Settings can answer a question
or form from its Slack alert, or reply in its thread. The write goes through
the same answer/submit/post paths as the UI, authored `user` with server-set
`external: {source: "slack", teamId, userId, displayName}`; the recipient's
envelope reads "user via Slack (…)". An allowed person's Slack answer counts
the same as one given in Dispatch; no question is restricted to Dispatch.

`update` on your own block may change `text`, `data`, `attachments` and
`state` (a reviewer resolving its finding). `update` on a block addressed to
you may change `state` only. Nobody else may update. People do the same through the UI: answer a question, submit a form,
resolve a finding, tick a task.

These replace `chat_post`, `chat_update`, `chat_react`, `send_message`,
`share_file`, `notify`, `pin`, `pins`, `delete_pin`, `list_pins`,
`surface_*`, `whiteboard_*`, `review_*`, `create_pr`, `get_pr_status`, and
the `agent_message` feed entry. `launch_agent` gains `persona`;
`launch_persona` goes.

## Feed

`GET /agents/:id/chat` becomes `GET /streams/:rootId/blocks` plus a
per-agent filter, but the response stays a cursor-paged list of `block`
entries: the block with its reactions, its thread's reply count, who has
replied and how many replies are unread, and, on a turn's block, the turn
(`block.turn`) assembled from the agent's event log. A turn opened by a
reply in a thread answers in that thread: its block is a reply there, not
a row in the column. Thread contents come from
`GET /streams/:rootId/blocks/:id/thread`, turns attached the same way.
Write routes:

- `POST /streams/:rootId/blocks` — a user post (to the agent, or a reply in
  a thread)
- `POST /streams/:rootId/blocks/:id/answer` — answer a question / submit a
  form (creates the reply block, sets `state`)
- `PATCH /streams/:rootId/blocks/:id/state` — resolve, reopen, tick
- `POST | DELETE /streams/:rootId/blocks/:id/reactions`
- `POST /streams/:rootId/read`

SSE events: `stream.entry` (upsert one entry), `stream.changed` (refetch),
`stream.read`.

## Steps

1. `blocks` and `block_reactions`; `post`/`update`/`react`; `text`,
   `question`, `form`, `file`, `link` kinds; threads in the side panel; feed
   and routes as above for the root agent's own stream; `chat_*`,
   `share_file` deleted; `notify` remains a separate alert tool; the launch post is a block.
2. `to_agent_id` delivery for peers; children post into the parent's stream
   and their turns render folded there; `agent_messages`, the Messages tab
   and `send_message` deleted.
3. Personas as profiles on `launch_agent`; the `review` block with finding
   threads and resolve/reopen; the review tables, tools, injection prompts
   and sidebar deleted.
4. `tasks`, `board`, `preview` kinds; the Inbox derived from live blocks
   (open input, running preview, active board); pins, surfaces, whiteboards
   and the git tools deleted.

### Image captions

Post `text` is always a normal Markdown message body, including when attachments
fold into a turn. This rendering also applies to existing chats; body text is never
inferred or migrated into an image caption.

File attachments accept an optional plain text `caption` (up to 2,000 characters).
Captions display with their images in single-image cards, galleries, and the image
viewer. Omit `caption` for no visible caption; filenames still provide accessible
fallback labels. A caption belongs to one attachment occurrence: two posts can
attach the same `fileId` or `fileName` with different captions. `update` replaces
the attachment list, so supply captions again for the replacement attachments.
`description` remains file registry metadata set on upload and is independent of
these captions.

### Inbox resources

`post` and `update` accept `{ type: "preview", previewId }` attachments
alongside `pr`, `link`, file and code. Every preview is a Dispatch-managed live
preview created by `open_preview` (see [Live previews](../live-previews.md)); the
write must name the caller's own open preview. Preview is explicit, never
inferred from host, port, LAN address, text or Markdown.

The stored attachment is a display snapshot taken at write time:

```ts
type ChatPreviewAttachment = {
  type: "preview";
  previewId: string; // prv_…
  title: string;
  port: number;
  path: string;
  runnerLabel: string | null;
  openUrl: string; // /api/v1/previews/<id>/open
  url: string; // deprecated alias of openUrl
  status?: "open" | "closed";
};
```

Live title, path and status come from `GET /api/v1/previews?ids=…` and the
`preview.updated` / `preview.closed` SSE events, not from the snapshot. A closed
preview keeps its card, shown as closed.

A new URL-only `{ type: "preview", url, title }` is rejected with guidance to
call `open_preview` for a runnable dev server or to post
`{ type: "link", url, title }` for an external URL. Historical URL-only preview
rows are kept as written and normalized at read time
(`normalizeChatAttachment`) into plain `link` attachments, in chat, read-only
history and task feeds alike, so they never open through the proxy.

Both stream cards and Inbox cards use distinct pull-request or monitor icons
with accessible type-and-title names; visible type labels are omitted. Generic links remain rich stream cards, excluded from Inbox;
legacy PR-shaped link attachments and link blocks remain compatible.

The first-page `threadLinks` field retains its wire name for compatibility but
now carries the newest **20 resource-bearing posts across direct and threaded
posts**, independent of the paginated feed. Filtering by type and stream/child
author happens before the server bound, so generic batches cannot evict direct
or thread resources. Inbox resolves newest `updatedAt` copies by block ID before
filtering, orders by creation time then ID descending, bounds to 20 resource
posts, deduplicates previews by `previewId` and other resources by exact URL,
and displays at most 8 resources. Closed previews and legacy URL-only preview
rows are filtered out before the bound. The post bound
is deliberate: more than 20 recent resource posts can age older results out,
including when several posts repeat one URL or preview. This is a glance, not an index.

Resource scope preserves the previous Inbox contract: a root reads the whole
shared stream, including thread resources regardless of the feed's child toggle
or recipient routing. A child's page includes only that child's authored posts;
filtering before the bound prevents siblings consuming its resource history.
No resources from another stream are admitted. This differs intentionally from
checklist visibility, which follows the feed's quiet/full toggle.

SSE keeps the bounded supplement and loaded/shown copies current. Replacing
attachments can remove a resource; stale versions must not restore it. An event
racing a first fetch/refetch triggers a fresh snapshot, and reconnect refreshes
the first-page supplement. Questions, forms, reviews and checklists keep their
existing contracts. Preview lifecycle lives in the `previews` record, not in
the block: closing a preview updates every card that references it, and no
preview is promoted automatically.

For this repository's dev stacks, agents preview only the web UI port with
`open_preview` and attach cleanup commands separately. API/DB addresses are
internal validation details; the generic preview contract supports any
repository's loopback dev server.
