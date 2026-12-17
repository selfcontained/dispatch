/*
 * The port data carrier: one byte stream between a caller and a loopback
 * listener on a runner, after `port.connect` granted it. Both carriers (the
 * local socket's second connection and the enrolled preview tunnel) speak
 * the same frames, each a 5-byte header `[type: 1B][lenOrCredit: 4B BE]`:
 *
 *   READY  0x01  len 0        runner → caller: the target is connected and
 *                             verified; the stream is open.
 *   ERROR  0x02  len ≤ 1024   runner → caller, before READY only: UTF-8 JSON
 *                             `{code, message}`; the carrier then closes.
 *   DATA   0x03  1..65536     either way. The sender deducts `len` from its
 *                             window and never sends while the window is 0.
 *   CREDIT 0x04  uint32       either way: bytes the receiver handed on to its
 *                             consumer. It is only sent once the bytes left
 *                             the receive buffer.
 *   FIN    0x05  len 0        either way: this direction ended cleanly; the
 *                             other stays open until its own FIN.
 *   RESET  0x06  len 0 or 4   either way: abort both directions now. A 4-byte
 *                             body carries an optional numeric code.
 *
 * Each direction starts with a 256 KiB window. A peer that sends more than
 * its window, crosses a size limit, or sends a frame out of order is reset.
 */
import { Duplex } from "node:stream";
import { isIP } from "node:net";
import {
  ERROR_CODES,
  RunnerCallError,
  type ErrorCode,
} from "@dispatch/runner-protocol/contract";

/** Advertised as `capabilities.previewTunnel.version`. */
export const PORT_FRAME_VERSION = 1;
export const PORT_FRAME = {
  ready: 0x01,
  error: 0x02,
  data: 0x03,
  credit: 0x04,
  fin: 0x05,
  reset: 0x06,
} as const;
export const PORT_HEADER_BYTES = 5;
export const PORT_DATA_MAX = 64 * 1024;
export const PORT_ERROR_MAX = 1024;
/** Per direction; keeps a native WebSocket far below its 2 MiB buffer cap. */
export const PORT_WINDOW = 256 * 1024;
/** From carrier open to READY, and for the local preface. */
export const PORT_HANDSHAKE_MS = 5_000;
/** A blocked writer whose window stays at zero this long is reset. */
export const PORT_STALL_MS = 30_000;
/** An unused grant expires after this long. */
export const PORT_GRANT_MS = 15_000;
/** The local carrier's preface line, including its newline. */
export const PORT_PREFACE_MAX = 512;
export const PORT_PREFACE_PURPOSE = "preview-data";

export type PortLease = { pid: number; startTime: string };

