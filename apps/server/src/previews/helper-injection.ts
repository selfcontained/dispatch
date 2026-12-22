/**
 * Injects Dispatch's preview helper (`dispatch-preview.js`) into HTML
 * documents a preview listener forwards, so Markup's element picking and
 * screenshots work on any dev app without the app opting in.
 *
 * Pure stream/header policy: the forwarder decides when to call it. Only
 * GET navigations that come back as `text/html` are rewritten; every other
 * response streams through untouched. The document is never buffered whole:
 * only the bytes before the insertion point (capped) are held back.
 *
 * The tag is an external, same-origin script served by the listener itself
 * at `HELPER_PATH`, so a CSP allowing `'self'` keeps working and a stricter
 * one blocks only the helper. The app's CSP is never edited.
 */
import { pipeline, Transform, type Readable } from "node:stream";
import zlib from "node:zlib";
import { getHeader, headerTokens, type HeaderList } from "./http1.js";

/** Served by the preview listener itself; never forwarded to the app. */
export const HELPER_PATH = "/__dispatch/preview-helper.js";

/** How much of a document is held back looking for `<head>`. */
const MAX_SCAN_BYTES = 64 * 1024;

type Decoder = () => Transform;

const DECODERS: Partial<Record<string, Decoder>> = {
  gzip: () => zlib.createGunzip(),
  "x-gzip": () => zlib.createGunzip(),
  deflate: () => inflateAny(),
  br: () => zlib.createBrotliDecompress(),
  ...(typeof zlib.createZstdDecompress === "function"
    ? { zstd: () => zlib.createZstdDecompress() }
    : {}),
};

/** Encodings a rewritten navigation may come back in. */
export function decodableEncodings(): string[] {
  return ["gzip", "deflate", "br", "zstd"].filter((name) => name in DECODERS);
}

/**
 * HTTP `deflate` is meant to be zlib-wrapped, but some servers send a raw
 * stream. Pick by the first byte, as browsers do.
 */
function inflateAny(): Transform {
  let inner: Transform | null = null;
  const outer = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!inner) {
        inner =
          (chunk[0] & 0x0f) === 8
            ? zlib.createInflate()
            : zlib.createInflateRaw();
        inner.on("data", (data: Buffer) => outer.push(data));
        inner.on("error", (error) => outer.destroy(error));
      }
      inner.write(chunk, callback);
    },
    flush(callback) {
      if (!inner) return callback();
      inner.once("end", () => callback());
      inner.end();
    },
    destroy(error, callback) {
      inner?.destroy();
      callback(error);
    },
  });
  return outer;
}

/** A GET document navigation (the preview frame or a tab), not a fetch. */
export function isDocumentNavigation(
  method: string,
  headers: HeaderList
): boolean {
  if (method.toUpperCase() !== "GET") return false;
  const mode = getHeader(headers, "sec-fetch-mode")?.toLowerCase();
  const dest = getHeader(headers, "sec-fetch-dest")?.toLowerCase();
  if (mode !== undefined || dest !== undefined)
    return mode === "navigate" && (dest === "document" || dest === "iframe");
  // No Fetch Metadata (plain-HTTP LAN). Browsers still mark navigations with
  // `Upgrade-Insecure-Requests` and lead their Accept with `text/html`;
  // fetch/XHR partial loads (htmx, Turbo, Unpoly) do neither, and their HTML
  // fragments must never get a script tag.
  if (getHeader(headers, "upgrade-insecure-requests")?.trim() !== "1")
    return false;
  if (
    getHeader(headers, "x-requested-with") !== undefined ||
    getHeader(headers, "hx-request") !== undefined
  )
    return false;
  return headerTokens(headers, "accept")[0]?.startsWith("text/html") ?? false;
}

/**
 * Point a navigation's `Accept-Encoding` at encodings the rewrite can decode,
 * so the helper is not skipped for one it cannot read.
 */
export function restrictAcceptEncoding(headers: HeaderList): HeaderList {
  const allowed = new Set(decodableEncodings());
  const out: HeaderList = [];
  let asked: string[] | null = null;
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== "accept-encoding") {
      out.push([name, value]);
      continue;
    }
    asked ??= [];
    asked.push(
      ...value
        .split(",")
        .map((part) => part.trim())
        .filter((part) => allowed.has(part.split(";")[0].trim().toLowerCase()))
    );
  }
  if (asked?.length) out.push(["Accept-Encoding", asked.join(", ")]);
  return out;
}

export type InjectionPlan = { decode: Decoder | null };

/**
 * Whether this upstream response can carry the helper: a `text/html` body the
 * rewrite can read. Null means stream it through untouched.
 */
export function planInjection(response: {
  status: number;
  headers: HeaderList;
}): InjectionPlan | null {
  const { status, headers } = response;
  if (status < 200 || status === 204 || status === 205 || status === 206)
    return null;
  if (status === 304) return null;
  const type = getHeader(headers, "content-type");
  if (!type) return null;
  const [media, ...params] = type.split(";");
  if (media.trim().toLowerCase() !== "text/html") return null;
  // ASCII-compatible charsets only: the tag is written as ASCII bytes.
  const charset = params
    .map((param) => param.trim().toLowerCase())
    .find((param) => param.startsWith("charset="))
    ?.slice("charset=".length)
    .replace(/^"|"$/g, "");
  if (charset && /^utf-(16|32)/.test(charset)) return null;
  if (getHeader(headers, "content-range") !== undefined) return null;
  const disposition = getHeader(headers, "content-disposition");
  if (disposition && /^\s*attachment/i.test(disposition)) return null;
  const encodings = headerTokens(headers, "content-encoding")
    .map((token) => token.toLowerCase())
    .filter((token) => token !== "identity");
  if (encodings.length > 1) return null;
  if (!encodings.length) return { decode: null };
  const decode = DECODERS[encodings[0]];
  return decode ? { decode } : null;
}

