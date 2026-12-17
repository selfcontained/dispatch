/**
 * Pure request/response policy for preview proxy listeners: raw Host checks,
 * Fetch Metadata + Origin policy, cookie and hop-by-hop stripping, and the
 * Host/Origin/Referer/Location rewrites between the browser-facing
 * `proxyOrigin` and the target as the runner dials it.
 *
 * Nothing here touches sockets; every function takes headers in and returns a
 * decision or a new header list.
 */
import { isIP } from "node:net";
import {
  getHeader,
  headerTokens,
  headerValues,
  type HeaderList,
} from "./http1.js";

export interface PreviewTarget {
  /** IP address or host name the runner dials, e.g. `127.0.0.1` or `::1`. */
  host: string;
  port: number;
}

export type PolicyDecision =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 421; reason: string };

/**
 * `host:port`, bracketing IPv6 literals. An IPv6 zone (`fe80::1%eth0`) only
 * picks the runner's interface for the dial, so it never goes into an HTTP
 * authority, where it is not valid.
 */
export function formatAuthority(host: string, port: number): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return isIP(bare) === 6
    ? `[${bare.replace(/%.*$/, "")}]:${port}`
    : `${bare}:${port}`;
}

export function targetOrigin(target: PreviewTarget): string {
  return `http://${formatAuthority(target.host, target.port)}`;
}

/** Canonical (WHATWG) hostname for comparisons: lowercase, IPv6 bracketed. */
export function canonicalHostname(host: string): string | null {
  const trimmed = host.trim().replace(/\.$/, "");
  if (!trimmed) return null;
  const bare = trimmed.replace(/^\[|\]$/g, "");
  const literal = isIP(bare) === 6 ? `[${bare}]` : trimmed;
  try {
    const url = new URL(`http://${literal}/`);
    return url.hostname;
  } catch {
    return null;
  }
}

export type HostCheck =
  | {
      ok: true;
      /** Canonical `host:port` the browser addressed; use it for `proxyOrigin`. */
      authority: string;
      hostname: string;
    }
  | { ok: false; status: 400 | 403 | 421; reason: string };

/** The canonical form of each name; a set is taken as already canonical. */
export function canonicalHostnames(
  names: readonly string[] | ReadonlySet<string>
): ReadonlySet<string> {
  if (!Array.isArray(names)) return names as ReadonlySet<string>;
  return new Set(
    names
      .map((name) => canonicalHostname(name))
      .filter((name): name is string => Boolean(name))
  );
}

/**
 * Validate the raw `Host` header of a request reaching a preview listener.
 * The port must be the listener's bound port (421 otherwise) and the hostname
 * one of the configured Dispatch names/IPs (403 otherwise — DNS rebinding).
 */
export function validateListenerHost(
  rawHost: string | string[] | undefined,
  input: {
    port: number;
    /** Names to canonicalize, or a set of already canonical ones. */
    allowedHostnames: readonly string[] | ReadonlySet<string>;
    scheme?: "http" | "https";
  }
): HostCheck {
  const values = Array.isArray(rawHost)
    ? rawHost
    : rawHost === undefined
      ? []
      : [rawHost];
  if (values.length !== 1)
    return { ok: false, status: 400, reason: "host_missing_or_repeated" };
  const value = values[0].trim();
  if (!value || !/^[A-Za-z0-9.\-:[\]]+$/.test(value))
    return { ok: false, status: 400, reason: "host_malformed" };
  let url: URL;
  try {
    url = new URL(`${input.scheme ?? "http"}://${value}/`);
  } catch {
    return { ok: false, status: 400, reason: "host_malformed" };
  }
  if (url.username || url.password || url.pathname !== "/")
    return { ok: false, status: 400, reason: "host_malformed" };
  const port = url.port
    ? Number(url.port)
    : (input.scheme ?? "http") === "https"
      ? 443
      : 80;
  if (port !== input.port)
    return { ok: false, status: 421, reason: "host_port_mismatch" };
  const hostname = url.hostname.replace(/\.$/, "");
  const allowed = canonicalHostnames(input.allowedHostnames);
  if (!allowed.has(hostname))
    return { ok: false, status: 403, reason: "host_not_allowed" };
  return { ok: true, hostname, authority: `${hostname}:${port}` };
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);
const NAVIGATION_DESTINATIONS = new Set(["iframe", "document"]);

