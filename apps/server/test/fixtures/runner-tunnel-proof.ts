/** Stage 0 only: liftable challenge gate, real runner framing and credit. */
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { get } from "node:https";
import { Duplex, Readable, Writable } from "node:stream";
import Fastify from "fastify";
import fastifyPackage from "fastify/package.json" with { type: "json" };
import websocketPackage from "@fastify/websocket/package.json" with { type: "json" };
import wsPackage from "ws/package.json" with { type: "json" };
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import {
  Carrier,
  byteAdapter,
  SOCKET_CAP,
  ManualClock,
  idleDeadline,
} from "./runner-tunnel-adapter.js";
import { LocalSocketConnection } from "../../../../packages/runner-client/src/transport/local-socket.js";
import {
  frameWriter,
  wireFrames,
} from "../../../../packages/runner-client/src/v1/node.js";
import {
  FlowStreams,
  CONNECTION_WINDOW,
  STREAM_WINDOW,
  STREAM_CHUNK,
} from "../../../../packages/runner-client/src/v1/streams.js";

const dir = process.argv[2];
const serverKind = process.argv[3] ?? "fastify";
const clientKind = process.argv[4] ?? "ws";
const pem = (name: string) => readFileSync(`${dir}/${name}.pem`, "utf8");
const ca = pem("ca"),
  cert = pem("server"),
  key = pem("server-key");
const runnerCert = pem("runner"),
  runnerKey = pem("runner-key");
const identity = new X509Certificate(runnerCert);
const fingerprint = createHash("sha256")
  .update(identity.publicKey.export({ type: "spki", format: "der" }))
  .digest("hex");
const wrongKey = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
}).privateKey;
const versions = {
  node: process.versions.node,
  bun: process.versions.bun,
  fastify: fastifyPackage.version,
  fastifyWebsocket: websocketPackage.version,
  ws: wsPackage.version,
};
const MiB = 1024 * 1024;
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const payload = (nonce: string, origin: string, registration: string) =>
  Buffer.from(`dispatch-runner-tunnel/2\n${nonce}\n${origin}\n${registration}`);
const message = async (ws: Carrier) =>
  JSON.parse(String((await once(ws, "message"))[0]));
const source = (size: number) =>
  Readable.from(
    (function* () {
      for (let n = 0; n < size; n += STREAM_CHUNK)
        yield Buffer.alloc(Math.min(STREAM_CHUNK, size - n), 0x5a);
    })()
  );
let observedBufferPeak = 0,
  socketPeak = 0,
  readPeak = 0,
  writePeak = 0;
function adapter(ws: Carrier) {
  let io: Duplex;
  const observe = () => {
    if (!io) return;
    socketPeak = Math.max(socketPeak, ws.bufferedAmount);
    readPeak = Math.max(readPeak, io.readableLength);
    writePeak = Math.max(writePeak, io.writableLength);
    observedBufferPeak = Math.max(observedBufferPeak, buffered(ws, io));
    assert(ws.bufferedAmount <= SOCKET_CAP);
    assert(io.readableLength <= SOCKET_CAP);
  };
  io = byteAdapter(ws, observe);
  return io;
}
function wsCarrier(raw: WebSocket) {
  const ws = new Carrier(
    (data) => raw.send(data),
    (code) => raw.close(code),
    () => raw.terminate(),
    () => raw.bufferedAmount
  );
  raw.on("open", () => ws.emit("open"));
  raw.on("message", (data) =>
    ws.deliver(Array.isArray(data) ? Buffer.concat(data) : data)
  );
  raw.on("error", (error) => ws.emit("error", error));
  raw.on("close", () => ws.emit("close"));
  return ws;
}
function clientSocket(trust: string) {
  const url = origin.replace("https:", "wss:") + "/runner/v1/tunnel";
  let ws: Carrier;
  if (clientKind === "native") {
    const raw = new globalThis.WebSocket(url, {
      protocols: ["dispatch-runner.2"],
      tls: { ca: trust, rejectUnauthorized: true },
    });
    raw.binaryType = "arraybuffer";
    ws = new Carrier(
      (data) => raw.send(data),
      (code) => raw.close(code),
      () => raw.terminate(),
      () => raw.bufferedAmount
    );
    raw.addEventListener("open", () => ws.emit("open"));
    raw.addEventListener("message", (event) => ws.deliver(event.data));
    raw.addEventListener("error", (event) => ws.emit("error", event));
    raw.addEventListener("close", () => ws.emit("close"));
  } else
    ws = wsCarrier(
      new WebSocket(url, "dispatch-runner.2", {
        ca: trust,
        rejectUnauthorized: true,
      })
    );
  return ws;
}
let origin = "",
  revoked = false,
  epoch = 0;
