/**
 * Minimal, strict HTTP/1.1 framing shared by the preview browser listener and
 * the stream-only upstream client.
 *
 * Both sides speak HTTP/1.1 directly over a `Duplex` instead of using
 * `node:http`: Bun's `http.Agent` ignores `createConnection`, its
 * `https.createServer` upgrade path drops writes, and Node's agent crashes
 * pooling a plain `Duplex`. Owning the framing keeps behaviour identical on
 * Node, Bun and compiled Bun, and lets us reject ambiguous framing that a
 * lenient parser would let through (request smuggling, desync).
 */
import { Readable, type Duplex } from "node:stream";

/** Ordered raw header pairs; names keep their original case. */
export type HeaderList = Array<[name: string, value: string]>;

/** Empty lines tolerated before a request line. */
const MAX_LEADING_CRLF = 2;

export class HttpFramingError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code = "framing"
  ) {
    super(message);
    this.name = "HttpFramingError";
  }
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Field values: visible ASCII, obs-text, SP and HTAB. No CR, LF, NUL or other CTLs.
const FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

export function isToken(value: string): boolean {
  return TOKEN.test(value);
}

export function isValidFieldValue(value: string): boolean {
  return FIELD_VALUE.test(value);
}

export function headerValues(headers: HeaderList, name: string): string[] {
  const lower = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of headers)
    if (key.toLowerCase() === lower) values.push(value);
  return values;
}

/** The single value of a header; undefined when absent. Repeats are joined. */
export function getHeader(
  headers: HeaderList,
  name: string
): string | undefined {
  const values = headerValues(headers, name);
  return values.length ? values.join(", ") : undefined;
}