/**
 * Fetch Metadata + Origin policy (CSRF / cross-site read protection).
 *
 * With `Sec-Fetch-*` (HTTPS and loopback origins): safe reads pass when
 * same-origin or a top-level/iframe navigation; writes and WebSocket upgrades
 * need `Origin === proxyOrigin` and `Sec-Fetch-Site: same-origin`.
 * Without it (plain-HTTP LAN dev): safe reads pass unless a foreign `Origin`
 * is present; writes and upgrades need `Origin === proxyOrigin`.
 */
export function checkFetchPolicy(input: {
  method: string;
  headers: HeaderList;
  proxyOrigin: string;
  webSocket?: boolean;
}): PolicyDecision {
  const method = input.method.toUpperCase();
  const origins = headerValues(input.headers, "origin");
  if (origins.length > 1)
    return { ok: false, status: 403, reason: "origin_repeated" };
  const origin = origins[0];
  const site = getHeader(input.headers, "sec-fetch-site")?.toLowerCase();
  const mode = getHeader(input.headers, "sec-fetch-mode")?.toLowerCase();
  const dest = getHeader(input.headers, "sec-fetch-dest")?.toLowerCase();
  const hasMetadata =
    site !== undefined || mode !== undefined || dest !== undefined;
  const originMatches = origin === input.proxyOrigin;

  if (input.webSocket || !SAFE_METHODS.has(method)) {
    if (!originMatches)
      return { ok: false, status: 403, reason: "origin_mismatch" };
    if (hasMetadata && site !== "same-origin")
      return { ok: false, status: 403, reason: "cross_site_write" };
    return { ok: true };
  }
  if (hasMetadata) {
    if (site === "same-origin") {
      if (origin !== undefined && !originMatches)
        return { ok: false, status: 403, reason: "origin_mismatch" };
      return { ok: true };
    }
    if (mode === "navigate" && dest && NAVIGATION_DESTINATIONS.has(dest))
      return { ok: true };
    return { ok: false, status: 403, reason: "cross_site_read" };
  }
  if (origin !== undefined && !originMatches)
    return { ok: false, status: 403, reason: "origin_mismatch" };
  return { ok: true };
}

/** Preview ports never install service workers (they would outlive the preview). */
export function checkServiceWorker(headers: HeaderList): PolicyDecision {
  const serviceWorker = getHeader(headers, "service-worker")?.toLowerCase();
  const dest = getHeader(headers, "sec-fetch-dest")?.toLowerCase();
  if (serviceWorker === "script" || dest === "serviceworker")
    return { ok: false, status: 403, reason: "service_worker" };
  return { ok: true };
}

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
];

/** Headers the framing layer recomputes; never copied across. */
const FRAMING = ["content-length", "expect"];

const WEBSOCKET_HANDSHAKE = new Set([
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
  "sec-websocket-accept",
]);

function connectionListed(headers: HeaderList): Set<string> {
  return new Set(headerTokens(headers, "connection"));
}

function isSpoofableForwarding(name: string): boolean {
  return (
    name === "forwarded" ||
    name.startsWith("x-forwarded-") ||
    name === "x-real-ip" ||
    name === "via"
  );
}

/** Replace a `proxyOrigin` prefix of an absolute URL; null when it doesn't match. */
function rebaseUrl(value: string, from: string, to: string): string | null {
  if (value === from) return to;
  if (value.startsWith(`${from}/`) || value.startsWith(`${from}?`))
    return `${to}${value.slice(from.length)}`;
  return null;
}

/**
 * Headers forwarded to the runner-side target. Cookies, hop-by-hop and
 * client-supplied forwarding headers are dropped; Host is the target; Origin
 * and Referer naming the proxy are rebased onto the target, foreign Referers
 * are dropped. WebSocket handshake headers survive, but `Upgrade` and
 * `Connection` are owned by the stream client.
 */
