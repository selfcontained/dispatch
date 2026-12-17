/**
 * Stream-only upstream HTTP/1.1 + WebSocket client for preview targets.
 *
 * Every byte travels over a `Duplex` returned by the injected `connectStream`
 * (the runner tunnel in production). This module never names a host or port,
 * never uses `http.request`/`http.Agent`, and never dials a socket itself, so
 * a refused or failed tunnel can never fall back to a direct connection.
 *
 * Framing is strict (see `http1.ts`) and connection reuse is conservative:
 * only a cleanly completed, length- or chunk-delimited HTTP/1.1 exchange with
 * no `Connection: close`, no abort and no stray bytes returns its stream to
 * the keep-alive pool. SSE streams and upgrades are never pooled.
 */
import type { Duplex, Readable } from "node:stream";
import {
  bodyFraming,
  ByteReader,
  chunkFrame,
  generatorReadable,
  getHeader,
  hasHeaderToken,
  headerValues,
  HttpFramingError,
  isToken,
  isValidFieldValue,
  LAST_CHUNK,
  parseHeaderLines,
  serializeHead,
  withoutHeaders,
  writeAndDrain,
  type BodyFraming,
  type HeaderList,
} from "./http1.js";

export interface StreamLease {
  pid: number;
  startTime: string;
}

export type ConnectStream = (
  signal?: AbortSignal
) => Promise<{ stream: Duplex; lease: StreamLease }>;

export class StreamHttpError extends Error {
  constructor(
    message: string,
    /** Status the proxy should answer the browser with. */
    readonly status: number,
    readonly code: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "StreamHttpError";
  }
}

export interface StreamHttpClientOptions {
  connectStream: ConnectStream;
  /** Keep-alive HTTP streams (busy + idle), clamped to 1–8. Default 6. */
  maxHttpStreams?: number;
  /** Concurrent SSE streams. Default 4. */
  maxSseStreams?: number;
  /** Concurrent WebSocket upgrades. Default 8. */
  maxWebSockets?: number;
  /** Optional cap across all three kinds; idle HTTP streams are reclaimed first. */
  maxTotalStreams?: number;
  /** Idle keep-alive streams are closed after this long. Default 15s. */
  idleTimeoutMs?: number;
  /** Longest wait for a free slot before answering 503. Default 10s. */
  queueTimeoutMs?: number;
  /** Longest wait for `connectStream`. Default 15s. */
  connectTimeoutMs?: number;
  /** Longest wait for response headers. Default 60s (dev servers compile on demand). */
  headersTimeoutMs?: number;
  maxHeaderBytes?: number;
}

export interface UpstreamRequest {
  method: string;
  /** Origin-form request target (`/path?query`). */
  target: string;
  /** Must carry exactly one Host; Connection/Upgrade/TE/CL are owned here. */
  headers: HeaderList;
  body?: Buffer | Readable | null;
  /** Byte length of a Readable body; null/undefined streams it chunked. */
  bodyLength?: number | null;
}

export interface UpstreamResponse {
  status: number;
  statusText: string;
  headers: HeaderList;
  /** Decoded body bytes; destroy it to abort (the stream is then discarded). */
  body: Readable;
  /** Exact decoded length when the upstream declared one. */
  bodyLength: number | null;
  sse: boolean;
  lease: StreamLease;
}

export interface UpstreamUpgrade {
  status: 101;
  statusText: string;
  headers: HeaderList;
  /** Raw upgraded stream, paused; owned by the caller from here on. */
  stream: Duplex;
  /** Bytes the upstream sent right after the 101 head. */
  head: Buffer;
  lease: StreamLease;
}

type Kind = "http" | "sse" | "ws";

interface Connection {
  id: number;
  stream: Duplex;
  lease: StreamLease;
  reader: ByteReader;
  kind: Kind;
  idleTimer: NodeJS.Timeout | null;
  closed: boolean;
  released: boolean;
}

interface Waiter {
  kind: Kind;
  resolve: (conn: Connection | "connect") => void;
  reject: (error: Error) => void;
}

const BODYLESS_METHODS = new Set(["GET", "HEAD", "DELETE", "OPTIONS", "TRACE"]);