export type PortClock = {
  after(ms: number, callback: () => void): () => void;
};
const realClock: PortClock = {
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** Encode one frame. `value` is DATA/ERROR's body or CREDIT's count. */
export function portFrame(
  type: (typeof PORT_FRAME)[keyof typeof PORT_FRAME],
  value?: Buffer | number
): Buffer {
  if (typeof value === "number") {
    const frame = Buffer.alloc(PORT_HEADER_BYTES);
    frame.writeUInt8(type, 0);
    frame.writeUInt32BE(value >>> 0, 1);
    return frame;
  }
  const body = value ?? Buffer.alloc(0);
  const frame = Buffer.alloc(PORT_HEADER_BYTES + body.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(body.length, 1);
  body.copy(frame, PORT_HEADER_BYTES);
  return frame;
}

export type DecodedPortFrame =
  | { type: typeof PORT_FRAME.ready }
  | { type: typeof PORT_FRAME.error; code: ErrorCode; message: string }
  | { type: typeof PORT_FRAME.data; body: Buffer }
  | { type: typeof PORT_FRAME.credit; credit: number }
  | { type: typeof PORT_FRAME.fin }
  | { type: typeof PORT_FRAME.reset; code?: number };

export class PortProtocolError extends Error {
  override name = "PortProtocolError";
}

/** Incremental decoder; throws `PortProtocolError` on any malformed frame. */
export class PortFrameDecoder {
  private chunks: Buffer[] = [];
  private length = 0;

  push(chunk: Buffer): DecodedPortFrame[] {
    if (chunk.length) {
      this.chunks.push(chunk);
      this.length += chunk.length;
    }
    const frames: DecodedPortFrame[] = [];
    for (;;) {
      if (this.length < PORT_HEADER_BYTES) return frames;
      const header = this.peek(PORT_HEADER_BYTES);
      const type = header.readUInt8(0);
      const field = header.readUInt32BE(1);
      let bodyLength = 0;
      switch (type) {
        case PORT_FRAME.ready:
        case PORT_FRAME.fin:
          if (field !== 0)
            throw new PortProtocolError("Frame length must be 0");
          break;
        case PORT_FRAME.error:
          if (field > PORT_ERROR_MAX)
            throw new PortProtocolError("Error frame too long");
          bodyLength = field;
          break;
        case PORT_FRAME.data:
          if (field < 1 || field > PORT_DATA_MAX)
            throw new PortProtocolError("Data frame length out of range");
          bodyLength = field;
          break;
        case PORT_FRAME.credit:
          if (field < 1) throw new PortProtocolError("Zero credit");
          break;
        case PORT_FRAME.reset:
          if (field !== 0 && field !== 4)
            throw new PortProtocolError("Reset code must be 0 or 4 bytes");
          bodyLength = field;
          break;
        default:
          throw new PortProtocolError(`Unknown frame type ${type}`);
      }
      if (this.length < PORT_HEADER_BYTES + bodyLength) return frames;
      this.take(PORT_HEADER_BYTES);
      const body = bodyLength ? this.take(bodyLength) : Buffer.alloc(0);
      switch (type) {
        case PORT_FRAME.ready:
          frames.push({ type });
          break;
        case PORT_FRAME.fin:
          frames.push({ type });
          break;
        case PORT_FRAME.data:
          frames.push({ type, body });
          break;
        case PORT_FRAME.credit:
          frames.push({ type, credit: field });
          break;
        case PORT_FRAME.reset:
          frames.push(
            body.length ? { type, code: body.readUInt32BE(0) } : { type }
          );
          break;
        case PORT_FRAME.error:
          frames.push({ type, ...parseErrorBody(body) });
          break;
      }
    }
  }

  private peek(bytes: number): Buffer {
    if (this.chunks[0]!.length >= bytes)
      return this.chunks[0]!.subarray(0, bytes);
    return Buffer.concat(this.chunks).subarray(0, bytes);
  }

  private take(bytes: number): Buffer {
    const out: Buffer[] = [];
    let needed = bytes;
    while (needed > 0) {
      const head = this.chunks[0]!;
      if (head.length <= needed) {
        out.push(head);
        this.chunks.shift();
        needed -= head.length;
      } else {
        out.push(head.subarray(0, needed));
        this.chunks[0] = head.subarray(needed);
        needed = 0;
      }
    }
    this.length -= bytes;
    return out.length === 1 ? out[0]! : Buffer.concat(out);
  }
}

function parseErrorBody(body: Buffer): { code: ErrorCode; message: string } {
  try {
    const value = JSON.parse(body.toString("utf8")) as {
      code?: unknown;
      message?: unknown;
    };
    const code = (ERROR_CODES as readonly string[]).includes(
      value.code as string
    )
      ? (value.code as ErrorCode)
      : "failed";
    return {
      code,
      message:
        typeof value.message === "string"
          ? value.message
          : "The port connection failed",
    };
  } catch {
    return { code: "failed", message: "The port connection failed" };
  }
}

export function portErrorFrame(code: ErrorCode, message: string): Buffer {
  let body = Buffer.from(JSON.stringify({ code, message }), "utf8");
  // Truncate by encoded size: multi-byte and JSON-escaped characters make a
  // code-unit slice no guarantee of fitting the frame.
  let keep = message.length;
  while (body.length > PORT_ERROR_MAX && keep > 0) {
    keep = Math.min(
      keep - 1,
      Math.floor(keep * (PORT_ERROR_MAX / body.length))
    );
    let cut = message.slice(0, keep);
    // Never split a surrogate pair.
    if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
    body = Buffer.from(JSON.stringify({ code, message: cut }), "utf8");
  }
  return portFrame(PORT_FRAME.error, body);
}

export type PortStreamOptions = {
  /** Bytes already read from the carrier after its preface. */
  initial?: Buffer;
  window?: number;
  stallMs?: number;
  handshakeMs?: number;
  clock?: PortClock;
};

/**
 * One end of a port carrier as a plain byte `Duplex`. `end()` sends FIN and
 * a peer FIN ends the readable side; `destroy()` sends RESET. The carrier is
 * closed once both directions finished or either was reset.
 */
export class PortStream extends Duplex {
  private readonly decoder = new PortFrameDecoder();
  private readonly window: number;
  private readonly stallMs: number;
  private readonly clock: PortClock;
  private sendWindow: number;
  /** Bytes received and not yet credited back. */
  private outstanding = 0;
  private queued?: { chunk: Buffer; offset: number; done(error?: Error): void };
  private open = false;
  private sentFin = false;
  private receivedFin = false;
  private reset = false;
  private stall = () => {};
  private creditScheduled = false;
  private carrierListeners: Array<() => void> = [];
  private settleOpen?: { resolve(): void; reject(error: Error): void };
  /** Resolves on READY (caller end) or `accept()` (runner end). */
  readonly opened: Promise<void>;

  constructor(
    private readonly carrier: Duplex,
    readonly role: "caller" | "runner",
    options: PortStreamOptions = {}
  ) {
    super({
      allowHalfOpen: true,
      readableHighWaterMark: 64 * 1024,
      writableHighWaterMark: 64 * 1024,
    });
    this.window = options.window ?? PORT_WINDOW;
    this.sendWindow = this.window;
    this.stallMs = options.stallMs ?? PORT_STALL_MS;
    this.clock = options.clock ?? realClock;
    this.opened = new Promise<void>((resolve, reject) => {
      this.settleOpen = { resolve, reject };
    });
    this.opened.catch(() => {});
    if (role === "caller") {
      const cancel = this.clock.after(
        options.handshakeMs ?? PORT_HANDSHAKE_MS,
        () =>
          this.fail(
            new RunnerCallError({
              code: "timeout",
              message: "The port connection did not open in time",
            })
          )
      );
      this.opened.then(cancel, cancel);
    }
    const data = (chunk: Buffer) => this.receive(chunk);
    const ended = () => {
      if (!this.receivedFin && !this.reset)
        this.fail(new Error("The port carrier ended without FIN"));
      else this.maybeClose();
    };
    const closed = () => {
      if (!(this.sentFin && this.receivedFin) && !this.destroyed)
        this.fail(new Error("The port carrier closed"));
    };
    const errored = () => this.fail(new Error("The port carrier failed"));
    carrier.on("data", data);
    carrier.on("end", ended);
    carrier.on("close", closed);
    carrier.on("error", errored);
    this.carrierListeners.push(() => {
      carrier.off("data", data);
      carrier.off("end", ended);
      carrier.off("close", closed);
      carrier.off("error", errored);
    });
    // Bytes coalesced after the preface come first: no carrier read can be
    // delivered before the constructor returns. Listeners are attached first
    // so a bad frame here tears them down with the stream.
    if (options.initial?.length) this.receive(options.initial);
    // A carrier that already ended or closed will never emit those events.
    if (!this.destroyed) {
      if (carrier.destroyed) closed();
      else if (carrier.readableEnded) ended();
    }
  }

  /** Runner end: the target is verified; send READY and start the stream. */
  accept(): void {
    if (this.role !== "runner" || this.open || this.destroyed) return;
    this.open = true;
    this.send(portFrame(PORT_FRAME.ready));
    this.settleOpen?.resolve();
    this.pump();
  }

  /** Runner end, before READY: send ERROR and close the carrier. */
  refuse(code: ErrorCode, message: string): void {
    if (this.role !== "runner" || this.open || this.destroyed) return;
    this.reset = true;
    this.detach();
    this.settleOpen?.reject(new RunnerCallError({ code, message }));
    try {
      this.carrier.end(portErrorFrame(code, message));
    } catch {
      /* carrier already gone */
    }
    this.closeCarrierSoon();
    this.destroy();
  }

  private send(frame: Buffer) {
    if (this.carrier.destroyed || this.carrier.writableEnded) return;
    this.carrier.write(frame);
  }

  private receive(chunk: Buffer) {
    if (this.destroyed || this.reset) return;
    let frames: DecodedPortFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      return this.fail(error as Error);
    }
    for (const frame of frames) {
      if (this.destroyed || this.reset) return;
      switch (frame.type) {
        case PORT_FRAME.ready:
          if (this.role !== "caller" || this.open)
            return this.fail(new PortProtocolError("Unexpected READY"));
          this.open = true;
          this.settleOpen?.resolve();
          this.pump();
          break;
        case PORT_FRAME.error:
          if (this.role !== "caller" || this.open)
            return this.fail(new PortProtocolError("Unexpected ERROR"));
          this.reset = true;
          return this.fail(
            new RunnerCallError({ code: frame.code, message: frame.message })
          );
        case PORT_FRAME.data:
          if (!this.open || this.receivedFin)
            return this.fail(new PortProtocolError("Unexpected DATA"));
          if (this.outstanding + frame.body.length > this.window)
            return this.fail(new PortProtocolError("Receive window exceeded"));
          this.outstanding += frame.body.length;
          this.push(frame.body);
          this.scheduleCredit();
          break;
        case PORT_FRAME.credit:
          if (!this.open || this.sendWindow + frame.credit > this.window)
            return this.fail(new PortProtocolError("Excess credit"));
          this.sendWindow += frame.credit;
          this.stall();
          this.stall = () => {};
          this.pump();
          break;
        case PORT_FRAME.fin:
          if (!this.open || this.receivedFin)
            return this.fail(new PortProtocolError("Unexpected FIN"));
          this.receivedFin = true;
          this.push(null);
          this.maybeClose();
          break;
        case PORT_FRAME.reset:
          this.reset = true;
          return this.fail(new Error("The port stream was reset by its peer"));
      }
    }
  }

  private scheduleCredit() {
    if (this.creditScheduled) return;
    this.creditScheduled = true;
    queueMicrotask(() => {
      this.creditScheduled = false;
      this.flushCredit();
    });
  }

  /** Credit what the consumer has taken out of the receive buffer. */
  private flushCredit() {
    if (this.destroyed || this.reset) return;
    const consumed = this.outstanding - this.readableLength;
    if (consumed <= 0) return;
    if (consumed < 16 * 1024 && this.readableLength > 0) return;
    this.outstanding -= consumed;
    this.send(portFrame(PORT_FRAME.credit, consumed));
  }

  override _read() {
    this.flushCredit();
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null) => void
  ) {
    if (this.reset) return done(new Error("The port stream was reset"));
    this.queued = { chunk, offset: 0, done };
    this.pump();
  }

  private pump() {
    const queued = this.queued;
    if (!queued || !this.open || this.destroyed) return;
    while (queued.offset < queued.chunk.length && this.sendWindow > 0) {
      const size = Math.min(
        this.sendWindow,
        PORT_DATA_MAX,
        queued.chunk.length - queued.offset
      );
      this.send(
        portFrame(
          PORT_FRAME.data,
          queued.chunk.subarray(queued.offset, queued.offset + size)
        )
      );
      queued.offset += size;
      this.sendWindow -= size;
    }
    if (queued.offset >= queued.chunk.length) {
      this.queued = undefined;
      queued.done();
      return;
    }
    this.stall();
    this.stall = this.clock.after(this.stallMs, () =>
      this.fail(
        new RunnerCallError({
          code: "timeout",
          message: "The port stream stalled without credit",
        })
      )
    );
  }

  override _final(done: (error?: Error | null) => void) {
    const finish = () => {
      if (this.reset || this.destroyed)
        return done(new Error("The port stream was reset"));
      this.sentFin = true;
      this.send(portFrame(PORT_FRAME.fin));
      this.maybeClose();
      done();
    };
    if (this.open) finish();
    else this.opened.then(finish, (error) => done(error));
  }

  private maybeClose() {
    if (!this.sentFin || !this.receivedFin) return;
    this.detach();
    this.stall();
    if (!this.carrier.writableEnded) this.carrier.end();
    this.closeCarrierSoon();
  }

  private closingCarrier = false;

  /**
   * Let a final ERROR/RESET/FIN frame flush (a WebSocket carrier closes with
   * a handshake after its queued sends), then drop the carrier if its peer
   * has not closed it by then.
   */
  private closeCarrierSoon() {
    const carrier = this.carrier;
    if (carrier.destroyed || this.closingCarrier) return;
    this.closingCarrier = true;
    const cancel = this.clock.after(1_000, () => carrier.destroy());
    carrier.once("close", cancel);
  }

  private detach() {
    for (const off of this.carrierListeners.splice(0)) off();
    this.carrier.on("error", () => {});
  }

  /** Reset both directions; the first error wins. */
  private fail(error: Error) {
    if (this.destroyed) return;
    this.destroy(error);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    this.stall();
    const queued = this.queued;
    this.queued = undefined;
    queued?.done(error ?? new Error("The port stream was reset"));
    this.settleOpen?.reject(
      error ?? new Error("The port stream closed before it opened")
    );
    const graceful = this.sentFin && this.receivedFin;
    this.detach();
    if (!graceful) {
      if (!this.reset && !this.carrier.destroyed && !this.carrier.writableEnded)
        try {
          this.carrier.end(portFrame(PORT_FRAME.reset));
        } catch {
          /* carrier already gone */
        }
      this.reset = true;
      // Never destroy on "finish": a WebSocket carrier reports finish before
      // its close frame (and the RESET/ERROR queued ahead of it) leaves.
      if (this.carrier.writableEnded) this.closeCarrierSoon();
      else this.carrier.destroy();
    }
    done(error);
  }
}

