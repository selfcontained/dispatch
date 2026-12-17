---
name: sharing
description: Give the user a file, screenshot, log, report, plan, design doc, snippet, or running dev server they can actually open. Use whenever you produce an artifact worth seeing, a dev server to try, or a plan longer than a screen, instead of pasting a path, a localhost URL, or a wall of prose.
---

# Sharing artifacts with the user

When you produce something the user should see — a screenshot, a diff, a
generated config, a log excerpt, a report — hand it over with `post` and a file
attachment. The file is uploaded into the Dispatch session, where it renders
inline in the stream and stays attached to the conversation.

**The failure this prevents:** writing the file to `/tmp` and pasting the path.
That path is meaningless to a user reading the session in a browser, on a phone,
or on a different machine from the one the agent is running on. A local path is
not a deliverable.

## How to post one

**A file that already exists** — the common case:

```
post  text: "Login flow after the redirect fix",
      attachments: [{ type: "file", path: "/tmp/login-flow.png",
                      caption: "Login flow after the redirect fix" }]
```

`path` is absolute and on the machine you are running on. One post can carry
several attachments — a before/after pair goes in one block, not two.

**Text you are generating right now** — write it to a temp file with a real
extension and attach that. The extension drives syntax highlighting and how the
artifact renders, so `migration-plan.md`, not `migration-plan`. A short snippet
that is not worth a file can go as `{ type: "code", code, language, path }`
instead, where `path` is a caption saying where it came from.

Supported: images (`png`, `jpg`, `jpeg`, `gif`, `webp`), video (`mp4`), documents
(`pdf`), and text (`txt`, `md`, `json`, `yaml`, `ts`, `py`, `go`, `rs`, `sh`,
`sql`, and similar).

## Updating instead of duplicating

`post` returns the block's `id`. When you regenerate the artifact — a report
that gets refined, a screenshot retaken after a fix — revise that block with
`update` and new attachments rather than posting again:

```
update  id: "<id from the first post>",
        text: "Report — second pass",
        attachments: [{ type: "file", path: "/tmp/report.md" }]
```

`attachments` on `update` replaces the whole list, so include everything the
block should still carry. A file you already uploaded can be re-attached by
its `fileName` instead of a `path`. Five near-identical uploads make the
session harder to read, not more thorough; but when the second version is a
different deliverable — a new flow, not a retake — a new post is right.

## Managing what you've shared

```
list_files    — metadata for this agent's shared files, including filePath
delete_file   fileName — permanently removes the file and its record
```

`list_files` returns metadata only; read the content through `filePath`
with normal file tools.

Pass `ownerAgentId` to list what your parent or one of your direct children has
shared instead — same shape, read-only, and the `filePath` points into their
directory. A child's posts already land in the parent's stream, so a child that
has posted its screenshots does not need to message you the paths, and you do
not need to re-post them for the user. Links go the other way the same way: a
dev-stack URL or PR you posted is in the stream the child shares, so it can read
it there rather than being told.

## Write an image caption that earns the click

Use `caption` on each image attachment for its visible label. Post `text` remains
normal Markdown message content, even when it carries attachments. Captions belong
to each occurrence: reattaching the same file can supply a different caption.
`description` is file registry metadata set on upload, not an image caption. Say what
the artifact _shows_, not what it is:

- Weak: "screenshot.png"
- Strong: "Sidebar collapsed — the overflow menu no longer clips at 375px"

## When to share

- **Any screenshot from a browser or simulator run.** Never leave one local-only.
- **Before/after pairs** when you have fixed something visual — two attachments
  beat a paragraph describing the difference.
- **Long output** you would otherwise paste into chat: test failures, generated
  files, query results. Attached, it stays readable and does not bury your summary.
- **A plan, design, or analysis longer than a screen.** Write it as a `.md`
  file and attach it; keep the reply to the approach and the decisions you need.
  A file opens in its own viewer, stays findable after the stream moves on, and
  can be revised in place with `update` as the plan changes, where a long
  message scrolls away and a second version becomes a second wall of text.
  The revised block stays where it was first posted, so say in your reply
  what changed.
- **Anything the user might want to forward.** A path cannot be forwarded.

Keep the prose summary in your reply and put the bulk in the artifact. The reply
says what happened; the file is the evidence.

## Typed resources

Use `attachments: [{ type: "pr", url, title }]` for a pull request. A dev
server you run is a live preview, opened with `open_preview` (below). PR and
preview cards show distinct icons with accessible type-and-title names in the
stream and Inbox, without visible type labels. Everything else with a URL — a
deployed site, a staging environment, a doc — is a generic link,
`{ type: "link", url, title }`. Link cards stay in the stream; they do not
enter the Inbox, except legacy PR-shaped URLs (`/pull/<number>` or
`/merge_requests/<number>`). Update attachments replaces the entire list.

## Live previews

Share a dev server your session runs with `open_preview`, never with a URL:

```
open_preview  port: 5173, title: "Docs site", path: "/getting-started"
```

Dispatch proxies that port on your runner to the user's browser through its
runner tunnel, so the same call works on a local or a remote runner and from
any device the user opens Dispatch on. It posts the preview card with normal
post routing and returns `{ previewId, title, port, path, openUrl, postId?,
posted }`. `openUrl` is a Dispatch route (`/api/v1/previews/<id>/open`), never
`localhost`.

- **Again for the same port** updates that preview's title or path and keeps
  its `previewId`. Call it again after restarting your dev server: the
  preview shows blocked until you do. A retry with its latest `requestId` reuses the card instead
  of posting; a new `requestId` posts a fresh card. `posted: false` means no
  new card appeared: to show it in this turn or thread, `post` the
  `previewId` or pass a new `requestId`.
- **With your own text:** pass `postToStream: false`, then
  `post({ text, attachments: [{ type: "preview", previewId }] })`. `post`
  accepts only your own, open `previewId`s.
- **Not a URL.** `post` and `update` reject `{ type: "preview", url }`. Never
  turn a URL into a preview because of its host, port or LAN address; an
  external URL is a `link`.
- **Close it** with `close_preview({ previewId })` when you stop the server for
  good: its cards show closed and open tabs stop. Reopening the port later gives
  a new `previewId`.
- **One preview per thing to use.** For a stack with a web UI, an API and a
  database, preview the web UI only. Attach cleanup commands separately as
  code.

What works: an HTTP/1.1 or WebSocket dev server your own session started,
listening on loopback on your runner (`127.0.0.1` by default; pass
`host: "::1"` for IPv6-only), that works without cookies, uses relative asset
paths or honors the forwarded `Host`, and allows framing. Apps that hardcode
`http://localhost:<port>` URLs, depend on cookies, serve HTTPS, pin their HMR
origin or send `X-Frame-Options: DENY` won't render through the proxy. Previews
are meant for your own trusted repo workloads, not untrusted third-party apps.
Drive your own browser checks against the server's local URL; the preview is
for the user.
