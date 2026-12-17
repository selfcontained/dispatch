/**
 * Browser-facing HTTP/1.1 + WebSocket listener for preview ports.
 *
 * Built on raw `tls.createServer` / `net.createServer` with the strict framing
 * in `http1.ts`, not `https.createServer`: on Bun 1.3.13 (and compiled Bun) an
 * `upgrade` socket from `https.createServer` silently drops a 101 written
 * after async auth, and `http2.createSecureServer({ allowHTTP1 })` refuses
 * HTTP/1.1-only ALPN. Raw TLS sockets behave identically on Node and Bun, so
 * one code path serves every runtime.
 *
 * One ephemeral port is bound once and reused across every configured listen
 * host. Handlers get a parsed request, an async `authorize` hook that runs
 * before anything is forwarded (the socket stays paused meanwhile), and
 * explicit `respond` / `accept` / `reject` primitives.
 */
import net from "node:net";
import { Readable, type Duplex } from "node:stream";
import tls from "node:tls";
import { tombstoneResponse } from "./header-hygiene.js";
import {
  bodyFraming,
  ByteReader,
  chunkFrame,
  generatorReadable,
  getHeader,
  hasHeaderToken,
  headerValues,
  HttpFramingError,
  LAST_CHUNK,
  parseHeaderLines,
  serializeHead,
  STATUS_TEXT,
  withoutHeaders,
  writeAndDrain,
  spliceDuplex,
  type BodyFraming,
  type HeaderList,
} from "./http1.js";

export interface ListenerTls {
  cert: Buffer | string;
  key: Buffer | string;
}

export interface BrowserRequest {
  method: string;
  /** Origin-form target as sent (`/path?query`). */
  target: string;
  httpVersion: "1.0" | "1.1";
  headers: HeaderList;
  secure: boolean;
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  webSocket: boolean;
  /** Request body bytes (empty for upgrades and bodiless requests). */
  body: Readable;
  /** Declared length, 0 when bodiless, null for chunked. */
  bodyLength: number | null;
  /** Aborts when the browser connection closes before the exchange ends. */
  signal: AbortSignal;
  /**
   * Label this request's connection (e.g. with the credential it presented)
   * so `destroyTagged` can cut it, upgrades included.
   */
  tagConnection(tag: string): void;
}

export interface ResponseInit {
  status: number;
  statusText?: string;
  headers?: HeaderList;
  body?: Buffer | string | Readable | null;
  /** Exact length of a Readable body; null/undefined sends it chunked. */
  bodyLength?: number | null;
}

export type Denial = ResponseInit;

export interface HttpExchange {
  readonly request: BrowserRequest;
  readonly responded: boolean;
  respond(init: ResponseInit): Promise<void>;
}

export interface WsUpgradeExchange {
  readonly request: BrowserRequest;
  /** Bytes the browser sent after its handshake head. */
  readonly head: Buffer;
  /**
   * Complete the upgrade: write the 101 (plus `upstreamHead`) to the browser,
   * forward the browser's head bytes, and splice the two streams.
   */
  accept(init: { headers: HeaderList; stream: Duplex; head?: Buffer }): void;
  reject(init: ResponseInit): Promise<void>;
}

export interface BrowserHandler {
  /** Runs before any forwarding; return a response to refuse the request. */
  authorize?(request: BrowserRequest): Promise<Denial | null> | Denial | null;
  onHttpRequest(exchange: HttpExchange): Promise<void>;
  onWsUpgrade(exchange: WsUpgradeExchange): Promise<void>;
}

export interface BrowserListenerOptions {
  /** null serves plain HTTP (direct HTTP dev stacks). */
  tls: ListenerTls | null;
  /** Numeric IPs; the first successful bind picks the port the rest reuse. */
  listenHosts: string[];
  /** Fixed port; default 0 (ephemeral). */
  port?: number;
  handler: BrowserHandler;
  maxHeaderBytes?: number;
  headersTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  maxConnections?: number;
  /** How long `close()` lets in-flight exchanges finish. Default 5s. */
  drainTimeoutMs?: number;
  onError?: (error: unknown, context: string) => void;
}

export interface ListenResult {
  port: number;
  hosts: string[];
  failed: Array<{ host: string; error: Error }>;
}

interface ConnectionState {
  socket: Duplex;
  phase: "idle" | "active" | "upgraded";
  tags: Set<string>;
}