export function buildUpstreamRequestHeaders(
  headers: HeaderList,
  input: { target: PreviewTarget; proxyOrigin: string; webSocket?: boolean }
): HeaderList {
  const listed = connectionListed(headers);
  const upstreamOrigin = targetOrigin(input.target);
  const out: HeaderList = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower) || FRAMING.includes(lower)) continue;
    if (lower === "host" || lower === "cookie" || lower === "cookie2") continue;
    if (isSpoofableForwarding(lower)) continue;
    if (lower.startsWith("proxy-")) continue;
    if (
      listed.has(lower) &&
      !(input.webSocket && WEBSOCKET_HANDSHAKE.has(lower))
    )
      continue;
    if (!input.webSocket && WEBSOCKET_HANDSHAKE.has(lower)) continue;
    if (lower === "origin") {
      out.push([name, value === input.proxyOrigin ? upstreamOrigin : value]);
      continue;
    }
    if (lower === "referer") {
      const rebased = rebaseUrl(value, input.proxyOrigin, upstreamOrigin);
      if (rebased !== null) out.push([name, rebased]);
      continue;
    }
    out.push([name, value]);
  }
  out.unshift(["Host", formatAuthority(input.target.host, input.target.port)]);
  return out;
}

const RESPONSE_DROP = new Set([
  "set-cookie",
  "set-cookie2",
  "clear-site-data",
  "strict-transport-security",
  "public-key-pins",
  "public-key-pins-report-only",
  "alt-svc",
  "cache-control",
]);

function targetAliases(target: PreviewTarget): string[] {
  const host = target.host.replace(/^\[|\]$/g, "");
  const aliases = [targetOrigin(target)];
  if (host === "127.0.0.1" || host === "::1")
    aliases.push(`http://localhost:${target.port}`);
  return aliases;
}

/**
 * Headers returned to the browser. Cookies, `Clear-Site-Data`, HSTS and
 * hop-by-hop headers never cross; CORS grants for anything but `proxyOrigin`
 * are removed; same-target redirects are rebased onto `proxyOrigin`;
 * `Cache-Control: no-store` is forced. Framing policies (`X-Frame-Options`,
 * CSP `frame-ancestors`) pass through untouched.
 */
export function buildDownstreamResponseHeaders(
  headers: HeaderList,
  input: { target: PreviewTarget; proxyOrigin: string; webSocket?: boolean }
): HeaderList {
  const listed = connectionListed(headers);
  const allowOrigin = headerValues(headers, "access-control-allow-origin");
  const corsAllowed =
    allowOrigin.length === 1 && allowOrigin[0] === input.proxyOrigin;
  const out: HeaderList = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower) || lower === "content-length") continue;
    if (RESPONSE_DROP.has(lower)) continue;
    if (lower.startsWith("proxy-")) continue;
    if (
      listed.has(lower) &&
      !(input.webSocket && WEBSOCKET_HANDSHAKE.has(lower))
    )
      continue;
    if (
      !corsAllowed &&
      (lower === "access-control-allow-origin" ||
        lower === "access-control-allow-credentials")
    )
      continue;
    if (lower === "location") {
      let rewritten = value;
      for (const alias of targetAliases(input.target)) {
        const rebased = rebaseUrl(value, alias, input.proxyOrigin);
        if (rebased !== null) {
          rewritten = rebased;
          break;
        }
      }
      out.push([name, rewritten]);
      continue;
    }
    out.push([name, value]);
  }
  out.push(["Cache-Control", "no-store"]);
  return out;
}

/** `410 Gone` served briefly by a closed preview's still-bound port. */
export function tombstoneResponse(): {
  status: 410;
  headers: HeaderList;
  body: Buffer;
} {
  return {
    status: 410,
    headers: [
      // Never "cookies": cookies are host-wide, not per preview port.
      ["Clear-Site-Data", '"cache", "storage"'],
      ["Cache-Control", "no-store"],
      ["Content-Type", "text/plain; charset=utf-8"],
    ],
    body: Buffer.from("Preview closed\n"),
  };
}