/** Comma-separated list members of every instance of a header, lowercased. */
export function headerTokens(headers: HeaderList, name: string): string[] {
  return headerValues(headers, name)
    .flatMap((value) => value.split(","))
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

export function hasHeaderToken(
  headers: HeaderList,
  name: string,
  token: string
): boolean {
  return headerTokens(headers, name).includes(token.toLowerCase());
}

export function withoutHeaders(
  headers: HeaderList,
  names: Iterable<string>
): HeaderList {
  const drop = new Set([...names].map((name) => name.toLowerCase()));
  return headers.filter(([name]) => !drop.has(name.toLowerCase()));
}

/** Parse header lines strictly: no obs-fold, no whitespace before the colon. */
export function parseHeaderLines(
  lines: string[],
  status: number,
  maxHeaders = 200
): HeaderList {
  if (lines.length > maxHeaders)
    throw new HttpFramingError("Too many header fields", status, "headers");
  const headers: HeaderList = [];
  for (const line of lines) {
    if (line.startsWith(" ") || line.startsWith("\t"))
      throw new HttpFramingError("Obsolete line folding", status, "headers");
    const colon = line.indexOf(":");
    if (colon <= 0)
      throw new HttpFramingError("Malformed header field", status, "headers");
    const name = line.slice(0, colon);
    if (!isToken(name))
      throw new HttpFramingError("Invalid header name", status, "headers");
    const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    if (!isValidFieldValue(value))
      throw new HttpFramingError("Invalid header value", status, "headers");
    headers.push([name, value]);
  }
  return headers;
}

export type BodyFraming =
  | { kind: "none" }
  | { kind: "length"; length: number }
  | { kind: "chunked" }
  | { kind: "close" };

/**
 * Message body framing per RFC 9112 §6, failing closed on anything a
 * downstream or upstream parser could read differently.
 * `defaultKind` is what a message without TE/CL means: `none` for requests,
 * `close` (read until EOF) for responses.
 */
export function bodyFraming(
  headers: HeaderList,
  status: number,
  defaultKind: "none" | "close"
): BodyFraming {
  const transferEncoding = headerTokens(headers, "transfer-encoding");
  const lengths = headerValues(headers, "content-length");
  if (transferEncoding.length && lengths.length)
    throw new HttpFramingError(
      "Both Transfer-Encoding and Content-Length",
      status,
      "ambiguous_length"
    );
  if (headerValues(headers, "transfer-encoding").length) {
    if (transferEncoding.length !== 1 || transferEncoding[0] !== "chunked")
      throw new HttpFramingError(
        "Unsupported Transfer-Encoding",
        status,
        "transfer_encoding"
      );
    return { kind: "chunked" };
  }
  if (lengths.length) {
    const values = lengths.flatMap((value) =>
      value.split(",").map((part) => part.trim())
    );
    if (values.some((value) => !/^\d{1,15}$/.test(value)))
      throw new HttpFramingError(
        "Invalid Content-Length",
        status,
        "content_length"
      );
    if (new Set(values.map(Number)).size !== 1)
      throw new HttpFramingError(
        "Conflicting Content-Length",
        status,
        "content_length"
      );
    const length = Number(values[0]);
    return length === 0 ? { kind: "none" } : { kind: "length", length };
  }
  return { kind: defaultKind };
}

export function serializeHead(startLine: string, headers: HeaderList): Buffer {
  let head = `${startLine}\r\n`;
  for (const [name, value] of headers) {
    if (!isToken(name) || !isValidFieldValue(value))
      throw new HttpFramingError(`Invalid header ${name}`, 500, "headers");
    head += `${name}: ${value}\r\n`;
  }
  return Buffer.from(`${head}\r\n`, "latin1");
}

export const STATUS_TEXT: Record<number, string> = {
  100: "Continue",
  101: "Switching Protocols",
  200: "OK",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  304: "Not Modified",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  410: "Gone",
  413: "Content Too Large",
  421: "Misdirected Request",
  431: "Request Header Fields Too Large",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

const EMPTY = Buffer.alloc(0);

/**
 * Pull-based byte reader over a Duplex. The stream stays paused except while
 * the reader is waiting for bytes, so a slow consumer applies backpressure all
 * the way to the peer.
 */
export class ByteReader {
  private buffer: Buffer = EMPTY;
  private wake: (() => void) | null = null;
  private eof = false;
  private detached = false;
  failure: Error | null = null;
  private idleHandler: (() => void) | null = null;

  constructor(readonly stream: Duplex) {
    stream.on("data", this.onData);
    stream.on("end", this.onEnd);
    stream.on("close", this.onEnd);
    stream.on("error", this.onError);
    stream.pause();
  }

  private onData = (chunk: Buffer | string) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, bytes])
      : bytes;
    if (this.idleHandler) {
      this.idleHandler();
      return;
    }
    this.stream.pause();
    this.notify();
  };

  private onEnd = () => {
    this.eof = true;
    if (this.idleHandler) this.idleHandler();
    this.notify();
  };

  private onError = (error: Error) => {
    this.failure ??= error;
    this.onEnd();
  };

  private notify() {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  get buffered(): number {
    return this.buffer.length;
  }

  get ended(): boolean {
    return this.eof;
  }

  /**
   * Keep the stream flowing while the connection sits idle in a pool: any
   * byte or EOF from the peer is unexpected and reported to `onActivity`.
   */
  setIdle(onActivity: (() => void) | null) {
    this.idleHandler = onActivity;
    if (onActivity) {
      if (this.buffer.length || this.eof) onActivity();
      else this.stream.resume();
    } else this.stream.pause();
  }

  /** Wait for more bytes; false at EOF or when `timeoutMs` elapses. */
  async more(timeoutMs?: number): Promise<boolean> {
    if (this.detached || this.eof) return false;
    const before = this.buffer.length;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
      if (timeoutMs !== undefined)
        timer = setTimeout(() => {
          timedOut = true;
          this.notify();
        }, timeoutMs);
      this.stream.resume();
    });
    if (timer) clearTimeout(timer);
    if (timedOut) this.stream.pause();
    return this.buffer.length > before;
  }

  /**
   * Read through the blank line ending a message head. Returns null on a clean
   * EOF before any byte, and throws on oversize, truncation or timeout.
   */
  async readHead(input: {
    maxBytes: number;
    status: number;
    firstByteTimeoutMs?: number;
    timeoutMs?: number;
    skipLeadingCrlf?: boolean;
  }): Promise<string | null> {
    let sawByte = this.buffer.length > 0;
    // The head deadline runs from its first byte: keep-alive idle time before
    // it is the first-byte timeout's business, not the head's.
    let started = Date.now();
    let skipped = 0;
    for (;;) {
      if (input.skipLeadingCrlf) {
        while (
          this.buffer.length >= 2 &&
          this.buffer[0] === 0x0d &&
          this.buffer[1] === 0x0a
        ) {
          // RFC 9112 §2.2 tolerates a stray empty line or two, not a stream
          // of them used to hold the connection open.
          if (++skipped > MAX_LEADING_CRLF)
            throw new HttpFramingError(
              "Too many empty lines",
              input.status,
              "leading_crlf"
            );
          this.buffer = this.buffer.subarray(2);
        }
      }
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end >= 0) {
        if (end + 4 > input.maxBytes)
          throw new HttpFramingError("Head too large", 431, "head_too_large");
        const head = this.buffer.subarray(0, end).toString("latin1");
        this.buffer = this.buffer.subarray(end + 4);
        if (/(^|[^\r])\n/.test(head))
          throw new HttpFramingError(
            "Bare LF in head",
            input.status,
            "bare_lf"
          );
        return head;
      }
      if (this.buffer.length > input.maxBytes)
        throw new HttpFramingError("Head too large", 431, "head_too_large");
      let timeout: number | undefined;
      if (!sawByte && input.firstByteTimeoutMs !== undefined)
        timeout = input.firstByteTimeoutMs;
      else if (input.timeoutMs !== undefined) {
        const remaining = input.timeoutMs - (Date.now() - started);
        if (remaining <= 0)
          throw new HttpFramingError("Head timeout", 408, "head_timeout");
        timeout = remaining;
      }
      const before = this.buffer.length;
      const got = await this.more(timeout);
      if (!got) {
        if (this.buffer.length === before && !this.eof && !this.detached)
          throw new HttpFramingError("Head timeout", 408, "head_timeout");
        if (!sawByte && this.buffer.length === 0) return null;
        throw new HttpFramingError(
          "Connection closed mid-head",
          input.status,
          "truncated_head"
        );
      }
      if (!sawByte) started = Date.now();
      sawByte = true;
    }
  }

  private async readLine(maxBytes: number, status: number): Promise<string> {
    for (;;) {
      const lf = this.buffer.indexOf(0x0a);
      if (lf >= 0) {
        if (lf === 0 || this.buffer[lf - 1] !== 0x0d)
          throw new HttpFramingError("Bare LF", status, "bare_lf");
        if (lf - 1 > maxBytes)
          throw new HttpFramingError("Line too long", status, "line_too_long");
        const line = this.buffer.subarray(0, lf - 1).toString("latin1");
        this.buffer = this.buffer.subarray(lf + 1);
        return line;
      }
      if (this.buffer.length > maxBytes)
        throw new HttpFramingError("Line too long", status, "line_too_long");
      if (!(await this.more()))
        throw new HttpFramingError("Truncated body", status, "truncated_body");
    }
  }

  private async exact(length: number, status: number): Promise<Buffer> {
    while (this.buffer.length < length)
      if (!(await this.more()))
        throw new HttpFramingError("Truncated body", status, "truncated_body");
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  /** Yield body bytes as they arrive, honoring the framing. */
  async *body(
    framing: BodyFraming,
    status: number
  ): AsyncGenerator<Buffer, void, void> {
    if (framing.kind === "none") return;
    if (framing.kind === "length") {
      let remaining = framing.length;
      while (remaining > 0) {
        if (!this.buffer.length && !(await this.more()))
          throw new HttpFramingError(
            "Truncated body",
            status,
            "truncated_body"
          );
        const take = Math.min(remaining, this.buffer.length);
        const out = this.buffer.subarray(0, take);
        this.buffer = this.buffer.subarray(take);
        remaining -= take;
        yield out;
      }
      return;
    }
    if (framing.kind === "close") {
      for (;;) {
        if (this.buffer.length) {
          const out = this.buffer;
          this.buffer = EMPTY;
          yield out;
          continue;
        }
        if (!(await this.more())) {
          if (this.failure)
            throw new HttpFramingError(
              "Upstream stream failed",
              status,
              "stream_error"
            );
          return;
        }
      }
    }
    for (;;) {
      const line = await this.readLine(4096, status);
      const match = /^([0-9a-fA-F]{1,15})[ \t]*(;.*)?$/.exec(line);
      if (!match)
        throw new HttpFramingError("Invalid chunk size", status, "chunk");
      const size = parseInt(match[1], 16);
      if (!Number.isSafeInteger(size))
        throw new HttpFramingError("Chunk too large", status, "chunk");
      if (size === 0) {
        // Trailers are read and dropped; they never reach the other side.
        let trailerBytes = 0;
        for (;;) {
          const trailer = await this.readLine(8192, status);
          if (!trailer) return;
          trailerBytes += trailer.length;
          if (trailerBytes > 16 * 1024)
            throw new HttpFramingError("Trailers too large", status, "chunk");
        }
      }
      let remaining = size;
      while (remaining > 0) {
        if (!this.buffer.length && !(await this.more()))
          throw new HttpFramingError(
            "Truncated chunk",
            status,
            "truncated_body"
          );
        const take = Math.min(remaining, this.buffer.length);
        const out = this.buffer.subarray(0, take);
        this.buffer = this.buffer.subarray(take);
        remaining -= take;
        yield out;
      }
      const crlf = await this.exact(2, status);
      if (crlf[0] !== 0x0d || crlf[1] !== 0x0a)
        throw new HttpFramingError("Missing chunk CRLF", status, "chunk");
    }
  }

  /** Stop reading; returns bytes already received beyond the parsed message. */
  detach(): Buffer {
    this.detached = true;
    this.idleHandler = null;
    this.stream.off("data", this.onData);
    this.stream.off("end", this.onEnd);
    this.stream.off("close", this.onEnd);
    this.stream.off("error", this.onError);
    this.stream.pause();
    this.notify();
    const rest = this.buffer;
    this.buffer = EMPTY;
    return rest;
  }
}