/** The caller's end, resolved once the runner sent READY. */
export async function openCallerPortStream(
  carrier: Duplex,
  options: PortStreamOptions & { signal?: AbortSignal } = {}
): Promise<PortStream> {
  const stream = new PortStream(carrier, "caller", options);
  // Until it is handed over, a failure is this promise's rejection.
  const quiet = () => {};
  stream.on("error", quiet);
  const abort = () =>
    stream.destroy(
      new RunnerCallError({ code: "cancelled", message: "Cancelled" })
    );
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    await stream.opened;
  } catch (error) {
    stream.destroy();
    throw error instanceof RunnerCallError
      ? error
      : new RunnerCallError({
          code: "unavailable",
          message: (error as Error).message,
        });
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
  stream.off("error", quiet);
  return stream;
}

/**
 * A destination as a numeric loopback literal, or null when it may not be
 * dialled: names other than `localhost`, unspecified, link-local, scoped and
 * non-loopback addresses. IPv4-mapped IPv6 reads as its IPv4 address.
 */
export function canonicalLoopbackHost(host: string): string | null {
  if (typeof host !== "string" || host.length > 64) return null;
  let value = host.trim().toLowerCase();
  if (value === "localhost") return "127.0.0.1";
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.includes("%")) return null;
  const family = isIP(value);
  if (family === 4) return loopbackV4(value);
  if (family !== 6) return null;
  let normalized: string;
  try {
    normalized = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  if (normalized === "::1") return "::1";
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (mapped) {
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return loopbackV4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return null;
}

function loopbackV4(value: string): string | null {
  const octets = value.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !(octet >= 0 && octet <= 255))
  )
    return null;
  return octets[0] === 127 ? octets.join(".") : null;
}

export function validPort(port: unknown): port is number {
  return (
    Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535
  );
}

/** The local carrier's first line on its data connection. */
export function portPreface(nonce: string, token: string): Buffer {
  return Buffer.from(
    JSON.stringify({ purpose: PORT_PREFACE_PURPOSE, nonce, token }) + "\n",
    "utf8"
  );
}

export function parsePortPreface(
  line: string
): { nonce: string; token: string } | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (
      value &&
      value.purpose === PORT_PREFACE_PURPOSE &&
      typeof value.nonce === "string" &&
      typeof value.token === "string" &&
      value.token.length >= 16 &&
      value.token.length <= 128
    )
      return { nonce: value.nonce, token: value.token };
  } catch {
    /* not a preface */
  }
  return null;
}
