# Live previews

An agent shares a dev server it runs by calling `open_preview`. Dispatch keeps a
record of the preview and, when a signed-in browser opens it, proxies the
browser's requests to that port on the agent's runner. Built-in local runners
and enrolled remote runners use the same path, so an agent never shares a
`localhost` or LAN URL.

This is a generic tool for any repository. Nothing in it depends on Dispatch's
own dev stack.

## How it works

1. **Open.** The agent calls `open_preview({ port, title, path? })`. Dispatch
   records an open preview (`prv_…`) for that agent, runner and port, posts a
   preview card, and returns `{ previewId, title, port, path, openUrl }`.
   Opening does not touch the runner or bind any port.
2. **Read.** Stream cards, the Inbox and the workspace pane read the preview's
   current title, path, runner and status from `GET /api/v1/previews?ids=…`
   and stay fresh through the `preview.updated` and `preview.closed` SSE
   events. These reads never wake anything.
3. **Wake.** Showing the preview calls `POST /api/v1/previews/:id/session`;
   opening it in a tab navigates to `openUrl` (`GET /api/v1/previews/:id/open`).
   Either one checks the runner can reach the target, binds an ephemeral proxy
   listener on the Dispatch host, and returns or redirects to its `frameUrl`:
   `<scheme>://<the host the browser used for Dispatch>:<proxy port><path>`.
4. **Proxy.** Each browser connection to the proxy port becomes a
   `port.connect` stream to the runner, which dials the target host and port.
   Remote runners dial out to Dispatch for these streams; they never open an
   inbound port.
5. **Close.** `close_preview({ previewId })`, archiving or deleting the agent,
   and revoking its runner close the preview. Cards show it as closed. After
   `close_preview`, the proxy port answers `410 Gone` for about 60 seconds, then
   is released. Opening the same port again gives a new `previewId`.

