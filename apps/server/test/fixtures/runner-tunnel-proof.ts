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
import { Readable, Writable } from "node:stream";
import Fastify from "fastify";
import fastifyPackage from "fastify/package.json" with { type: "json" };
import websocketPackage from "@fastify/websocket/package.json" with { type: "json" };
import wsPackage from "ws/package.json" with { type: "json" };
import websocket from "@fastify/websocket";
import WebSocket, { createWebSocketStream } from "ws";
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
const pem = (name: string) => readFileSync(`${dir}/${name}.pem`, "utf8");
const ca = pem("ca"),
  cert = pem("server"),
  key = pem("server-key");
const identity = new X509Certificate(cert);
const fingerprint = createHash("sha256").update(identity.raw).digest("hex");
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
const message = async (ws: WebSocket) =>
  JSON.parse(String((await once(ws, "message"))[0]));
const source = (size: number) =>
  Readable.from(
    (function* () {
      for (let n = 0; n < size; n += STREAM_CHUNK)
        yield Buffer.alloc(Math.min(STREAM_CHUNK, size - n), 0x5a);
    })()
  );
// ws deliberately leaves the Duplex half alive on a remote close when writes
// remain queued. The runner protocol owns no half-open connections: propagate
// the carrier close to the Duplex so real FlowStreams/pending calls reject.
let observedBufferPeak = 0;
function adapter(ws: WebSocket) {
  const io = createWebSocketStream(ws, { allowHalfOpen: false });
  const observe = () => {
    observedBufferPeak = Math.max(observedBufferPeak, buffered(ws, io));
    assert(observedBufferPeak <= 4 * CONNECTION_WINDOW);
  };
  const write = io._write;
  io._write = (chunk, encoding, done) => {
    observe();
    write.call(io, chunk, encoding, (error) => {
      observe();
      done(error);
    });
    observe();
  };
  io.on("data", observe);
  ws.once("close", () => io.destroy());
  return io;
}
let origin = "",
  revoked = false,
  epoch = 0;