const LISTENER_OWNED = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "upgrade",
  "trailer",
];

const REQUEST_LINE =
  /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) ([^\s\x00-\x1f\x7f]+) HTTP\/1\.([01])$/;

function bareHost(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

function errorOf(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export class BrowserListener {
  private readonly options: BrowserListenerOptions;
  private servers: net.Server[] = [];
  private readonly connections = new Set<ConnectionState>();
  private boundPort = 0;
  private tombstone = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: BrowserListenerOptions) {
    if (!options.listenHosts.length)
      throw new Error("BrowserListener needs at least one listen host");
    for (const host of options.listenHosts)
      if (!net.isIP(bareHost(host)))
        throw new Error(`Listen host must be an IP literal: ${host}`);
    this.options = options;
  }

  get port(): number {
    return this.boundPort;
  }

  get secure(): boolean {
    return this.options.tls !== null;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  /** Every tag on a currently open connection. */
  connectionTags(): Set<string> {
    const tags = new Set<string>();
    for (const conn of this.connections)
      for (const tag of conn.tags) tags.add(tag);
    return tags;
  }

  /** Destroy every open connection carrying `tag`, now. */
  destroyTagged(tag: string): number {
    let count = 0;
    for (const conn of this.connections)
      if (conn.tags.has(tag)) {
        conn.socket.destroy();
        count++;
      }
    return count;
  }

  /** Destroy every open connection now; the listener stays bound. */
  destroyConnections(): void {
    for (const conn of this.connections) conn.socket.destroy();
  }

  /** Serve `410 Gone` + `Clear-Site-Data` to everything, then close. */
  setTombstone(enabled: boolean): void {
    this.tombstone = enabled;
  }

  /** Swap certificates on a renewed TLS context without rebinding. */
  updateTls(next: ListenerTls): void {
    if (!this.options.tls) throw new Error("Listener is plain HTTP");
    this.options.tls = next;
    for (const server of this.servers)
      (server as tls.Server).setSecureContext({
        cert: next.cert,
        key: next.key,
      });
  }

  async listen(): Promise<ListenResult> {
    if (this.servers.length) throw new Error("Already listening");
    const hosts = this.options.listenHosts.map(bareHost);
    // A lone "::" is dual-stack (as Fastify binds it); only pin IPv6-only when
    // IPv4 addresses are bound by their own listeners.
    const separateIpv4 = hosts.some((h) => net.isIP(h) === 4);
    for (let attempt = 0; attempt < 3; attempt++) {
      let port = this.options.port ?? 0;
      const servers: net.Server[] = [];
      const bound: string[] = [];
      const failed: Array<{ host: string; error: Error }> = [];
      let collided = false;
      for (const host of hosts) {
        const server = this.createServer();
        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(
              {
                host,
                port,
                ipv6Only: net.isIP(host) === 6 && separateIpv4,
                exclusive: true,
              },
              () => {
                server.off("error", reject);
                resolve();
              }
            );
          });
        } catch (error) {
          server.close();
          const err = errorOf(error);
          if (
            (err as NodeJS.ErrnoException).code === "EADDRINUSE" &&
            servers.length &&
            (this.options.port ?? 0) === 0
          ) {
            // The ephemeral port is taken on another interface: start over.
            collided = true;
            break;
          }
          failed.push({ host, error: err });
          continue;
        }
        if (port === 0) port = (server.address() as net.AddressInfo).port;
        server.on("error", (error) => this.report(error, "listener"));
        servers.push(server);
        bound.push(host);
      }
      if (collided) {
        await Promise.all(servers.map((server) => closeServer(server)));
        continue;
      }
      if (!servers.length)
        throw new AggregateError(
          failed.map((entry) => entry.error),
          "Preview listener could not bind any host"
        );
      if (this.closing) {
        await Promise.all(servers.map((server) => closeServer(server)));
        throw new Error("Listener closed while binding");
      }
      this.servers = servers;
      this.boundPort = port;
      return { port, hosts: bound, failed };
    }
    throw new Error("Preview listener port collided on every attempt");
  }

  /**
   * Stop accepting, close idle keep-alive sockets now, let active exchanges
   * and upgrades drain, then destroy whatever remains.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      const closing = this.servers.map((server) => closeServer(server));
      for (const conn of this.connections)
        if (conn.phase === "idle") conn.socket.destroy();
      const deadline = Date.now() + (this.options.drainTimeoutMs ?? 5_000);
      while (this.connections.size && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25));
      for (const conn of this.connections) conn.socket.destroy();
      await Promise.all(closing);
    })();
    return this.closePromise;
  }

  private report(error: unknown, context: string) {
    this.options.onError?.(error, context);
  }

  private createServer(): net.Server {
    const onSocket = (socket: net.Socket) => {
      void this.serve(socket).catch((error) => {
        this.report(error, "connection");
        socket.destroy();
      });
    };
    let server: net.Server;
    if (this.options.tls) {
      const tlsServer = tls.createServer(
        {
          cert: this.options.tls.cert,
          key: this.options.tls.key,
          ALPNProtocols: ["http/1.1"],
          handshakeTimeout: this.options.handshakeTimeoutMs ?? 10_000,
        },
        onSocket
      );
      tlsServer.on("tlsClientError", (error, socket) => {
        socket.destroy();
        void error;
      });
      server = tlsServer;
    } else {
      server = net.createServer(onSocket);
    }
    server.maxConnections = this.options.maxConnections ?? 256;
    return server;
  }

  private async serve(socket: net.Socket): Promise<void> {
    const state: ConnectionState = { socket, phase: "idle", tags: new Set() };
    this.connections.add(state);
    socket.on("error", () => {});
    socket.once("close", () => this.connections.delete(state));
    socket.setNoDelay?.(true);
    if (this.closing) {
      socket.destroy();
      return;
    }
    const reader = new ByteReader(socket);
    const maxHeaderBytes = this.options.maxHeaderBytes ?? 32 * 1024;
    const headersTimeoutMs = this.options.headersTimeoutMs ?? 30_000;
    const keepAliveTimeoutMs = this.options.keepAliveTimeoutMs ?? 5_000;
    let first = true;
    for (;;) {
      state.phase = "idle";
      if (this.closing || socket.destroyed) break;
      let raw: string | null;
      try {
        raw = await reader.readHead({
          maxBytes: maxHeaderBytes,
          status: 400,
          firstByteTimeoutMs: first ? headersTimeoutMs : keepAliveTimeoutMs,
          timeoutMs: headersTimeoutMs,
          skipLeadingCrlf: true,
        });
      } catch (error) {
        const silent =
          error instanceof HttpFramingError &&
          error.code === "head_timeout" &&
          reader.buffered === 0;
        if (!silent && !socket.destroyed)
          await this.writeSimple(
            socket,
            error instanceof HttpFramingError ? error.status : 400
          );
        break;
      }
      if (raw === null) break;
      first = false;
      state.phase = "active";
      const keepGoing = await this.exchange(socket, state, reader, raw);
      if (!keepGoing) return;
    }
    endSocket(socket);
  }

  /** Handle one request; true when the connection may carry another. */
  private async exchange(
    socket: net.Socket,
    state: ConnectionState,
    reader: ByteReader,
    raw: string
  ): Promise<boolean> {
    const [requestLine, ...lines] = raw.split("\r\n");
    const match = REQUEST_LINE.exec(requestLine);
    let headers: HeaderList;
    let framing: BodyFraming;
    try {
      if (!match) throw new HttpFramingError("Bad request line", 400);
      headers = parseHeaderLines(lines, 400);
      framing = bodyFraming(headers, 400, "none");
    } catch (error) {
      await this.writeSimple(
        socket,
        error instanceof HttpFramingError ? error.status : 400
      );
      return false;
    }
    const [, method, target, minor] = match;
    const httpVersion = minor === "1" ? "1.1" : "1.0";
    const hosts = headerValues(headers, "host");
    if (
      method === "CONNECT" ||
      !target.startsWith("/") ||
      hosts.length > 1 ||
      (httpVersion === "1.1" && hosts.length !== 1)
    ) {
      await this.writeSimple(socket, 400);
      return false;
    }
    const upgrade = headerValues(headers, "upgrade");
    const webSocket =
      upgrade.length > 0 &&
      method === "GET" &&
      hasHeaderToken(headers, "upgrade", "websocket") &&
      hasHeaderToken(headers, "connection", "upgrade");
    if (upgrade.length && !webSocket) {
      await this.writeSimple(socket, 400);
      return false;
    }

    if (this.tombstone) {
      const gone = tombstoneResponse();
      await this.writeResponse(socket, {
        method,
        httpVersion,
        init: gone,
        close: true,
      }).catch(() => {});
      return false;
    }

    const controller = new AbortController();
    const onClose = () => controller.abort(new Error("Browser disconnected"));
    socket.once("close", onClose);
    const finishExchange = () => socket.off("close", onClose);

    const base = {
      method,
      target,
      httpVersion,
      headers,
      secure: this.options.tls !== null,
      localAddress: socket.localAddress ?? "",
      localPort: socket.localPort ?? this.boundPort,
      remoteAddress: socket.remoteAddress ?? "",
      signal: controller.signal,
      tagConnection: (tag: string) => {
        state.tags.add(tag);
      },
    } as const;

    if (webSocket) {
      const head = reader.detach();
      const request: BrowserRequest = {
        ...base,
        webSocket: true,
        body: Readable.from([]),
        bodyLength: 0,
      };
      try {
        await this.upgrade(socket, state, request, head);
      } finally {
        finishExchange();
      }
      return false;
    }

    let bodyComplete = framing.kind === "none";
    let responseStarted = false;
    const expectContinue =
      httpVersion === "1.1" &&
      (getHeader(headers, "expect") ?? "").toLowerCase() === "100-continue";
    const expect = getHeader(headers, "expect");
    if (expect !== undefined && !expectContinue) {
      finishExchange();
      await this.writeSimple(socket, 417);
      return false;
    }
    const source = reader.body(framing, 400);
    let continued = false;
    const withContinue = (async function* (): AsyncGenerator<
      Buffer,
      void,
      void
    > {
      if (expectContinue && !continued && !responseStarted) {
        continued = true;
        await writeAndDrain(
          socket,
          Buffer.from("HTTP/1.1 100 Continue\r\n\r\n", "latin1")
        );
      }
      yield* source;
    })();
    const body =
      framing.kind === "none"
        ? Readable.from([])
        : generatorReadable(withContinue, ({ complete }) => {
            bodyComplete = complete;
          });
    const request: BrowserRequest = {
      ...base,
      webSocket: false,
      body,
      bodyLength:
        framing.kind === "length"
          ? framing.length
          : framing.kind === "none"
            ? 0
            : null,
    };

    let reusable =
      httpVersion === "1.1" && !hasHeaderToken(headers, "connection", "close");
    const respond = async (init: ResponseInit) => {
      if (responseStarted) throw new Error("Response already started");
      responseStarted = true;
      const close = this.closing || !reusable || !bodyComplete;
      if (close) reusable = false;
      await this.writeResponse(socket, { method, httpVersion, init, close });
    };
    const exchange: HttpExchange = {
      request,
      get responded() {
        return responseStarted;
      },
      respond,
    };

    try {
      const denial = await this.options.handler.authorize?.(request);
      if (socket.destroyed) return false;
      if (denial) {
        reusable = false;
        await respond(denial);
      } else {
        await this.options.handler.onHttpRequest(exchange);
        // A handler that returns without answering a browser that already left
        // is not an error.
        if (!responseStarted && !socket.destroyed)
          await respond({ status: 500 });
      }
    } catch (error) {
      this.report(error, "http");
      if (!responseStarted && !socket.destroyed) {
        reusable = false;
        await respond({ status: 502 }).catch(() => {});
      } else socket.destroy();
      return false;
    } finally {
      finishExchange();
      if (!bodyComplete) body.destroy();
    }
    return reusable && bodyComplete && !socket.destroyed;
  }

  private async upgrade(
    socket: net.Socket,
    state: ConnectionState,
    request: BrowserRequest,
    head: Buffer
  ): Promise<void> {
    let settled = false;
    const reject = async (init: ResponseInit) => {
      if (settled) throw new Error("Upgrade already settled");
      settled = true;
      await this.writeResponse(socket, {
        method: "GET",
        httpVersion: request.httpVersion,
        init,
        close: true,
      }).catch(() => {});
      endSocket(socket);
    };
    const exchange: WsUpgradeExchange = {
      request,
      head,
      accept: ({ headers, stream, head: upstreamHead }) => {
        if (settled) throw new Error("Upgrade already settled");
        settled = true;
        if (socket.destroyed) {
          stream.destroy();
          return;
        }
        state.phase = "upgraded";
        const out = withoutHeaders(headers, LISTENER_OWNED);
        out.push(["Connection", "Upgrade"], ["Upgrade", "websocket"]);
        socket.write(serializeHead("HTTP/1.1 101 Switching Protocols", out));
        if (upstreamHead?.length) socket.write(upstreamHead);
        if (head.length) stream.write(head);
        spliceDuplex(socket, stream);
      },
      reject,
    };
    try {
      const denial = await this.options.handler.authorize?.(request);
      if (socket.destroyed) return;
      if (denial) {
        await reject(denial);
        return;
      }
      await this.options.handler.onWsUpgrade(exchange);
      if (!settled) await reject({ status: 500 });
    } catch (error) {
      this.report(error, "upgrade");
      if (!settled) await reject({ status: 502 });
    }
  }

  private async writeSimple(socket: Duplex, status: number): Promise<void> {
    await this.writeResponse(socket, {
      method: "GET",
      httpVersion: "1.1",
      init: { status },
      close: true,
    }).catch(() => {});
  }

  private async writeResponse(
    socket: Duplex,
    input: {
      method: string;
      httpVersion: "1.0" | "1.1";
      init: ResponseInit;
      close: boolean;
    }
  ): Promise<void> {
    const { init } = input;
    const status = init.status;
    const statusText = init.statusText || STATUS_TEXT[status] || "Status";
    const headers = withoutHeaders(init.headers ?? [], LISTENER_OWNED);
    const noBody =
      input.method === "HEAD" ||
      status === 204 ||
      status === 304 ||
      (status >= 100 && status < 200);
    let body = init.body ?? null;
    if (body === null && !noBody && status >= 400) {
      body = `${statusText}\n`;
      if (getHeader(headers, "content-type") === undefined)
        headers.push(["Content-Type", "text/plain; charset=utf-8"]);
    }
    if (typeof body === "string") body = Buffer.from(body);
    let close = input.close || input.httpVersion === "1.0";
    let mode: "none" | "length" | "chunked" | "close" = "none";
    if (Buffer.isBuffer(body)) {
      if (status !== 204 && status !== 304)
        headers.push(["Content-Length", String(body.length)]);
      mode = noBody ? "none" : "length";
    } else if (body) {
      if (typeof init.bodyLength === "number") {
        if (status !== 204 && status !== 304)
          headers.push(["Content-Length", String(init.bodyLength)]);
        mode = noBody ? "none" : "length";
      } else if (noBody) mode = "none";
      else if (input.httpVersion === "1.1") {
        headers.push(["Transfer-Encoding", "chunked"]);
        mode = "chunked";
      } else {
        mode = "close";
        close = true;
      }
    } else if (!noBody) headers.push(["Content-Length", "0"]);
    if (close) headers.push(["Connection", "close"]);

    try {
      await writeAndDrain(
        socket,
        serializeHead(
          `HTTP/${input.httpVersion} ${status} ${statusText}`,
          headers
        )
      );
    } catch (error) {
      // The body never gets read: release whatever upstream stream feeds it.
      if (body && !Buffer.isBuffer(body)) body.destroy();
      throw error;
    }
    if (Buffer.isBuffer(body)) {
      if (mode === "length" && body.length) await writeAndDrain(socket, body);
    } else if (body) {
      const stream = body;
      if (mode === "none") {
        // Drain without forwarding; an upstream framing error here must not
        // surface as an unhandled 'error' event.
        stream.on("error", () => {});
        stream.resume();
      } else {
        const onSocketClose = () => stream.destroy();
        socket.once("close", onSocketClose);
        let sent = 0;
        try {
          for await (const chunk of stream as AsyncIterable<Buffer | string>) {
            const bytes =
              typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            if (!bytes.length) continue;
            sent += bytes.length;
            await writeAndDrain(
              socket,
              mode === "chunked" ? chunkFrame(bytes) : bytes
            );
          }
          if (mode === "length" && sent !== init.bodyLength)
            throw new Error("Body length mismatch");
          if (mode === "chunked") await writeAndDrain(socket, LAST_CHUNK);
        } catch (error) {
          // Mid-body failure: the browser sees a truncated message.
          socket.destroy();
          throw error;
        } finally {
          socket.off("close", onSocketClose);
        }
      }
    }
    if (close) endSocket(socket);
  }
}

function endSocket(socket: Duplex): void {
  if (socket.destroyed) return;
  socket.end();
  setTimeout(() => socket.destroy(), 2_000).unref();
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}
