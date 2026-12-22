import net from "node:net";
import { duplexPair } from "node:stream";
import zlib from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { BrowserListener } from "../../src/previews/browser-listener.js";
import { helperTag } from "../../src/previews/helper-injection.js";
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
    if (refuse) throw new Error("refused");
    const [client, server] = duplexPair();
    server.on("data", (chunk: Buffer) => {
      requests.push(chunk.toString());
      server.write(
        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:5173/next\r\nSet-Cookie: a=1\r\nContent-Length: 0\r\n\r\n"
      );
    });
    return { stream: client };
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

async function htmlStack(
  response: Buffer,
  options: { origins?: string[]; script?: Buffer | null } = {}
) {
  const requests: string[] = [];
  const connect: ConnectStream = async () => {
    const [client, server] = duplexPair();
    server.on("data", (chunk: Buffer) => {
      requests.push(chunk.toString());
      server.write(response);
    });
    return { stream: client };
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
      helper: {
        script: () =>
          options.script === undefined
            ? Buffer.from("/*helper*/")
            : options.script,
        controllerOrigins: () => options.origins ?? ["http://127.0.0.1:6767"],
      },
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
    const chunks: Buffer[] = [];
    let ended = false;
    socket.on("data", (d: Buffer) => chunks.push(d));
    socket.on("end", () => (ended = true));
    socket.write(
      raw
        .replaceAll("{port}", String(port))
        .replace("\r\n\r\n", "\r\nConnection: close\r\n\r\n")
    );
    await expect.poll(() => ended).toBe(true);
    const all = Buffer.concat(chunks);
    const split = all.indexOf("\r\n\r\n");
    return {
      head: all.subarray(0, split).toString(),
      raw: all.subarray(split + 4),
    };
  };
  return { send, requests };
}

const NAVIGATE =
  "GET /app HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe\r\nSec-Fetch-Site: cross-site\r\nAccept-Encoding: gzip, deflate, br, zstd, compress\r\n\r\n";

function dechunk(raw: Buffer): string {
  let out = "";
  let rest = raw.toString("latin1");
  for (;;) {
    const line = rest.indexOf("\r\n");
    const size = parseInt(rest.slice(0, line), 16);
    if (!size) return Buffer.from(out, "latin1").toString();
    out += rest.slice(line + 2, line + 2 + size);
    rest = rest.slice(line + 4 + size);
  }
}

it("injects the helper into a gzipped HTML navigation and re-frames it", async () => {
  const html = Buffer.from("<!doctype html><html><head><title>x</title>");
  const gz = zlib.gzipSync(html);
  const { send, requests } = await htmlStack(
    Buffer.concat([
      Buffer.from(
        `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Encoding: gzip\r\nETag: "a"\r\nCache-Control: max-age=3600\r\nLast-Modified: Tue, 22 Dec 2026 10:00:00 GMT\r\nContent-Security-Policy: script-src 'self'\r\nContent-Length: ${gz.length}\r\n\r\n`
      ),
      gz,
    ])
  );
  const { head, raw } = await send(NAVIGATE);
  expect(requests[0]).toMatch(
    /\r\nAccept-Encoding: gzip, deflate, br(, zstd)?\r\n/
  );
  expect(head).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
  expect(head).toContain("Transfer-Encoding: chunked");
  expect(head).not.toMatch(
    /content-encoding|content-length|etag|last-modified|max-age/i
  );
  // The tag carries this preview's current origins: never cached.
  expect(head).toContain("Cache-Control: no-store");
  expect(head).toContain("Content-Security-Policy: script-src 'self'");
  expect(dechunk(raw)).toBe(
    `<!doctype html><html><head>${helperTag(["http://127.0.0.1:6767"])}<title>x</title>`
  );
});

it("forwards subresources, fetches and helper-less previews untouched", async () => {
  const js =
    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 6\r\n\r\n<head>";
  const fetchStack = await htmlStack(Buffer.from(js));
  const fetched = await fetchStack.send(
    "GET /partial HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\nSec-Fetch-Site: same-origin\r\nAccept-Encoding: gzip, zstd\r\n\r\n"
  );
  expect(fetched.head).toContain("Content-Length: 6");
  expect(fetched.raw.toString()).toBe("<head>");
  expect(fetchStack.requests[0]).toContain("Accept-Encoding: gzip, zstd");

  const noOrigins = await htmlStack(Buffer.from(js), { origins: [] });
  expect((await noOrigins.send(NAVIGATE)).raw.toString()).toBe("<head>");

  const noScript = await htmlStack(Buffer.from(js), { script: null });
  expect((await noScript.send(NAVIGATE)).raw.toString()).toBe("<head>");
});

it("serves the helper itself and never forwards its path", async () => {
  const { send, requests } = await htmlStack(Buffer.from(""));
  const { head, raw } = await send(
    "GET /__dispatch/preview-helper.js?v=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Mode: no-cors\r\nSec-Fetch-Dest: script\r\nSec-Fetch-Site: same-origin\r\n\r\n"
  );
  expect(head).toMatch(/^HTTP\/1\.1 200/);
  expect(head).toContain("Content-Type: text/javascript; charset=utf-8");
  expect(head).toContain("X-Content-Type-Options: nosniff");
  expect(raw.toString()).toBe("/*helper*/");
  const missing = await htmlStack(Buffer.from(""), { script: null });
  expect(
    (
      await missing.send(
        "GET /__dispatch/preview-helper.js HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Site: same-origin\r\n\r\n"
      )
    ).head
  ).toMatch(/^HTTP\/1\.1 404/);
  expect(requests).toEqual([]);
  expect(missing.requests).toEqual([]);
});