/**
 * A byte Readable fed by an async generator, pulling only when the consumer
 * reads. `onSettled` reports whether the generator finished cleanly.
 */
export function generatorReadable(
  source: AsyncGenerator<Buffer, void, void>,
  onSettled: (outcome: { complete: boolean; error?: Error }) => void
): Readable {
  let pulling = false;
  let settled = false;
  const settle = (outcome: { complete: boolean; error?: Error }) => {
    if (settled) return;
    settled = true;
    onSettled(outcome);
  };
  const readable = new Readable({
    read() {
      if (pulling) return;
      pulling = true;
      void (async () => {
        try {
          for (;;) {
            const next = await source.next();
            if (readable.destroyed) return;
            if (next.done) {
              settle({ complete: true });
              readable.push(null);
              return;
            }
            if (!readable.push(next.value)) return;
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          settle({ complete: false, error: err });
          readable.destroy(err);
        } finally {
          pulling = false;
        }
      })();
    },
    destroy(error, callback) {
      settle({ complete: false, error: error ?? undefined });
      void source.return(undefined).catch(() => {});
      callback(error);
    },
  });
  return readable;
}

/** Write with backpressure; rejects if the stream closes first. */
export function writeAndDrain(stream: Duplex, chunk: Buffer): Promise<void> {
  if (stream.destroyed || stream.writableEnded)
    return Promise.reject(new Error("Stream closed"));
  if (stream.write(chunk)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("close", onClose);
      stream.off("error", onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Stream closed"));
    };
    stream.on("drain", onDrain);
    stream.on("close", onClose);
    stream.on("error", onClose);
  });
}