/** Response headers once the body is rewritten (decoded, re-framed). */
export function injectedResponseHeaders(headers: HeaderList): HeaderList {
  const dropped = new Set([
    "content-encoding",
    "content-length",
    "etag",
    "content-md5",
    "digest",
    "accept-ranges",
    // The tag carries this preview's current origins: never revalidate it.
    "last-modified",
    "expires",
  ]);
  return headers.filter(([name]) => !dropped.has(name.toLowerCase()));
}

function escapeAttribute(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!
  );
}

/** A serialized `http(s)` origin, nothing else. */
export function isControllerOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

/** The injected tag; `origins` are the Dispatch pages allowed to connect. */
export function helperTag(origins: readonly string[]): string {
  const trusted = origins.filter(isControllerOrigin).join(" ");
  return `<script src="${HELPER_PATH}" data-dispatch-origin="${escapeAttribute(trusted)}" data-dispatch-injected></script>`;
}

const WHITESPACE = /[\t\n\f\r ]/;

/** End of a tag opened at `start` (index after `>`), or -1 if incomplete. */
function tagEnd(text: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return i + 1;
  }
  return -1;
}

/** Whether `text` at `i` opens tag `name`; null when more bytes are needed. */
function opensTag(text: string, i: number, name: string): boolean | null {
  const end = i + 1 + name.length;
  if (text.length <= end) {
    const seen = text.slice(i + 1).toLowerCase();
    return name.startsWith(seen) ? null : false;
  }
  if (text.slice(i + 1, end).toLowerCase() !== name) return false;
  return WHITESPACE.test(text[end]) || text[end] === ">" || text[end] === "/";
}

/**
 * Where the helper tag goes in a document prefix (latin1-decoded bytes):
 * right after `<head …>`, else where head would implicitly open. Skips a
 * BOM, comments, doctype and `<html …>`. Null means more bytes are needed;
 * with `final`, the best position so far is returned instead.
 */
export function findInsertion(text: string, final: boolean): number | null {
  let i = text.startsWith("\xef\xbb\xbf") ? 3 : 0;
  const wait = () => (final ? i : null);
  for (;;) {
    while (i < text.length && WHITESPACE.test(text[i])) i++;
    if (i >= text.length) return wait();
    if (text[i] !== "<") return i;
    if (text.length - i < 4 && "<!--".startsWith(text.slice(i))) return wait();
    if (text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      if (close < 0) return wait();
      i = close + 3;
      continue;
    }
    if (text[i + 1] === "!" || text[i + 1] === "?") {
      const close = text.indexOf(">", i);
      if (close < 0) return wait();
      i = close + 1;
      continue;
    }
    if (i + 1 >= text.length) return wait();
    const html = opensTag(text, i, "html");
    if (html === null) return wait();
    if (html) {
      const end = tagEnd(text, i + 5);
      if (end < 0) return wait();
      i = end;
      continue;
    }
    const head = opensTag(text, i, "head");
    if (head === null) return wait();
    if (head) {
      const end = tagEnd(text, i + 5);
      return end < 0 ? wait() : end;
    }
    return i;
  }
}

/** Insert `tag` into a streamed HTML body, holding back only its prefix. */
export function insertionTransform(tag: string): Transform {
  const tagBytes = Buffer.from(tag, "latin1");
  let pending: Buffer[] = [];
  let size = 0;
  let done = false;
  const place = (self: Transform, final: boolean) => {
    const buffered = Buffer.concat(pending, size);
    pending = [];
    size = 0;
    const text = buffered.toString("latin1");
    // A UTF-16 BOM means the document is not ASCII-compatible: leave it.
    if (/^(\xfe\xff|\xff\xfe)/.test(text)) {
      done = true;
      self.push(buffered);
      return;
    }
    const at = findInsertion(text, final || buffered.length >= MAX_SCAN_BYTES);
    if (at === null) {
      pending = [buffered];
      size = buffered.length;
      return;
    }
    done = true;
    self.push(buffered.subarray(0, at));
    self.push(tagBytes);
    self.push(buffered.subarray(at));
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (done) return callback(null, chunk);
      pending.push(chunk);
      size += chunk.length;
      place(this, false);
      callback();
    },
    flush(callback) {
      if (!done) place(this, true);
      callback();
    },
  });
}

/** The rewritten body: decoded when needed, with the tag inserted. */
export function injectHelper(
  body: Readable,
  plan: InjectionPlan,
  tag: string
): Readable {
  const insert = insertionTransform(tag);
  const onDone = (error: Error | null) => {
    if (error && !insert.destroyed) insert.destroy(error);
  };
  if (plan.decode) pipeline(body, plan.decode(), insert, onDone);
  else pipeline(body, insert, onDone);
  return insert;
}