const MANAGED_REQUEST_HEADERS = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "upgrade",
  "te",
  "trailer",
  "proxy-connection",
];

function abortError(signal: AbortSignal | undefined): StreamHttpError {
  const reason = signal?.reason;
  return new StreamHttpError(
    reason instanceof Error ? reason.message : "Request aborted",
    499,
    "aborted"
  );
}

function asFramingError(error: unknown, fallback: number): StreamHttpError {
  if (error instanceof StreamHttpError) return error;
  if (error instanceof HttpFramingError)
    return new StreamHttpError(error.message, error.status, error.code, {
      cause: error,
    });
  return new StreamHttpError(
    error instanceof Error ? error.message : String(error),
    fallback,
    "upstream_error",
    { cause: error }
  );
}

/** Reject requests the proxy must never forward, before using a stream. */
export function validateUpstreamRequest(
  req: Pick<UpstreamRequest, "method" | "target" | "headers">,
  input: { webSocket: boolean }
): void {
  const method = req.method;
  if (!isToken(method) || method !== method.toUpperCase())
    throw new StreamHttpError("Invalid method", 400, "method");
  if (method === "CONNECT")
    throw new StreamHttpError("CONNECT is not proxied", 400, "connect");
  if (
    !req.target.startsWith("/") ||
    req.target.startsWith("//") ||
    /[\s\x00-\x1f\x7f#]/.test(req.target)
  )
    throw new StreamHttpError(
      "Only origin-form targets are proxied",
      400,
      "target"
    );
  if (headerValues(req.headers, "host").length !== 1)
    throw new StreamHttpError("Exactly one Host required", 400, "host");
  for (const [name, value] of req.headers)
    if (!isToken(name) || !isValidFieldValue(value))
      throw new StreamHttpError(`Invalid header ${name}`, 400, "headers");
  const upgrade = headerValues(req.headers, "upgrade");
  if (input.webSocket) {
    if (method !== "GET")
      throw new StreamHttpError(
        "WebSocket upgrade must be GET",
        400,
        "upgrade"
      );
    // The client writes `Upgrade: websocket` itself; anything else is refused.
    if (upgrade.length && !hasHeaderToken(req.headers, "upgrade", "websocket"))
      throw new StreamHttpError("Only WebSocket upgrades", 400, "upgrade");
    if (
      headerValues(req.headers, "sec-websocket-key").length !== 1 ||
      getHeader(req.headers, "sec-websocket-version") !== "13"
    )
      throw new StreamHttpError("Invalid WebSocket handshake", 400, "upgrade");
  } else if (upgrade.length) {
    throw new StreamHttpError("Only WebSocket upgrades", 400, "upgrade");
  }
}

function parseStatusLine(line: string): {
  minor: number;
  status: number;
  statusText: string;
} {
  const match = /^HTTP\/1\.([01]) (\d{3})(?: ([\t\x20-\x7e\x80-\xff]*))?$/.exec(
    line
  );
  if (!match)
    throw new StreamHttpError("Malformed status line", 502, "status_line");
  return {
    minor: Number(match[1]),
    status: Number(match[2]),
    statusText: match[3] ?? "",
  };
}

interface ParsedHead {
  minor: number;
  status: number;
  statusText: string;
  headers: HeaderList;
}

export class StreamHttpClient {
  private readonly connectStream: ConnectStream;
  private readonly limits: Record<Kind, number>;
  private readonly maxTotal: number;
  private readonly idleTimeoutMs: number;
  private readonly queueTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly headersTimeoutMs: number;
  private readonly maxHeaderBytes: number;
  private readonly counts: Record<Kind, number> = { http: 0, sse: 0, ws: 0 };
  private readonly idle: Connection[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly connections = new Set<Connection>();
  private nextId = 1;
  private closed = false;
  /** Streams opened through `connectStream` over the client's lifetime. */
  connects = 0;
  /** Requests served over a reused keep-alive stream. */
  reuses = 0;

  constructor(options: StreamHttpClientOptions) {
    this.connectStream = options.connectStream;
    this.limits = {
      http: Math.min(8, Math.max(1, options.maxHttpStreams ?? 6)),
      sse: Math.max(1, options.maxSseStreams ?? 4),
      ws: Math.max(1, options.maxWebSockets ?? 8),
    };
    this.maxTotal = options.maxTotalStreams ?? Number.POSITIVE_INFINITY;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 15_000;
    this.queueTimeoutMs = options.queueTimeoutMs ?? 10_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.headersTimeoutMs = options.headersTimeoutMs ?? 60_000;
    this.maxHeaderBytes = options.maxHeaderBytes ?? 64 * 1024;
  }

  stats() {
    return {
      http: this.counts.http,
      idle: this.idle.length,
      sse: this.counts.sse,
      ws: this.counts.ws,
      waiting: this.waiters.length,
      connects: this.connects,
      reuses: this.reuses,
    };
  }

  /** Destroy every stream and fail queued requests. */
  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.reject(new StreamHttpError("Client closed", 503, "closed"));
    for (const conn of [...this.connections]) this.destroy(conn);
  }

  async request(
    req: UpstreamRequest,
    signal?: AbortSignal
  ): Promise<UpstreamResponse> {
    validateUpstreamRequest(req, { webSocket: false });
    const kind: Kind = /\btext\/event-stream\b/i.test(
      getHeader(req.headers, "accept") ?? ""
    )
      ? "sse"
      : "http";
    const conn = await this.acquire(kind, signal);
    const reused = conn.kind === "http" && conn.released;
    conn.released = false;
    if (reused) this.reuses++;
    const onAbort = () => this.destroy(conn);
    if (signal?.aborted) {
      onAbort();
      throw abortError(signal);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const detachAbort = () => signal?.removeEventListener("abort", onAbort);

    const requestHeaders = withoutHeaders(req.headers, MANAGED_REQUEST_HEADERS);
    const body = req.body ?? null;
    let framing: "none" | "length" | "chunked" = "none";
    if (Buffer.isBuffer(body)) {
      if (body.length || !["GET", "HEAD"].includes(req.method)) {
        framing = "length";
        requestHeaders.push(["Content-Length", String(body.length)]);
      }
    } else if (!body) {
      // RFC 9110 §8.6: a body-bearing method with no content still says so;
      // strict upstreams answer 411 otherwise.
      if (!BODYLESS_METHODS.has(req.method)) {
        framing = "length";
        requestHeaders.push(["Content-Length", "0"]);
      }
    } else {
      if (typeof req.bodyLength === "number") {
        framing = "length";
        requestHeaders.push(["Content-Length", String(req.bodyLength)]);
      } else {
        framing = "chunked";
        requestHeaders.push(["Transfer-Encoding", "chunked"]);
      }
    }
    if (kind === "sse") requestHeaders.push(["Connection", "close"]);

    let requestDone = false;
    let requestFailed = false;
    const send = async () => {
      await writeAndDrain(
        conn.stream,
        serializeHead(`${req.method} ${req.target} HTTP/1.1`, requestHeaders)
      );
      if (Buffer.isBuffer(body)) {
        if (body.length) await writeAndDrain(conn.stream, body);
      } else if (body) {
        let sent = 0;
        for await (const chunk of body as AsyncIterable<Buffer | string>) {
          const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          if (!bytes.length) continue;
          sent += bytes.length;
          if (framing === "length" && sent > (req.bodyLength ?? 0))
            throw new StreamHttpError("Body longer than declared", 400, "body");
          await writeAndDrain(
            conn.stream,
            framing === "chunked" ? chunkFrame(bytes) : bytes
          );
        }
        if (framing === "length" && sent !== req.bodyLength)
          throw new StreamHttpError("Body shorter than declared", 400, "body");
        if (framing === "chunked") await writeAndDrain(conn.stream, LAST_CHUNK);
      }
      requestDone = true;
    };
    const sending = send().catch((error: unknown) => {
      requestFailed = true;
      // A failed request body leaves the stream mid-message: discard it.
      this.destroy(conn);
      throw error;
    });
    sending.catch(() => {});

    let head: ParsedHead;
    try {
      head = await this.readResponseHead(conn);
    } catch (error) {
      detachAbort();
      this.destroy(conn);
      if (signal?.aborted) throw abortError(signal);
      if (requestFailed) {
        const sendError = await sending.catch((e: unknown) => e);
        if (sendError instanceof StreamHttpError && sendError.status === 400)
          throw sendError;
      }
      throw asFramingError(error, 502);
    }
    if (head.status === 101) {
      detachAbort();
      this.destroy(conn);
      throw new StreamHttpError(
        "Unexpected upgrade",
        502,
        "unexpected_upgrade"
      );
    }

    let framingInfo: BodyFraming;
    let declared: BodyFraming;
    try {
      // Validate declared framing even when the message has no body.
      declared = bodyFraming(head.headers, 502, "close");
      framingInfo =
        req.method === "HEAD" || head.status === 204 || head.status === 304
          ? { kind: "none" }
          : declared;
    } catch (error) {
      detachAbort();
      this.destroy(conn);
      throw asFramingError(error, 502);
    }

    const sse = /^\s*text\/event-stream\b/i.test(
      getHeader(head.headers, "content-type") ?? ""
    );
    if (sse && conn.kind === "http") {
      // An event stream arriving on a keep-alive slot moves to the SSE quota.
      if (this.counts.sse >= this.limits.sse) {
        detachAbort();
        this.destroy(conn);
        throw new StreamHttpError("Too many event streams", 503, "sse_quota");
      }
      this.counts.http--;
      this.counts.sse++;
      conn.kind = "sse";
      this.pump();
    }

    const closeRequested =
      head.minor === 0 ||
      hasHeaderToken(head.headers, "connection", "close") ||
      hasHeaderToken(req.headers, "connection", "close");
    const reusable =
      conn.kind === "http" && !closeRequested && framingInfo.kind !== "close";

    const bodyStream = generatorReadable(
      conn.reader.body(framingInfo, 502),
      ({ complete }) => {
        if (!complete) {
          detachAbort();
          this.destroy(conn);
          return;
        }
        // Wait for the request body too; a response that beats its request
        // leaves the stream mid-message. Keep the abort hook until then so a
        // caller abort mid-upload still discards the stream.
        if (requestDone) {
          detachAbort();
          this.release(conn, reusable);
        } else if (requestFailed) {
          detachAbort();
          this.destroy(conn);
        } else
          sending.then(
            () => {
              detachAbort();
              this.release(conn, reusable && !signal?.aborted);
            },
            () => {
              detachAbort();
              this.destroy(conn);
            }
          );
      }
    );
    return {
      status: head.status,
      statusText: head.statusText,
      headers: head.headers,
      body: bodyStream,
      // A HEAD response reports the length a GET would have had, if declared.
      bodyLength:
        req.method === "HEAD"
          ? declared.kind === "length"
            ? declared.length
            : null
          : framingInfo.kind === "length"
            ? framingInfo.length
            : framingInfo.kind === "none"
              ? 0
              : null,
      sse,
      lease: conn.lease,
    };
  }

  /**
   * Open a dedicated stream and perform a WebSocket handshake. A 101 returns
   * the raw upgraded stream; any other status returns a normal response
   * whose stream is discarded once read.
   */
  async upgradeWebSocket(
    req: Omit<UpstreamRequest, "method" | "body" | "bodyLength">,
    signal?: AbortSignal
  ): Promise<UpstreamUpgrade | UpstreamResponse> {
    const request = { ...req, method: "GET" };
    validateUpstreamRequest(request, { webSocket: true });
    const conn = await this.acquire("ws", signal);
    const onAbort = () => this.destroy(conn);
    if (signal?.aborted) {
      onAbort();
      throw abortError(signal);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const headers = withoutHeaders(req.headers, MANAGED_REQUEST_HEADERS);
    headers.push(["Connection", "Upgrade"], ["Upgrade", "websocket"]);
    let head: ParsedHead;
    try {
      await writeAndDrain(
        conn.stream,
        serializeHead(`GET ${req.target} HTTP/1.1`, headers)
      );
      head = await this.readResponseHead(conn);
    } catch (error) {
      signal?.removeEventListener("abort", onAbort);
      this.destroy(conn);
      if (signal?.aborted) throw abortError(signal);
      throw asFramingError(error, 502);
    }
    if (head.status === 101) {
      signal?.removeEventListener("abort", onAbort);
      if (
        !hasHeaderToken(head.headers, "upgrade", "websocket") ||
        !hasHeaderToken(head.headers, "connection", "upgrade")
      ) {
        this.destroy(conn);
        throw new StreamHttpError("Upgrade is not WebSocket", 502, "upgrade");
      }
      const rest = conn.reader.detach();
      // The caller owns the raw stream now; the slot frees when it closes.
      return {
        status: 101,
        statusText: head.statusText,
        headers: head.headers,
        stream: conn.stream,
        head: rest,
        lease: conn.lease,
      };
    }
    let framing: BodyFraming;
    try {
      const declared = bodyFraming(head.headers, 502, "close");
      // 204 and 304 never carry a body, whatever Content-Length says.
      framing =
        head.status === 204 || head.status === 304
          ? { kind: "none" }
          : declared;
    } catch (error) {
      signal?.removeEventListener("abort", onAbort);
      this.destroy(conn);
      throw asFramingError(error, 502);
    }
    // The rejection body owns the stream: the abort hook stays attached until
    // it settles so an aborted or abandoned rejection still frees the slot.
    const body = generatorReadable(conn.reader.body(framing, 502), () => {
      signal?.removeEventListener("abort", onAbort);
      this.destroy(conn);
    });
    return {
      status: head.status,
      statusText: head.statusText,
      headers: head.headers,
      body,
      bodyLength:
        framing.kind === "length"
          ? framing.length
          : framing.kind === "none"
            ? 0
            : null,
      sse: false,
      lease: conn.lease,
    };
  }

  private async readResponseHead(conn: Connection): Promise<ParsedHead> {
    const deadline = Date.now() + this.headersTimeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new StreamHttpError("Upstream headers timeout", 504, "timeout");
      let raw: string | null;
      try {
        raw = await conn.reader.readHead({
          maxBytes: this.maxHeaderBytes,
          status: 502,
          timeoutMs: remaining,
          firstByteTimeoutMs: remaining,
        });
      } catch (error) {
        if (error instanceof HttpFramingError && error.code === "head_timeout")
          throw new StreamHttpError("Upstream headers timeout", 504, "timeout");
        if (error instanceof HttpFramingError && error.status === 431)
          throw new StreamHttpError("Upstream head too large", 502, "head");
        throw error;
      }
      if (raw === null)
        throw new StreamHttpError(
          "Upstream closed before responding",
          502,
          "upstream_closed"
        );
      const [statusLine, ...lines] = raw.split("\r\n");
      const parsed = parseStatusLine(statusLine);
      const headers = parseHeaderLines(lines, 502);
      // Interim responses (100 Continue, 103 Early Hints) are dropped.
      if (parsed.status >= 100 && parsed.status < 200 && parsed.status !== 101)
        continue;
      return { ...parsed, headers };
    }
  }

  private total(): number {
    return this.counts.http + this.counts.sse + this.counts.ws;
  }

  /** Non-blocking: an idle stream, permission to connect, or nothing. */
  private tryAcquire(kind: Kind): Connection | "connect" | null {
    if (kind === "http") {
      while (this.idle.length) {
        const conn = this.idle.pop()!;
        if (conn.idleTimer) clearTimeout(conn.idleTimer);
        conn.idleTimer = null;
        conn.reader.setIdle(null);
        if (conn.closed || conn.stream.destroyed) {
          this.destroy(conn);
          continue;
        }
        return conn;
      }
    }
    if (this.counts[kind] >= this.limits[kind]) return null;
    if (this.total() >= this.maxTotal) {
      // Reclaim the oldest idle keep-alive stream before queueing.
      const victim = this.idle.shift();
      if (!victim) return null;
      this.destroy(victim);
    }
    this.counts[kind]++;
    return "connect";
  }

  private async acquire(
    kind: Kind,
    signal: AbortSignal | undefined
  ): Promise<Connection> {
    if (this.closed) throw new StreamHttpError("Client closed", 503, "closed");
    if (signal?.aborted) throw abortError(signal);
    let slot = this.waiters.length ? null : this.tryAcquire(kind);
    if (!slot) slot = await this.enqueue(kind, signal);
    if (slot !== "connect") return slot;
    return this.open(kind, signal);
  }

  private enqueue(
    kind: Kind,
    signal: AbortSignal | undefined
  ): Promise<Connection | "connect"> {
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const waiter: Waiter = {
        kind,
        resolve: (value) => {
          finish();
          resolve(value);
        },
        reject: (error) => {
          finish();
          reject(error);
        },
      };
      const onAbort = () => waiter.reject(abortError(signal));
      const timer = setTimeout(
        () =>
          waiter.reject(
            new StreamHttpError(
              `No ${kind} stream available`,
              503,
              `${kind}_quota`
            )
          ),
        this.queueTimeoutMs
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      this.pump();
    });
  }

  private pumping = false;

  /** Hand freed capacity to queued requests in FIFO order. */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const waiter of [...this.waiters]) {
        if (!this.waiters.includes(waiter)) continue;
        const slot = this.tryAcquire(waiter.kind);
        if (slot) waiter.resolve(slot);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async open(
    kind: Kind,
    signal: AbortSignal | undefined
  ): Promise<Connection> {
    // The connect signal is scoped to the dial only. A runner stream binds the
    // signal it was opened with to its whole lifetime, so neither the connect
    // timeout nor this request's signal may reach it once the dial settles:
    // a pooled stream outlives the request that opened it, and WebSockets and
    // SSE outlive any connect deadline.
    const dial = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      dial.abort(new Error("Preview tunnel timed out"));
    }, this.connectTimeoutMs);
    const forwardAbort = () => dial.abort(signal?.reason);
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    let opened: { stream: Duplex; lease: StreamLease };
    try {
      opened = await this.connectStream(dial.signal);
    } catch (error) {
      this.counts[kind]--;
      this.pump();
      if (signal?.aborted) throw abortError(signal);
      throw new StreamHttpError(
        timedOut ? "Preview tunnel timed out" : "Preview tunnel refused",
        timedOut ? 504 : 502,
        "connect_failed",
        { cause: error }
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forwardAbort);
    }
    this.connects++;
    const conn: Connection = {
      id: this.nextId++,
      stream: opened.stream,
      lease: opened.lease,
      reader: new ByteReader(opened.stream),
      kind,
      idleTimer: null,
      closed: false,
      released: false,
    };
    this.connections.add(conn);
    opened.stream.on("error", () => {});
    opened.stream.once("close", () => this.destroy(conn));
    if (this.closed || signal?.aborted || opened.stream.destroyed) {
      this.destroy(conn);
      throw this.closed
        ? new StreamHttpError("Client closed", 503, "closed")
        : signal?.aborted
          ? abortError(signal)
          : new StreamHttpError("Preview tunnel closed", 502, "connect_failed");
    }
    return conn;
  }

  private release(conn: Connection, reusable: boolean): void {
    if (conn.closed) return;
    if (
      !reusable ||
      this.closed ||
      conn.kind !== "http" ||
      conn.reader.buffered > 0 ||
      conn.reader.ended ||
      conn.stream.destroyed
    ) {
      this.destroy(conn);
      return;
    }
    conn.released = true;
    const waiter = this.waiters.find((w) => w.kind === "http");
    if (waiter) {
      waiter.resolve(conn);
      return;
    }
    this.idle.push(conn);
    conn.idleTimer = setTimeout(() => this.destroy(conn), this.idleTimeoutMs);
    conn.idleTimer.unref?.();
    // Any byte or EOF while idle means the stream is no longer trustworthy.
    conn.reader.setIdle(() => this.destroy(conn));
    this.pump();
  }

  private destroy(conn: Connection): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    const index = this.idle.indexOf(conn);
    if (index >= 0) this.idle.splice(index, 1);
    this.connections.delete(conn);
    this.counts[conn.kind]--;
    conn.stream.destroy();
    this.pump();
  }
}