export function chunkFrame(chunk: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${chunk.length.toString(16)}\r\n`, "latin1"),
    chunk,
    Buffer.from("\r\n", "latin1"),
  ]);
}

export const LAST_CHUNK = Buffer.from("0\r\n\r\n", "latin1");

/**
 * Splice two duplexes for an upgraded connection. Half-close follows the peer
 * and pending writes flush before teardown; an error on either side tears
 * both down at once.
 */
export function spliceDuplex(a: Duplex, b: Duplex, graceMs = 5_000): void {
  let torn = false;
  const teardown = () => {
    if (torn) return;
    torn = true;
    a.destroy();
    b.destroy();
  };
  const forward = (from: Duplex, to: Duplex) => {
    from.on("data", (chunk: Buffer) => {
      // The peer is gone or flushing its close: late bytes have nowhere to go,
      // and writing them would tear down a graceful close.
      if (to.destroyed || to.writableEnded) return;
      if (!to.write(chunk)) {
        from.pause();
        to.once("drain", () => from.resume());
      }
    });
    from.on("end", () => {
      if (!to.writableEnded && !to.destroyed) to.end();
    });
    from.on("close", () => {
      // A fully closed side can never read again: flush the peer, then drop it.
      if (torn || to.destroyed) return;
      if (to.writableFinished) {
        to.destroy();
        return;
      }
      to.once("finish", () => to.destroy());
      if (!to.writableEnded) to.end();
      setTimeout(() => to.destroy(), graceMs).unref();
    });
  };
  forward(a, b);
  forward(b, a);
  a.on("error", teardown);
  b.on("error", teardown);
  // A side that already closed before we attached will never emit again.
  for (const [side, peer] of [
    [a, b],
    [b, a],
  ] as const) {
    if (side.destroyed) {
      if (!peer.destroyed && !peer.writableEnded) peer.end();
      setTimeout(() => peer.destroy(), graceMs).unref();
    } else if (side.readableEnded && !peer.writableEnded && !peer.destroyed)
      peer.end();
  }
  a.resume();
  b.resume();
}