Agent-facing rules (when to preview, `requestId`, `postToStream`) live in the
plugin's `sharing` skill. The routes and tools are specified in the
[API spec](03-api-spec.md#live-previews), and the attachment shape in
[blocks](design/blocks.md#inbox-resources).

## What v1 supports

A preview works when the dev server:

- speaks **HTTP/1.1, with WebSocket upgrades** (HMR, live reload and SSE
  included);
- is **reachable from the agent's runner**: `127.0.0.1` by default
  (`localhost` is treated as `127.0.0.1`), or the IP address or host name the
  agent passes as `host` when the server listens on a specific interface. A
  restarted server needs no new `open_preview`;
- **works without browser cookies**;
- uses **relative asset and API paths**, or builds absolute ones from the
  forwarded `Host`/`Origin`;
- **allows framing** (for the in-app pane; a new tab works either way);
- is an **operator-trusted** workload from your own repository.

## Not supported in v1

| Not supported                                              | Why                                                                                                                                                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Untrusted third-party apps                                 | Every preview shares the Dispatch hostname, and browsers do not isolate `document.cookie` by port. Storage on a reused port can outlive a preview.                          |
| Apps that need cookies                                     | Dispatch forwards no cookies in either direction: `Cookie` is removed upstream, and `Set-Cookie`, `Clear-Site-Data` and `Strict-Transport-Security` are removed downstream. |
| HTTPS dev servers                                          | The runner dials plain TCP. Serve the dev server over HTTP; Dispatch provides TLS to the browser when it has TLS itself.                                                    |
| Hardcoded `http://localhost:<port>` URLs                   | The browser is not on the runner. Those requests go to the viewer's own machine.                                                                                            |
| HMR clients pinned to a fixed origin or port               | The page is served from the proxy origin. Configure the client to use the page's own host, or disable the fixed origin.                                                     |
| `X-Frame-Options: DENY` or a restrictive `frame-ancestors` | Dispatch never weakens framing policies. Use **Open in a new tab**.                                                                                                         |
| Dispatch behind an external TLS terminator                 | Proxy ports are not reachable through it. Previews report `proxy_unavailable` (`external_tls`).                                                                             |

For a deployed site, a staging environment or any other external URL, post a
`link` attachment instead.

## Access and security

- **Browser session only.** The proxy ports, `/session` and `/open` require
  Dispatch's browser session cookie. An `Authorization` header is refused on
  `/session`, `/open` and `/dev-session`; the proxy refuses Dispatch's own API
  bearer and forwards an app's own `Authorization` header upstream.
- **Signed-out links.** A signed-out navigation to `openUrl` redirects to
  `/login?next=…` and returns to the preview after sign-in.
- **No password, no proxy.** On a passwordless Dispatch reachable over the LAN,
  previews report `proxy_unavailable` (`password_required`) until a password is
  set. A passwordless dev stack (`DISPATCH_DEV_STACK=1`) uses a signed dev
  cookie minted by an origin-checked `POST /api/v1/previews/dev-session`;
  pasted `openUrl` links bootstrap it through `/preview-open/<id>`.
- **Host and origin checks.** Each proxy request's `Host` must name the bound
  port and a hostname Dispatch has served (`421`/`403` otherwise). Writes and
  WebSocket upgrades need `Origin` equal to the proxy origin; with Fetch
  Metadata, cross-site subresource reads are refused too.
- **Targets are not filtered.** The runner dials whatever host and port the
  agent names, with the runner's own network access.
- **Header rewrites.** Upstream `Host` becomes `<target host>:<port>`; `Origin`
  and `Referer` from the proxy origin are rewritten to the target; same-target
  `Location` redirects are rewritten back to the proxy origin. Hop-by-hop and
  client-supplied `Forwarded`/`X-Forwarded-*` headers are dropped.
- **One body rewrite.** HTML document navigations get Dispatch's preview
  helper tag. No other body is changed. See
  [Element picking and screenshots](#element-picking-and-screenshots).
- **No caching or service workers.** Every response is `Cache-Control:
no-store`, and service worker script requests are refused.
- **Port quarantine.** A released proxy port is not reused for 24 hours, across
  restarts and crashes. An idle tab left open past that can still share
  storage with a later preview on the same port, which is one more reason v1 is
  limited to trusted workloads.

## When a preview is unavailable

`/session` returns one of these statuses with the preview's metadata, and
`/open` returns `410` for `closed` and `503` for the rest.

| Status                    | Meaning                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `closed`                  | Closed by the agent, by archiving, or by runner revocation.                                                   |
| `runner_offline`          | The runner is not connected.                                                                                  |
| `runner_upgrade_required` | The runner predates the `previewTunnel` capability.                                                           |
| `proxy_unavailable`       | Dispatch cannot serve proxy ports: `password_required`, `proxy_disabled` or `external_tls`.                   |
| `unreachable`             | Nothing answers on the target port, the runner could not dial it, or the agent moved runners (`agent_moved`). |
| `blocked`                 | The preview's path leaves the proxy origin, or the runner refused a stale stream grant.                       |

## Screenshots in Markup

Turn on **Markup** and tap or click the preview, or drag a box. With the
current preview helper, each selection adds a PNG to its note. A box shows
only the selected area. A tap or click shows nearby context with a red ring
at the selected point. Element details still accompany the note when available.

Select the thumbnail to enlarge it. Remove the image to keep only the note and
its position and details. **Save note** keeps the image locally, even after
you interact with the live page again. **Send** uploads the remaining PNGs and
a JSON file matching note numbers to image file IDs, then posts them to the
preview's agent. A batch can contain up to 19 screenshots. You can still add
notes without an image.

The helper renders the selection with html2canvas-pro inside the preview. No
screen sharing or browser extension is needed. It masks form fields and
editable regions and skips nested frames and elements marked
`data-html2canvas-ignore`. Check the thumbnail for sensitive text or images
before sending. Complex CSS, animations, skipped content, and cross-origin
images may look different or be missing.

Rendering reuses the styles and images the page already loaded, so a slow link
does not download them again. Fonts are fetched once, when Markup opens; text
uses a fallback font if they take too long. A stylesheet is also fetched once
then if the browser can't report its rules in full, which happens with some
`var()` shorthands. CSS background images, styles in shadow roots, and
cross-origin stylesheets with any that come before them still load again.

The clone also takes on what the page looks like right now: scroll positions,
the current values of CSS animations, open popovers, and the measured sizes of
`content-visibility: auto` content. Overflow set on the page's root clips to the
window, as in the browser, not to the root's own box.

If rendering fails or takes over five seconds, the note still works without an
image. The Dispatch tab's browser console then shows `Markup capture failed`
with the reason: `render`, `timeout`, `viewport`, `encoding`, `blocked`,
`busy`, `closed`, or `unknown` from an older helper.

## Element picking and screenshots

Markup pins and boxes work on every preview. Picking an element, with its
selector, text and role, and attaching screenshots use Dispatch's preview
helper, `dispatch-preview.js`, running inside the previewed page. The preview
proxy adds it for you. The app needs no change.

### How the proxy injects the helper

- **Which responses.** Only `GET` document navigations (`Sec-Fetch-Mode:
navigate` to a `document` or `iframe`; on plain-HTTP LAN without Fetch
  Metadata, `Upgrade-Insecure-Requests: 1` with `Accept` led by `text/html`)
  whose response is `text/html`. Scripts, styles, images, `fetch` and htmx or
  Turbo partial loads, `HEAD`, `204`/`304`/`206`, downloads and UTF-16
  documents stream through untouched. Rewritten documents are never cached
  or revalidated: they carry the preview's current trusted origins.
- **Where.** One tag right after `<head>`, or where the head would begin:
  `<script src="/__dispatch/preview-helper.js" data-dispatch-origin="…">`. The
  listener serves that path itself, behind the same Host, Fetch Metadata and
  session checks as the rest of the preview. It is never forwarded to the
  app, and in a release it serves the build embedded with Dispatch.
- **Compression and streaming.** For these navigations the proxy asks the app
  only for encodings it can decode (`gzip`, `deflate`, `br`, `zstd`), decodes
  them, and sends the document uncompressed and chunked, without its
  `Content-Length`, `Content-Encoding` or `ETag`. It holds back at most the
  first 64 KiB while looking for `<head>`. Streamed HTML keeps streaming.
- **Same path everywhere.** Runners only tunnel bytes. Dispatch parses and
  rewrites HTTP itself, so local and remote runners behave the same.

### Who the helper trusts

The helper answers only a top-level parent window whose origin exactly matches
one listed in `data-dispatch-origin`, over a private channel that closes when
the page navigates. That window can read page text, selectors and rendered
regions of the page.

Dispatch fills in that list itself. When the Dispatch page you are looking at
asks to wake a preview (`POST /api/v1/previews/:id/session`), the request's
`Origin` is recorded for that preview when it exactly matches the request's
own scheme and `Host`. Only an authenticated, same-origin Dispatch page
qualifies. Each alias you open Dispatch by (hostname, LAN IP, `localhost`, a
Tailscale name) adds its own origin, up to the last eight. These never qualify:
the proxy origin, other preview ports, the app's own origin and a runner's
address.

### Pages that ship their own helper

An app that already includes a copy of `dispatch-preview.js` keeps working.
The injected helper runs first. When it accepts a connection it stops the
handshake there, so the page never runs two live helpers. You can remove your
copy.

### Pages that block the helper

The proxy never edits a page's Content Security Policy. A CSP that allows
`'self'` scripts runs the helper. A stricter one, such as nonce-only scripts,
blocks it, and the page otherwise behaves as before. Pins and boxes still
work, and new notes say **Page blocked capture** instead of attaching an
image.
