import { describe, expect, it } from "vitest";
import { Duplex, duplexPair } from "node:stream";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  canonicalPortHost,
  openCallerPortStream,
  parsePortPreface,
  portFrame,
  portPreface,
  PortFrameDecoder,
  PortProtocolError,
  PortStream,
  PORT_FRAME,
  PORT_ERROR_MAX,
  PORT_FRAME_VERSION,
  PORT_PREFACE_MAX,
  portErrorFrame,
  PORT_WINDOW,
  type PortClock,
} from "../src/transport/port-stream.js";
import {
  portTunnelProtocol,
  PORT_TUNNEL_PURPOSE,
} from "../src/transport/port-tunnel.js";

class ManualClock implements PortClock {
  private timers = new Set<{ at: number; run(): void }>();
  now = 0;
  after(ms: number, callback: () => void) {
    const timer = { at: this.now + ms, run: callback };
    this.timers.add(timer);
    return () => this.timers.delete(timer);
  }
  advance(ms: number) {
    this.now += ms;
    for (const timer of [...this.timers])
      if (timer.at <= this.now) {
        this.timers.delete(timer);
        timer.run();
      }
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function pair(clock?: PortClock) {
  const [callerSide, runnerSide] = duplexPair();
  const runner = new PortStream(runnerSide, "runner", { clock });
  // An unheard 'error' would suppress 'close'; every stream here is heard.
  const caller = openCallerPortStream(callerSide, { clock }).then((stream) =>
    stream.on("error", () => {})
  );
  runner.on("error", () => {});
  return { runner, caller, callerSide, runnerSide };
}

/** Read at least `bytes` without ending the stream (unlike `for await`). */
function read(stream: Duplex, bytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const data = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total < bytes) return;
      stream.off("data", data);
      stream.off("error", reject);
      stream.pause();
      resolve(Buffer.concat(chunks));
    };
    stream.on("data", data);
    stream.once("error", reject);
    stream.resume();
  });
}

it("versions the enrolled carrier's subprotocol with the frames", () => {
  expect(portTunnelProtocol).toBe(
    `dispatch-runner.${PORT_TUNNEL_PURPOSE}.${PORT_FRAME_VERSION}`
  );
});

describe("frames", () => {
  it("round-trips every frame type across arbitrary chunk boundaries", () => {
    const bytes = Buffer.concat([
      portFrame(PORT_FRAME.ready),
      portFrame(PORT_FRAME.data, Buffer.from("hello")),
      portFrame(PORT_FRAME.credit, 70_000),
      portFrame(PORT_FRAME.fin),
      portFrame(
        PORT_FRAME.error,
        Buffer.from(JSON.stringify({ code: "forbidden", message: "no" }))
      ),
      portFrame(PORT_FRAME.reset, Buffer.from([0, 0, 0, 9])),
    ]);
    const decoder = new PortFrameDecoder();
    const frames = [];
    for (let at = 0; at < bytes.length; at += 3)
      frames.push(...decoder.push(bytes.subarray(at, at + 3)));
    expect(frames).toEqual([
      { type: PORT_FRAME.ready },
      { type: PORT_FRAME.data, body: Buffer.from("hello") },
      { type: PORT_FRAME.credit, credit: 70_000 },
      { type: PORT_FRAME.fin },
      { type: PORT_FRAME.error, code: "forbidden", message: "no" },
      { type: PORT_FRAME.reset, code: 9 },
    ]);
  });

  it.each([
    ["unknown type", Buffer.from([0x09, 0, 0, 0, 0])],
    ["empty data", Buffer.from([PORT_FRAME.data, 0, 0, 0, 0])],
    ["oversized data", Buffer.from([PORT_FRAME.data, 0, 1, 0, 1])],
    ["ready with length", Buffer.from([PORT_FRAME.ready, 0, 0, 0, 1])],
    ["zero credit", Buffer.from([PORT_FRAME.credit, 0, 0, 0, 0])],
    ["oversized error", Buffer.from([PORT_FRAME.error, 0, 0, 4, 1])],
    ["reset code of 2 bytes", Buffer.from([PORT_FRAME.reset, 0, 0, 0, 2])],
  ])("rejects %s", (_name, bytes) => {
    expect(() => new PortFrameDecoder().push(bytes)).toThrow(PortProtocolError);
  });

  it("maps unknown error codes to failed", () => {
    const [frame] = new PortFrameDecoder().push(
      portFrame(PORT_FRAME.error, Buffer.from('{"code":"nope","message":1}'))
    );
    expect(frame).toEqual({
      type: PORT_FRAME.error,
      code: "failed",
      message: "The port connection failed",
    });
  });
});

