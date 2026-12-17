import net from "node:net";
import { duplexPair } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { BrowserListener } from "../../src/previews/browser-listener.js";
import { createPreviewForwarder } from "../../src/previews/preview-forwarder.js";
import {
  StreamHttpClient,
  type ConnectStream,
} from "../../src/previews/stream-http-client.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function stack(refuse = false) {
  const requests: string[] = [];
  let connects = 0;
  const connect: ConnectStream = async () => {
    connects++;
    if (refuse) throw new Error("forbidden");
    const [client, server] = duplexPair();
    server.on("data", (chunk: Buffer) => {
      requests.push(chunk.toString());
      server.write(
        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:5173/next\r\nSet-Cookie: a=1\r\nContent-Length: 0\r\n\r\n"
      );
    });
    return { stream: client, lease: { pid: 1, startTime: "t" } };
  };
  const client = new StreamHttpClient({ connectStream: connect });
  const listener: BrowserListener = new BrowserListener({
    tls: null,
    listenHosts: ["127.0.0.1"],
    handler: createPreviewForwarder({
      client,
      target: { host: "127.0.0.1", port: 5173 },
      allowedHostnames: ["127.0.0.1"],
      listenerPort: () => listener.port,
      authenticate: async (req) =>
        req.headers.some(
          ([n, v]) => n.toLowerCase() === "cookie" && v.includes("s=1")
        )
          ? null
          : { status: 401 },
    }),
  });
  const { port } = await listener.listen();
  cleanups.push(
    () => client.close(),
    () => listener.close()
  );
  const send = async (raw: string) => {
    const socket = net.connect(port, "127.0.0.1");
    cleanups.push(() => socket.destroy());
    let data = "";
    socket.on("data", (d) => (data += d));
    socket.write(raw.replaceAll("{port}", String(port)));
    await expect.poll(() => data.includes("\r\n\r\n")).toBe(true);
    return data;
  };
  return { send, requests, connects: () => connects };
}

it("validates, authenticates, rewrites and forwards over the stream client", async () => {
  const { send, requests } = await stack();
  const res = await send(
    "GET /app HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: s=1; x=2\r\nOrigin: http://127.0.0.1:{port}\r\n\r\n"
  );
  expect(res).toMatch(/^HTTP\/1\.1 302 Found\r\n/);
  expect(res).toMatch(/Location: http:\/\/127\.0\.0\.1:\d+\/next\r\n/);
  expect(res).not.toContain("5173");
  expect(res).not.toMatch(/set-cookie/i);
  expect(res).toContain("Cache-Control: no-store");
  expect(requests[0]).toMatch(
    /^GET \/app HTTP\/1\.1\r\nHost: 127\.0\.0\.1:5173\r\nOrigin: http:\/\/127\.0\.0\.1:5173\r\n\r\n$/
  );
});

it("refuses bad Host, cross-origin writes and missing sessions before dialing", async () => {
  const { send, connects } = await stack();
  expect(
    await send(
      "GET / HTTP/1.1\r\nHost: evil.example:{port}\r\nCookie: s=1\r\n\r\n"
    )
  ).toMatch(/^HTTP\/1\.1 403/);
  expect(
    await send("GET / HTTP/1.1\r\nHost: 127.0.0.1:1\r\nCookie: s=1\r\n\r\n")
  ).toMatch(/^HTTP\/1\.1 421/);
  expect(
    await send(
      "POST / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: s=1\r\nContent-Length: 0\r\n\r\n"
    )
  ).toMatch(/^HTTP\/1\.1 403/);
  expect(
    await send("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n")
  ).toMatch(/^HTTP\/1\.1 401/);
  expect(connects()).toBe(0);
});

it("answers 502 when the tunnel refuses", async () => {
  const { send, connects } = await stack(true);
  expect(
    await send(
      "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: s=1\r\n\r\n"
    )
  ).toMatch(/^HTTP\/1\.1 502/);
  expect(connects()).toBe(1);
});