const app = Fastify({ https: { key, cert } });
await app.register(websocket);
const attached = deferred<ReturnType<typeof serverPeer>>();
let onAttach = attached.resolve;
function serverPeer(ws: Carrier) {
  const io = adapter(ws);
  io.on("error", () => {});
  const send = frameWriter<any>(io);
  const streams = new FlowStreams(io, send, undefined, CONNECTION_WINDOW);
  streams.enable();
  const called = deferred();
  let hold = false;
  wireFrames<any>(io, (frame) => {
    if (streams.handle(frame)) return;
    assert.equal(frame.op, "engine.list");
    called.resolve();
    if (!hold) send({ id: frame.id, ok: true, value: { entries: [] } });
  });
  return {
    ws,
    io,
    streams,
    called,
    holdCalls() {
      hold = true;
    },
  };
}
app.get("/ping", async () => ({ ok: true }));
let httpBackpressure = 0;
app.get("/download", (_req, reply) => {
  const stream = new Readable({
    read() {
      while (this.sent < 40 * MiB) {
        this.sent += STREAM_CHUNK;
        if (!this.push(Buffer.alloc(STREAM_CHUNK, 0x5a))) {
          httpBackpressure++;
          return;
        }
      }
      this.push(null);
    },
  } as any) as Readable & { sent: number };
  stream.sent = 0;
  return reply.type("application/octet-stream").send(stream);
});
function handshake(ws: Carrier) {
  const nonce = randomBytes(32).toString("base64");
  ws.send(
    JSON.stringify({
      type: "challenge",
      nonce,
      contract: { min: 2, max: 2 },
      build: { version: "stage0", revision: "test" },
    })
  );
  ws.once("message", (data) => {
    const hello = JSON.parse(String(data));
    const presented = new X509Certificate(hello.cert);
    const known =
      createHash("sha256")
        .update(presented.publicKey.export({ type: "spki", format: "der" }))
        .digest("hex") === fingerprint && hello.registration === "runner-test";
    const reason = !known
      ? "unknown_runner"
      : revoked
        ? "revoked"
        : !verify(
              "sha256",
              payload(nonce, origin, hello.registration),
              presented.publicKey,
              Buffer.from(hello.sig, "base64")
            )
          ? "bad_signature"
          : null;
    if (reason) {
      ws.send(JSON.stringify({ type: "refused", reason }));
      ws.close(4403);
      return;
    }
    ws.send(JSON.stringify({ type: "welcome", contract: 2, epoch: ++epoch }));
    onAttach(serverPeer(ws));
  });
}
let nativeServer: Bun.Server<{ carrier?: Carrier }> | undefined;
if (serverKind === "fastify") {
  app.get("/runner/v1/tunnel", { websocket: true }, (raw) =>
    handshake(wsCarrier(raw))
  );
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
} else {
  nativeServer = Bun.serve<{ carrier?: Carrier }>({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key, cert },
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === "/runner/v1/tunnel" && server.upgrade(req, { data: {} }))
        return;
      if (path === "/ping") return Response.json({ ok: true });
      if (path === "/download") {
        let sent = 0;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent === 40 * MiB) {
                controller.close();
                return;
              }
              controller.enqueue(Buffer.alloc(STREAM_CHUNK, 0x5a));
              sent += STREAM_CHUNK;
              if ((controller.desiredSize ?? 0) <= 0) httpBackpressure++;
            },
          })
        );
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(raw) {
        const carrier = new Carrier(
          (data) => {
            if (raw.send(data) === 0) throw new Error("Native send dropped");
          },
          (code) => raw.close(code),
          () => raw.terminate(),
          () => raw.getBufferedAmount()
        );
        raw.data.carrier = carrier;
        handshake(carrier);
      },
      message(raw, data) {
        raw.data.carrier!.deliver(data);
      },
      close(raw) {
        raw.data.carrier!.emit("close");
      },
    },
  });
  origin = `https://127.0.0.1:${nativeServer.port}`;
}
function tlsError(error: unknown) {
  const e = error as { code?: string; message?: string };
  const code =
    e.code ??
    (/TLS handshake failed/.test(e.message ?? "")
      ? "BUN_TLS_HANDSHAKE_FAILED"
      : "unknown");
  return { code, message: e.message ?? String(error) };
}
function isTlsFailure(error: unknown) {
  return /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|BUN_TLS_HANDSHAKE_FAILED)$/.test(
    tlsError(error).code
  );
}
// Isolate TLS acceptance from challenge parsing, identity and adapter setup.
async function tlsProbe(trust: string) {
  const ws = clientSocket(trust);
  const closed = new Promise<void>((resolve) => ws.once("close", resolve));
  try {
    await once(ws, "open");
  } finally {
    if (!ws.closed) ws.close();
    await closed;
  }
}
let replay: any;
async function dial(mode = "valid") {
  const ws = clientSocket(ca);
  // Install message observer before open; challenge can arrive in the same turn.
  const challenge = message(ws);
  const { nonce } = await challenge;
  const hello =
    mode === "replay"
      ? replay
      : {
          type: "hello",
          registration: "runner-test",
          cert: mode === "unknown" ? cert : runnerCert,
          contract: { min: 2, max: 2 },
          build: { version: "stage0", revision: "test" },
          sig: sign(
            "sha256",
            payload(
              nonce,
              mode === "wrong-origin" ? origin + "/wrong" : origin,
              "runner-test"
            ),
            mode === "wrong-key" ? wrongKey : runnerKey
          ).toString("base64"),
        };
  if (mode === "valid") replay = hello;
  const response = message(ws);
  ws.send(JSON.stringify(hello));
  const answer = await response;
  if (mode !== "valid") {
    assert.equal(answer.type, "refused");
    assert.equal(
      answer.reason,
      mode === "unknown"
        ? "unknown_runner"
        : mode === "revoked"
          ? "revoked"
          : "bad_signature"
    );
    await once(ws, "close");
    return;
  }
  assert.equal(answer.type, "welcome");
  assert.equal(answer.contract, 2);
  const io = adapter(ws);
  io.on("error", () => {});
  return { ws, io, client: LocalSocketConnection.fromAuthenticatedSocket(io) };
}
function sink(gate?: { promise: Promise<void> }) {
  let bytes = 0;
  const started = deferred();
  const io = new Writable({
    write(chunk: Buffer, _, done) {
      assert(chunk.every((b) => b === 0x5a));
      bytes += chunk.length;
      started.resolve();
      if (gate) void gate.promise.then(() => done());
      else done();
    },
  });
  return { io, started, bytes: () => bytes };
}
function buffered(ws: Carrier, io: Duplex) {
  // Public byte counters: adapter read/write queues plus WS outbound queue.
  return io.readableLength + io.writableLength + ws.bufferedAmount;
}
async function http(path: string, onChunk?: () => void) {
  return new Promise<number>((resolve, reject) => {
    const req = get(
      origin + path,
      { ca, rejectUnauthorized: true, agent: false },
      async (res) => {
        try {
          assert.equal(res.statusCode, 200);
          let bytes = 0;
          for await (const chunk of res) {
            bytes += chunk.length;
            onChunk?.();
          }
          req.destroy();
          resolve(bytes);
        } catch (error) {
          reject(error);
        }
      }
    );
    req.on("error", reject);
  });
}
// Deterministically exercise exposed-queue overflow independently of network
// scheduling: a native send can accept bytes before reporting a larger queue.
async function assertOverflowPolicy() {
  for (const direction of ["outbound", "inbound"] as const) {
    let queued = 0,
      terminated = false;
    const carrier = new Carrier(
      () => {
        queued = SOCKET_CAP + 1;
      },
      () => {},
      () => {
        terminated = true;
        carrier.emit("close");
      },
      () => queued
    );
    const io = byteAdapter(carrier);
    const failed = new Promise<Error>((resolve) => io.once("error", resolve));
    const closed = new Promise<void>((resolve) => io.once("close", resolve));
    if (direction === "outbound") io.write(Buffer.from("x"), () => {});
    else carrier.emit("message", Buffer.alloc(SOCKET_CAP + 1));
    assert.match((await failed).message, /buffer limit exceeded/);
    await closed;
    assert(terminated);
    assert(io.destroyed);
  }
}
await assertOverflowPolicy();
let phase = "custom-ca";
try {
  console.error("phase: TLS and identity");
  await tlsProbe(ca);
  phase = "remaining-items";
  const c = (await dial())!;
  const s = await attached.promise;
  await assert.rejects(tlsProbe(pem("wrong-ca")), isTlsFailure);
  await dial("replay");
  await dial("wrong-key");
  await dial("unknown");
  await dial("wrong-origin");
  revoked = true;
  await dial("revoked");
  revoked = false;
  console.error("phase: credited bulk and HTTP");
  const downGate = deferred(),
    upGate = deferred();
  const down = sink(downGate),
    up = sink(upGate);
  const transfers = Promise.all([
    c.client.streams.receive("down", down.io),
    s.streams.receive("up", up.io),
    s.streams.send("down", source(100 * MiB)),
    c.client.streams.send("up", source(100 * MiB)),
  ]);
  let maxBuffered = 0,
    maxUpSink = 0,
    maxDownSink = 0,
    calls = 0;
  const upExhausted = deferred(),
    downExhausted = deferred();
  const sample = () => {
    maxBuffered = Math.max(
      maxBuffered,
      observedBufferPeak,
      buffered(c.ws, c.io),
      buffered(s.ws, s.io)
    );
    // Base64 + JSON plus adapter/WS accounting duplication. No RSS heuristic.

    maxUpSink = Math.max(maxUpSink, up.io.writableLength);
    maxDownSink = Math.max(maxDownSink, down.io.writableLength);
    if (maxUpSink >= STREAM_WINDOW) upExhausted.resolve();
    if (maxDownSink >= STREAM_WINDOW) downExhausted.resolve();
    assert(up.io.writableLength <= STREAM_WINDOW);
    assert(down.io.writableLength <= STREAM_WINDOW);
  };
  c.io.on("data", sample);
  s.io.on("data", sample);
  await Promise.all([
    up.started.promise,
    down.started.promise,
    upExhausted.promise,
    downExhausted.promise,
  ]);
  assert((await http("/ping")) > 0);
  // Each roundtrip happens while both receivers withhold credit. Then a
  // steady sequence of calls runs while both bulk producers drain.
  for (let i = 0; i < 32; i++) {
    assert.deepEqual(
      await c.client.call(
        "engine.list",
        { refresh: false },
        { timeoutMs: null }
      ),
      { entries: [] }
    );
    calls++;
    sample();
  }
  assert(up.bytes() < 100 * MiB && down.bytes() < 100 * MiB);
  upGate.resolve();
  downGate.resolve();
  let finished = false,
    httpChunksDuringBulk = 0;
  const download = http("/download", () => {
    if (!finished) httpChunksDuringBulk++;
  });
  void transfers.then(() => {
    finished = true;
  });
  while (!finished) {
    await c.client.call("engine.list", { refresh: false }, { timeoutMs: null });
    calls++;
    sample();
  }
  await transfers;
  assert.equal(up.bytes(), 100 * MiB);
  assert.equal(down.bytes(), 100 * MiB);
  assert.equal(await download, 40 * MiB);
  assert(httpBackpressure > 0);
  assert(httpChunksDuringBulk > 0);
  console.error("phase: bulk complete; graceful close");
  c.io.end();
  await once(c.io, "close");
  console.error("phase: disconnects");
  for (const mode of ["cut", "silent"] as const)
    for (const side of ["client", "server"] as const) {
      const next = deferred<ReturnType<typeof serverPeer>>();
      onAttach = next.resolve;
      const peer = (await dial())!,
        server = await next.promise;
      server.holdCalls();
      const gate = deferred(),
        target = sink(gate);
      const rx = server.streams.receive("cut", target.io);
      const tx = peer.client.streams.send("cut", source(100 * MiB));
      const call = peer.client.call(
        "engine.list",
        { refresh: false },
        { timeoutMs: null }
      );
      const failures = [rx, tx, call].map((p) =>
        assert.rejects(p, (e: any) => e.code === "unavailable")
      );
      await Promise.all([target.started.promise, server.called.promise]);
      const closes = [peer.io, server.io].map(
        (io) => new Promise<void>((resolve) => io.once("close", resolve))
      );
      if (mode === "cut") (side === "client" ? peer.ws : server.ws).terminate();
      else {
        const clock = new ManualClock();
        const watched = side === "client" ? peer : server;
        idleDeadline(watched.ws, watched.io, clock, 60_000);
        peer.ws.blackholed = true;
        server.ws.blackholed = true;
        const dropped = once(watched.ws, "dropped");
        watched.ws.send("blackhole probe");
        await dropped;
        assert(!peer.ws.closed && !server.ws.closed);
        clock.advance(59_999);
        assert(!watched.io.destroyed);
        clock.advance(1);
        assert(watched.io.destroyed);
        await Promise.all([...failures, ...closes]);
        assert.equal(clock.pending, 0);
      }
      console.error(`phase: ${side} cut issued`);
      await Promise.all([...failures, ...closes]);
      console.error(`phase: ${side} cut settled`);
      gate.resolve();
    }
  console.log(
    JSON.stringify({
      runtime: versions,
      serverKind,
      clientKind,
      cleanup:
        "harness terminates isolated server process after result; graceful server shutdown not proved",
      maxUpSink,
      maxDownSink,
      socketPeak,
      readPeak,
      writePeak,
      socketCap: SOCKET_CAP,
      socketPeakObserved: socketPeak > 0,
      socketCounterLimit:
        socketPeak === 0
          ? "native exposed queue stayed zero; cannot prove native queue counter fidelity under congestion"
          : "nonzero exposed queue observed",
      overflowGuardCases: [
        "outbound bufferedAmount exceeded",
        "inbound adapter queue exceeded",
      ],
      overflowPolicy:
        "fail connection above 2 MiB encoded outbound queue or inbound adapter queue; no polling",
      outcome: "full-carrier-proof",
      itemStatus: {
        "custom-ca": "passed",
        frames: "passed",
        "bulk+calls": "passed",
        "disconnect-both": "passed",
        identity: "passed",
        HTTP: "passed",
      },
      adapterRequires: [
        "allowHalfOpen:false",
        "WebSocket close -> Duplex destroy",
        "Duplex end -> WebSocket close",
      ],
      silentLoss:
        "client and server: blackholed carrier, no FIN; injected 60s idle deadline; pending calls/transfers reject unavailable",
      untested: ["graceful server shutdown", "macOS"],
      callsDuringBulk: calls,
      maxAdapterAndWsBytes: maxBuffered,
      adapterCounterEvidence:
        "measured peak only; each socket and readable queue guarded at 2 MiB",
      streamWindow: STREAM_WINDOW,
      eachDirectionBytes: 100 * MiB,
      httpBytes: 40 * MiB,
      httpBackpressure,
      httpChunksDuringBulk,
      items: [
        "CA",
        "frames",
        "bulk+calls",
        "disconnect-both",
        "identity",
        "HTTP",
      ],
    })
  );
} catch (error) {
  if (
    clientKind !== "ws" ||
    phase !== "custom-ca" ||
    typeof Bun === "undefined" ||
    !isTlsFailure(error)
  )
    throw error;
  console.log(
    JSON.stringify({
      runtime: versions,
      serverKind,
      clientKind,
      cleanup:
        "harness terminates isolated server process after result; graceful server shutdown not proved",
      outcome: "ws-ca-gate-failed",
      gateFailure: { item: "custom-ca", ...tlsError(error) },
    })
  );
}
// Harness awaits the result line, stops this owned PID and removes its files.