describe("stream", () => {
  it("opens on READY and carries bytes both ways", async () => {
    const { runner, caller } = pair();
    runner.accept();
    const stream = await caller;
    stream.write("ping");
    expect((await read(runner, 4)).toString()).toBe("ping");
    runner.write("pong");
    expect((await read(stream, 4)).toString()).toBe("pong");
    stream.destroy();
  });

  it("rejects with the runner's ERROR before READY", async () => {
    const { runner, caller } = pair();
    runner.refuse("forbidden", "Not this listener");
    await expect(caller).rejects.toMatchObject({
      code: "forbidden",
      message: "Not this listener",
    });
  });

  it("times out without READY", async () => {
    const clock = new ManualClock();
    const { caller } = pair(clock);
    clock.advance(5_000);
    await expect(caller).rejects.toMatchObject({ code: "timeout" });
  });

  it("half-closes each direction with FIN", async () => {
    const { runner, caller, callerSide } = pair();
    runner.accept();
    const stream = await caller;
    const runnerEnded = new Promise((resolve) => runner.once("end", resolve));
    runner.resume();
    stream.end("last");
    await runnerEnded;
    // The reverse direction stays open after the caller's FIN.
    runner.write("still open");
    expect((await read(stream, 10)).toString()).toBe("still open");
    const carrierClosed = new Promise((resolve) =>
      callerSide.once("close", resolve)
    );
    const callerEnded = new Promise((resolve) => stream.once("end", resolve));
    stream.resume();
    runner.end();
    await callerEnded;
    await carrierClosed;
    expect(stream.errored).toBeNull();
    expect(runner.errored).toBeNull();
  });

  it("never sends past the window and resumes on credit from the consumer", async () => {
    const { runner, caller, runnerSide, callerSide } = pair();
    runner.accept();
    const stream = await caller;
    // Count DATA bytes on the wire towards the caller.
    let onWire = 0;
    const decoder = new PortFrameDecoder();
    runnerSide.on("data", () => {});
    const tap = (chunk: Buffer) => {
      for (const frame of decoder.push(chunk))
        if (frame.type === PORT_FRAME.data) onWire += frame.body.length;
    };
    callerSide.prependListener("data", tap);
    stream.pause();
    const total = 4 * PORT_WINDOW;
    let written = false;
    runner.write(Buffer.alloc(total, 7), () => (written = true));
    for (let i = 0; i < 20; i++) await tick();
    expect(onWire).toBe(PORT_WINDOW);
    expect(written).toBe(false);
    const received = await read(stream, total);
    expect(received.length).toBe(total);
    await tick();
    expect(written).toBe(true);
    stream.destroy();
  });

  it("resets a stalled writer after the stall deadline", async () => {
    const clock = new ManualClock();
    const { runner, caller } = pair(clock);
    runner.accept();
    const stream = await caller;
    stream.pause();
    runner.write(Buffer.alloc(PORT_WINDOW + 1));
    await tick();
    const reset = new Promise((resolve) => stream.once("close", resolve));
    clock.advance(30_000);
    expect(runner.destroyed).toBe(true);
    expect(runner.errored).toBeInstanceOf(RunnerCallError);
    await reset;
    expect(stream.errored?.message).toMatch(/reset/);
  });

  it("resets the peer when a sender exceeds the receive window", async () => {
    const [callerSide, runnerSide] = duplexPair();
    const caller = openCallerPortStream(callerSide);
    runnerSide.write(portFrame(PORT_FRAME.ready));
    const stream = await caller;
    stream.on("error", () => {});
    stream.pause();
    const replies: Buffer[] = [];
    runnerSide.on("data", (chunk) => replies.push(chunk));
    for (let sent = 0; sent <= PORT_WINDOW; sent += 65_536)
      runnerSide.write(portFrame(PORT_FRAME.data, Buffer.alloc(65_536)));
    await tick();
    await tick();
    expect(stream.errored).toBeInstanceOf(PortProtocolError);
    const frames = new PortFrameDecoder().push(Buffer.concat(replies));
    expect(frames.at(-1)).toEqual({ type: PORT_FRAME.reset });
  });

  it("reads bytes coalesced after the preface before carrier data", async () => {
    const [callerSide, runnerSide] = duplexPair();
    const caller = openCallerPortStream(callerSide);
    const runner = new PortStream(runnerSide, "runner", {
      initial: Buffer.alloc(0),
    });
    runner.on("error", () => {});
    runner.accept();
    const stream = await caller;
    stream.write("x");
    expect((await read(runner, 1)).toString()).toBe("x");
    stream.destroy();
  });

  it("aborts with cancelled", async () => {
    const [callerSide] = duplexPair();
    const abort = new AbortController();
    const caller = openCallerPortStream(callerSide, { signal: abort.signal });
    abort.abort();
    await expect(caller).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("carrier lifecycle", () => {
  it("fits a long multi-byte error message in one ERROR frame", () => {
    const frame = portErrorFrame("forbidden", "é\u0001🙂".repeat(600));
    const [decoded] = new PortFrameDecoder().push(frame);
    expect(decoded).toMatchObject({
      type: PORT_FRAME.error,
      code: "forbidden",
    });
    expect(frame.length - 5).toBeLessThanOrEqual(PORT_ERROR_MAX);
  });

  it("fails at once on a carrier that closed before the stream attached", async () => {
    const clock = new ManualClock();
    const [callerSide] = duplexPair();
    callerSide.destroy();
    await tick();
    // No clock advance: the 5s handshake timer must not be what ends it.
    await expect(
      openCallerPortStream(callerSide, { clock })
    ).rejects.toBeInstanceOf(Error);
  });

  it("lets a refusal flush on a carrier that reports finish early", async () => {
    const clock = new ManualClock();
    // Like the WebSocket byte adapter: write and final complete at once,
    // while the bytes (and close frame) still sit in the socket.
    const written: Buffer[] = [];
    const carrier = new Duplex({
      read() {},
      write(chunk: Buffer, _e, done) {
        written.push(chunk);
        done();
      },
      final(done) {
        done();
      },
    });
    const runner = new PortStream(carrier, "runner", { clock });
    runner.on("error", () => {});
    runner.refuse("forbidden", "Not this listener");
    await tick();
    await tick();
    expect(carrier.destroyed).toBe(false);
    expect(Buffer.concat(written)[0]).toBe(PORT_FRAME.error);
    clock.advance(1_000);
    expect(carrier.destroyed).toBe(true);
  });
});

describe("destinations", () => {
  it.each([
    ["localhost", "127.0.0.1"],
    ["LOCALHOST", "127.0.0.1"],
    ["localhost.", "127.0.0.1"],
    ["127.0.0.1", "127.0.0.1"],
    ["192.168.1.50", "192.168.1.50"],
    ["0.0.0.0", "0.0.0.0"],
    ["::1", "::1"],
    ["[::1]", "::1"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["fd00::0:1", "fd00::1"],
    ["fe80::1%eth0", "fe80::1%eth0"],
    ["Ubu.Local", "ubu.local"],
    ["web_1", "web_1"],
    ["example.com.", "example.com"],
  ])("accepts %s as %s", (host, canonical) => {
    expect(canonicalPortHost(host)).toBe(canonical);
  });

  it.each([
    "",
    "  ",
    "http://example.com",
    "example.com:80",
    "example.com/path",
    "a b",
    "-leading.example",
    "trailing-.example",
    "double..dot",
    "x".repeat(254),
    "[::1",
    "fe80::1%",
    "fe80::1%a%b",
  ])("refuses %s", (host) => {
    expect(canonicalPortHost(host)).toBeNull();
  });

  it("refuses a non-string", () => {
    expect(canonicalPortHost(8080)).toBeNull();
  });
});

describe("preface", () => {
  it("round-trips within its bound", () => {
    const token = "t".repeat(43);
    const line = portPreface("nonce-123", token);
    expect(line.length).toBeLessThanOrEqual(PORT_PREFACE_MAX);
    expect(parsePortPreface(line.toString().trimEnd())).toEqual({
      nonce: "nonce-123",
      token,
    });
  });

  it("is not a control hello", () => {
    expect(
      parsePortPreface(JSON.stringify({ nonce: "n", streamCredit: true }))
    ).toBeNull();
    expect(
      parsePortPreface(
        JSON.stringify({ purpose: "preview-data", nonce: "n", token: "short" })
      )
    ).toBeNull();
  });
});
