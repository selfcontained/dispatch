// Reference upstream "dev server" for the preview transport proof. It always
// runs under Node's own `node:http` (a well-behaved, independent HTTP/1.1 +
// WebSocket implementation), whatever runtime the code under test uses.
//
// Prints `{"port":N}` once listening. DECOY_PORT names the controller-side
// decoy port the proxy believes is the target, for redirect rewriting.
import { createHash } from "node:crypto";
import http from "node:http";

const decoyPort = Number(process.env.DECOY_PORT);
const stats = {
  connections: 0,
  requests: 0,
  sse: { total: 0, written: 0, drainWaits: 0, done: false },
  ws: { upgrades: 0, headBytes: 0, received: [] },
  seen: [],
};

const server = http.createServer((req, res) => {
  stats.requests++;
  stats.seen.push({
    url: req.url,
    host: req.headers.host,
    cookie: req.headers.cookie ?? null,
    origin: req.headers.origin ?? null,
    referer: req.headers.referer ?? null,
    forwarded: req.headers["x-forwarded-for"] ?? null,
    connectionId: req.socket.connectionId,
  });
  if (req.url === "/__stats") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(stats));
    return;
  }
  if (req.url?.startsWith("/hello")) {
    const body = JSON.stringify({
      url: req.url,
      host: req.headers.host,
      cookie: req.headers.cookie ?? null,
      connectionId: req.socket.connectionId,
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "upstream=1; Path=/",
      "strict-transport-security": "max-age=31536000",
      "x-frame-options": "SAMEORIGIN",
      "content-security-policy": "frame-ancestors 'self'",
      "access-control-allow-origin": "https://evil.example",
      "access-control-allow-credentials": "true",
      "cache-control": "public, max-age=600",
    });
    res.end(body);
    return;
  }
  if (req.url === "/chunked") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("alpha-");
    setTimeout(() => res.end("omega"), 10);
    return;
  }
  if (req.url === "/redirect") {
    res.writeHead(302, {
      location: `http://127.0.0.1:${decoyPort}/landing?x=1`,
    });
    res.end();
    return;
  }
  if (req.url === "/echo-body" && req.method === "POST") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(Buffer.concat(chunks));
    });
    return;
  }
  if (req.url?.startsWith("/sse")) {
    const total = Number(
      new URL(req.url, "http://x").searchParams.get("bytes")
    );
    stats.sse = { total, written: 0, drainWaits: 0, done: false };
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    let seq = 0;
    const pad = "x".repeat(1000);
    const pump = () => {
      while (stats.sse.written < total) {
        const event = `id: ${seq}\ndata: ${seq} ${pad}\n\n`;
        seq++;
        stats.sse.written += Buffer.byteLength(event);
        if (!res.write(event)) {
          stats.sse.drainWaits++;
          res.once("drain", pump);
          return;
        }
      }
      stats.sse.done = true;
      res.end();
    };
    pump();
    return;
  }
  res.writeHead(404);
  res.end("missing");
});

let nextConnection = 1;
server.on("connection", (socket) => {
  stats.connections++;
  socket.connectionId = nextConnection++;
});

// Minimal RFC 6455 server side: text frames only, enough for HMR traffic.
function frame(text) {
  const payload = Buffer.from(text);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

function decodeFrames(state, chunk, onText) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  for (;;) {
    const b = state.buffer;
    if (b.length < 2) return;
    let len = b[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2);
      offset = 4;
    }
    const masked = (b[1] & 0x80) !== 0;
    const total = offset + (masked ? 4 : 0) + len;
    if (b.length < total) return;
    const mask = masked ? b.subarray(offset, offset + 4) : null;
    const data = Buffer.from(b.subarray(offset + (masked ? 4 : 0), total));
    if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    state.buffer = b.subarray(total);
    onText(b[0] & 0x0f, data.toString());
  }
}

server.on("upgrade", (req, socket, head) => {
  stats.ws.upgrades++;
  stats.ws.headBytes += head.length;
  const offered = (req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((p) => p.trim());
  if (!offered.includes("vite-hmr")) {
    socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  const accept = createHash("sha1")
    .update(
      `${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
    )
    .digest("base64");
  // 101 head and the first server frame leave in one write (coalesced).
  socket.write(
    Buffer.concat([
      Buffer.from(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          "Sec-WebSocket-Protocol: vite-hmr\r\n" +
          "Set-Cookie: ws=1\r\n" +
          `X-Upstream-Host: ${req.headers.host}\r\n` +
          `X-Upstream-Origin: ${req.headers.origin ?? ""}\r\n` +
          `X-Upstream-Cookie: ${req.headers.cookie ?? "none"}\r\n\r\n`
      ),
      frame(JSON.stringify({ type: "connected" })),
    ])
  );
  const state = { buffer: Buffer.alloc(0) };
  const onData = (chunk) =>
    decodeFrames(state, chunk, (opcode, text) => {
      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      stats.ws.received.push(text);
      socket.write(frame(JSON.stringify({ type: "echo", data: text })));
    });
  if (head.length) onData(head);
  socket.on("data", onData);
  socket.on("error", () => {});
});

server.keepAliveTimeout = 30_000;
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
});
process.on("SIGTERM", () => process.exit(0));
