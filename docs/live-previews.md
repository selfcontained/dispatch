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

The helper renders the selection with html2canvas inside the preview. No
screen sharing or browser extension is needed. It masks form fields and
editable regions and skips nested frames and elements marked
`data-html2canvas-ignore`. Check the thumbnail for sensitive text or images
before sending. Complex CSS, animations, skipped content, and cross-origin
images may look different or be missing. If rendering fails, the note still
works without an image.

## Element picking with `/dispatch-preview.js`

Markup pins and boxes work on every preview. Picking an element, with its
selector, text and role, and attaching screenshots both need the page’s
cooperation. The preview runs on a separate proxy origin. If you already
installed an earlier copy of the helper, replace it with the current script
to enable images. Earlier versions still provide element details.

To opt in, copy `dispatch-preview.js` (served by Dispatch at
`/dispatch-preview.js`) into the dev app's public folder and include it in the
page with the **trusted controller origin**:

```html
<script
  src="/dispatch-preview.js"
  data-dispatch-origin="https://dispatch.example.com:6767"
></script>
```

The script answers only a top-level parent window whose origin exactly matches
`data-dispatch-origin`, over a private channel that closes when the page
navigates. That origin can read page text, selectors and rendered
regions of the page. Keep the script out of production builds.

### Which origin to trust

The trusted controller origin is the origin of the **Dispatch web page the
user is looking at**, which is the window that frames the preview. Write it
exactly as the browser serializes it: scheme, host and port, with a default port
(`:443` for `https`, `:80` for `http`) left out.

| Dispatch is opened at                                   | `data-dispatch-origin`              |
| ------------------------------------------------------- | ----------------------------------- |
| `https://dispatch.example.com:6767/agents/…`            | `https://dispatch.example.com:6767` |
| `https://dispatch.example.com/` (port 443)              | `https://dispatch.example.com`      |
| `http://192.168.1.20:6767/` (LAN address)               | `http://192.168.1.20:6767`          |
| A Dispatch dev stack's UI at `http://192.168.1.2:5173/` | `http://192.168.1.2:5173`           |

Never trust:

- **the proxy origin** (`<Dispatch host>:<proxy port>`): it is the preview
  itself, and its port changes;
- **the runner's hostname or IP**: the browser never loads a preview from a
  remote runner, so a remote runner needs exactly the same origin as a local
  one;
- **the app's own origin** (`http://localhost:<port>`), or a wildcard.

**Aliases.** Each name Dispatch is reached by (hostname, LAN IP, `localhost`,
a VPN or Tailscale name) and each scheme is a separate origin. One script tag
trusts one origin, so add a tag per alias you use:

```html
<script
  src="/dispatch-preview.js"
  data-dispatch-origin="https://dispatch.example.com:6767"
></script>
<script
  src="/dispatch-preview.js"
  data-dispatch-origin="https://192.168.1.20:6767"
></script>
```

### Dispatch's own web UI in development

Dispatch's Vite app installs the same inspector in development only, from
`VITE_DISPATCH_PREVIEW_ORIGINS` (comma-separated). `bin/dispatch-dev` sets it to
`http://<web host>:<DISPATCH_PORT>`, `http://localhost:<DISPATCH_PORT>` and
`http://127.0.0.1:<DISPATCH_PORT>`; set `DISPATCH_PREVIEW_ORIGINS` to replace
that list, for example with an `https` controller origin, or to an empty value
to turn off element picking and screenshots.