const app = Fastify({ https: { key, cert } });
await app.register(websocket);
const attached = deferred<ReturnType<typeof serverPeer>>();
let onAttach = attached.resolve;
function serverPeer(ws: WebSocket) {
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
app.get("/runner/v1/tunnel", { websocket: true }, (ws) => {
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
      createHash("sha256").update(presented.raw).digest("hex") ===
        fingerprint && hello.registration === "runner-test";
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
});
origin = await app.listen({ host: "127.0.0.1", port: 0 });
const connections: WebSocket[] = [];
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
  const ws = new WebSocket(
    origin.replace("https:", "wss:") + "/runner/v1/tunnel",
    "dispatch-runner.2",
    { ca: trust, rejectUnauthorized: true }
  );
  connections.push(ws);
  ws.on("error", () => {});
  const closed = new Promise<void>((resolve) => ws.once("close", resolve));
  try {
    await once(ws, "open");
  } finally {
    ws.close();
    await closed;
  }
}
let replay: any;
async function dial(mode = "valid") {
  const ws = new WebSocket(
    origin.replace("https:", "wss:") + "/runner/v1/tunnel",
    "dispatch-runner.2",
    { ca, rejectUnauthorized: true }
  );
  connections.push(ws);
  ws.on("error", () => {});
  // Install message observer before open; challenge can arrive in the same turn.
  const challenge = message(ws);
  const { nonce } = await challenge;
  const hello =
    mode === "replay"
      ? replay
      : {
          type: "hello",
          registration: "runner-test",
          cert,
          contract: { min: 2, max: 2 },
          build: { version: "stage0", revision: "test" },
          sig: sign(
            "sha256",
            payload(nonce, origin, "runner-test"),
            mode === "wrong-key" ? wrongKey : key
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
      mode === "revoked" ? "revoked" : "bad_signature"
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
function buffered(ws: WebSocket, io: ReturnType<typeof createWebSocketStream>) {
  // Public byte counters: adapter read/write queues plus WS outbound queue.
  return io.readableLength + io.writableLength + ws.bufferedAmount;
}
async function http(path: string) {
  return new Promise<number>((resolve, reject) => {
    const req = get(
      origin + path,
      { ca, rejectUnauthorized: true, agent: false },
      async (res) => {
        try {
          assert.equal(res.statusCode, 200);
          let bytes = 0;
          for await (const chunk of res) bytes += chunk.length;
          resolve(bytes);
        } catch (error) {
          reject(error);
        }
      }
    );
    req.on("error", reject);
  });
}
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
    calls = 0;
  const sample = () => {
    maxBuffered = Math.max(
      maxBuffered,
      observedBufferPeak,
      buffered(c.ws, c.io),
      buffered(s.ws, s.io)
    );
    // Base64 + JSON plus adapter/WS accounting duplication. No RSS heuristic.
    assert(maxBuffered <= 4 * CONNECTION_WINDOW);
    assert(up.io.writableLength <= STREAM_WINDOW);
    assert(down.io.writableLength <= STREAM_WINDOW);
  };
  c.io.on("data", sample);
  s.io.on("data", sample);
  await Promise.all([up.started.promise, down.started.promise]);
  const download = http("/download");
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
  let finished = false;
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
  console.error("phase: bulk complete; graceful close");
  c.ws.close();
  await once(c.io, "close");
  console.error("phase: disconnects");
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
    (side === "client" ? peer.ws : server.ws).terminate();
    console.error(`phase: ${side} cut issued`);
    await Promise.all([...failures, ...closes]);
    console.error(`phase: ${side} cut settled`);
    gate.resolve();
  }
  console.log(
    JSON.stringify({
      runtime: versions,
      outcome: "ws-full-proof",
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
      ],
      untested: ["silent network drop without FIN; ping/pong liveness"],
      callsDuringBulk: calls,
      maxAdapterAndWsBytes: maxBuffered,
      adapterBound: 4 * CONNECTION_WINDOW,
      streamWindow: STREAM_WINDOW,
      eachDirectionBytes: 100 * MiB,
      httpBytes: 40 * MiB,
      httpBackpressure,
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
    phase !== "custom-ca" ||
    typeof Bun === "undefined" ||
    !isTlsFailure(error)
  )
    throw error;
  // Gate required by the design: preserve the standard ws failure unchanged;
  // try ONLY its failing TLS item with both native server and native client.
  const fallback = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key, cert },
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("not upgraded", { status: 400 });
    },
    websocket: {
      message(ws, data) {
        ws.send(data);
      },
    },
  });
  try {
    const url = `wss://127.0.0.1:${fallback.port}/`;
    async function nativeDial(trust: string, accepted: boolean) {
      const socket = new globalThis.WebSocket(url, {
        tls: { ca: trust, rejectUnauthorized: true },
      });
      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve(), { once: true })
      );
      const opened = new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener(
          "error",
          (event) => reject(new Error((event as ErrorEvent).message)),
          { once: true }
        );
      });
      if (accepted) {
        await opened;
        const echoed = new Promise<string>((resolve) =>
          socket.addEventListener(
            "message",
            (event) => resolve(String(event.data)),
            { once: true }
          )
        );
        socket.send("CA-only trust");
        assert.equal(await echoed, "CA-only trust");
        socket.close();
      } else await assert.rejects(opened, /TLS handshake failed/);
      await closed;
    }
    await nativeDial(ca, true);
    await nativeDial(pem("wrong-ca"), false);
    console.log(
      JSON.stringify({
        runtime: versions,
        outcome: "ws-failed-fallback-tls-only",
        itemStatus: {
          "custom-ca": "failed",
          frames: "untested",
          "bulk+calls": "untested",
          "disconnect-both": "untested",
          identity: "untested",
          HTTP: "untested",
          "native-fallback-TLS": "passed",
        },
        gateFailure: {
          item: "custom-ca",
          error: tlsError(error).message,
          code: tlsError(error).code,
          reproduction:
            "Fastify({https:{key,cert}}) + @fastify/websocket; new ws(wssURL, protocol, {ca, rejectUnauthorized:true})",
          untested: [
            "frames",
            "bulk+calls",
            "disconnect-both",
            "identity",
            "HTTP",
          ],
        },
        fallback: {
          server: "Bun.serve",
          client: "native WebSocket",
          item: "custom-ca + wrong-ca + echo",
          pass: true,
        },
      })
    );
  } finally {
    await fallback.stop(true);
  }
} finally {
  for (const ws of connections)
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
  await app.close();
}
