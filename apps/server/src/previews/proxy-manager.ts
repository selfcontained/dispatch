/**
 * Ephemeral browser-facing proxy listeners for managed previews.
 *
 * One listener per woken preview, bound lazily on an ephemeral port shared by
 * every configured listen host. Each forwards through the stream-only client
 * to `connectPort` on the preview's runner: this module never dials a target
 * itself and never branches on whether the runner is built-in or enrolled.
 *
 * Guarantees, in the order a request meets them:
 *   1. The port is recorded `active` in the quarantine ledger before any
 *      request is served, and skipped when still inside its cooldown.
 *   2. Host, Fetch Metadata and service-worker policy (preview-forwarder).
 *   3. Explicit browser session auth; the connection is tagged with the
 *      credential so logout or expiry cuts it, WebSockets and SSE included.
 *   4. The first dial pins the listener's lease atomically before any byte
 *      is forwarded; every later dial must match it.
 */
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import type { Duplex } from "node:stream";
import {
  BrowserListener,
  type BrowserRequest,
  type Denial,
  type ListenerTls,
} from "./browser-listener.js";
import { canonicalHostnames, type PreviewTarget } from "./header-hygiene.js";
import { headerValues } from "./http1.js";
import { createPreviewForwarder } from "./preview-forwarder.js";
import type {
  PortQuarantineStore,
  PreviewLease,
  PreviewLeaseStore,
} from "./store.js";
import {
  StreamHttpClient,
  StreamHttpError,
  type StreamLease,
} from "./stream-http-client.js";
import type { PreviewAuthResult, PreviewAuthHeaders } from "./session-auth.js";

/** How long the canonical allowed-host set is reused (interfaces can change). */
const HOSTNAME_CACHE_MS = 5_000;

/** The runner tunnel, as `runnerDirectory(...).connectPort` provides it. */
export type PreviewPortConnector = {
  connectPort(
    runnerId: string,
    input: {
      sessionId: string;
      host: string;
      port: number;
      expectedLease?: PreviewLease | null;
    },
    signal?: AbortSignal
  ): Promise<{ stream: Duplex; lease: PreviewLease }>;
};

export type PreviewProxyAuth = {
  authenticate(
    headers: PreviewAuthHeaders,
    options?: { refuseAuthorization?: (value: string) => boolean }
  ): Promise<PreviewAuthResult>;
  isTagValid(tag: string): Promise<boolean>;
  onInvalidate(listener: (tag: string | null) => void): () => void;
};

/** What the manager needs to know about a preview to serve it. */
export type ProxyPreview = {
  id: string;
  agentId: string;
  runnerId: string;
  host: string;
  port: number;
};

export type PreviewProxyOptions = {
  leases: PreviewLeaseStore;
  ports: PortQuarantineStore;
  connector: PreviewPortConnector;
  auth: PreviewProxyAuth;
  /** null serves plain HTTP (direct HTTP dev stacks). */
  tls: ListenerTls | null;
  /** IP literals to bind; the first bound picks the port the rest reuse. */
  listenHosts: string[];
  /** Hostnames/IPs browsers may use to reach Dispatch (Host validation). */
  allowedHostnames: () => readonly string[];
  /** Which `Authorization` values are refused (default: all). */
  refuseAuthorization?: (value: string) => boolean;
  maxListeners?: number;
  tombstoneMs?: number;
  maxHttpStreams?: number;
  maxSseStreams?: number;
  maxWebSockets?: number;
  /** Data sockets across every preview on one runner. */
  maxRunnerStreams?: number;
  recheckIntervalMs?: number;
  bindAttempts?: number;
  drainTimeoutMs?: number;
  log?: {
    warn(obj: unknown, msg?: string): void;
    info?(obj: unknown, msg?: string): void;
  };
};

/** Why a wake or dial failed, in the `/session` vocabulary. */
export type PreviewWakeFailure =
  | "closed"
  | "runner_offline"
  | "runner_upgrade_required"
  | "proxy_unavailable"
  | "unreachable"
  | "blocked";

export class PreviewProxyError extends Error {
  constructor(
    readonly reason: PreviewWakeFailure,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "PreviewProxyError";
  }
}

/** Map a tunnel failure to what the browser is told. */
export function wakeFailureOf(error: unknown): PreviewWakeFailure {
  if (error instanceof PreviewProxyError) return error.reason;
  if (error instanceof RunnerCallError) {
    switch (error.code) {
      case "unsupported":
        return "runner_upgrade_required";
      case "forbidden":
        return "blocked";
      case "unavailable":
      case "fenced":
        return "runner_offline";
      default:
        return "unreachable";
    }
  }
  return "unreachable";
}

type EntryState = "binding" | "active" | "tombstone" | "closed";

type Entry = {
  preview: ProxyPreview;
  state: EntryState;
  listener: BrowserListener | null;
  client: StreamHttpClient | null;
  port: number;
  /** Resolves once the port is persisted; requests wait for it. */
  ready: Promise<void>;
  bound: Promise<Entry>;
  lastUsed: number;
  tombstoneTimer: NodeJS.Timeout | null;
};

function deny(status: number): Denial {
  return {
    status,
    headers: [
      ["Cache-Control", "no-store"],
      ["Content-Type", "text/plain; charset=utf-8"],
    ],
  };
}

function sameLease(a: StreamLease, b: StreamLease): boolean {
  return a.pid === b.pid && a.startTime === b.startTime;
}

export class PreviewProxyManager {
  private readonly options: PreviewProxyOptions;
  private readonly entries = new Map<string, Entry>();
  /** In-process single-flight gate for a preview's first (pinning) dial. */
  private readonly firstDials = new Map<string, Promise<unknown>>();
  private readonly runnerStreams = new Map<string, number>();
  private readonly learnedHostnames = new Set<string>();
  /**
   * Canonical allowed names, checked on every proxied request. Building them
   * reads interfaces and the TLS certificate, so they are kept briefly.
   */
  private hostnameCache: { names: ReadonlySet<string>; at: number } | null =
    null;
  private readonly stopInvalidations: () => void;
  private readonly recheck: NodeJS.Timeout;
  private tls: ListenerTls | null;
  private shuttingDown = false;

  constructor(options: PreviewProxyOptions) {
    this.options = options;
    this.tls = options.tls;
    this.stopInvalidations = options.auth.onInvalidate((tag) => this.cut(tag));
    this.recheck = setInterval(
      () => void this.recheckSessions(),
      options.recheckIntervalMs ?? 5_000
    );
    this.recheck.unref();
  }

  get secure(): boolean {
    return this.tls !== null;
  }

  /** Ports currently bound (active or tombstoned): internal endpoints. */
  activePorts(): number[] {
    return [...this.entries.values()]
      .filter((entry) => entry.port > 0 && entry.state !== "closed")
      .map((entry) => entry.port);
  }

  /** Remember a hostname an authenticated browser reached Dispatch by. */
  allowHostname(hostname: string): void {
    if (this.learnedHostnames.has(hostname)) return;
    if (this.learnedHostnames.size >= 32)
      this.learnedHostnames.delete(
        this.learnedHostnames.values().next().value!
      );
    this.learnedHostnames.add(hostname);
    this.hostnameCache = null;
  }

  /** `allowedHostnames()`, canonical, rebuilt at most every few seconds. */
  allowedHostnameSet(now = Date.now()): ReadonlySet<string> {
    const cached = this.hostnameCache;
    if (cached && now - cached.at < HOSTNAME_CACHE_MS) return cached.names;
    const names = canonicalHostnames(this.allowedHostnames());
    this.hostnameCache = { names, at: now };
    return names;
  }

  allowedHostnames(): string[] {
    return [
      ...new Set([
        ...this.options.allowedHostnames(),
        ...this.learnedHostnames,
      ]),
    ];
  }

  /** The bound port of an active listener, if any (never binds). */
  portOf(previewId: string): number | null {
    const entry = this.entries.get(previewId);
    return entry?.state === "active" ? entry.port : null;
  }

  stats() {
    return {
      listeners: this.entries.size,
      runnerStreams: Object.fromEntries(this.runnerStreams),
    };
  }

  /**
   * Bind (or reuse) the preview's listener. Concurrent wakes share one bind;
   * a close during the bind wins and the bind is torn down.
   */
  async ensure(preview: ProxyPreview): Promise<{ port: number }> {
    if (this.shuttingDown)
      throw new PreviewProxyError("proxy_unavailable", "Shutting down.");
    const existing = this.entries.get(preview.id);
    if (existing && existing.state !== "closed") {
      if (existing.state === "tombstone")
        throw new PreviewProxyError("closed", "Preview is closed.");
      const entry = await existing.bound;
      entry.lastUsed = Date.now();
      return { port: entry.port };
    }
    let markReady!: () => void;
    let failReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      failReady = reject;
    });
    ready.catch(() => {});
    const entry: Entry = {
      preview,
      state: "binding",
      listener: null,
      client: null,
      port: 0,
      ready,
      bound: Promise.resolve(null as never),
      lastUsed: Date.now(),
      tombstoneTimer: null,
    };
    // The entry is reserved synchronously, before any await, so concurrent
    // cold wakes share this bind instead of each binding a listener.
    entry.bound = (async () => {
      await this.makeRoom(entry);
      if (entry.state === "closed")
        throw new PreviewProxyError("closed", "Preview closed while binding.");
      await this.bind(entry);
    })().then(
      () => {
        markReady();
        return entry;
      },
      (error) => {
        failReady(error);
        if (this.entries.get(preview.id) === entry)
          this.entries.delete(preview.id);
        throw error;
      }
    );
    this.entries.set(preview.id, entry);
    const bound = await entry.bound;
    return { port: bound.port };
  }

  private async bind(entry: Entry): Promise<void> {
    const attempts = this.options.bindAttempts ?? 8;
    await this.options.ports.prune().catch(() => {});
    const client = this.createClient(entry);
    for (let attempt = 0; attempt < attempts; attempt++) {
      const listener: BrowserListener = new BrowserListener({
        tls: this.tls,
        listenHosts: this.options.listenHosts,
        handler: createPreviewForwarder({
          client,
          target: entry.preview as PreviewTarget,
          allowedHostnames: () => this.allowedHostnameSet(),
          listenerPort: (): number => listener.port,
          authenticate: (request) => this.authorize(entry, request),
          onError: (error, context) => this.report(error, context),
        }),
        drainTimeoutMs: this.options.drainTimeoutMs,
        onError: (error, context) => this.report(error, context),
      });
      let port: number;
      try {
        ({ port } = await listener.listen());
      } catch (error) {
        client.close();
        throw new PreviewProxyError(
          "proxy_unavailable",
          "Could not bind a preview port.",
          { cause: error }
        );
      }
      let claimed = false;
      try {
        claimed = await this.options.ports.claimPort(port, entry.preview.id);
      } catch (error) {
        await listener.close();
        client.close();
        throw new PreviewProxyError(
          "proxy_unavailable",
          "Could not record the preview port.",
          { cause: error }
        );
      }
      if (!claimed) {
        // Quarantined (or another listener's): never serve it; rebind.
        await listener.close();
        continue;
      }
      // A close that committed before this entry existed (e.g. during the
      // wake's probe) never saw it: re-read the preview before serving.
      const current = await this.options.leases
        .get(entry.preview.id)
        .catch(() => null);
      if (
        !current ||
        current.status !== "open" ||
        entry.state === "closed" ||
        this.shuttingDown
      ) {
        await listener.close();
        await this.options.ports.releasePort(port).catch(() => {});
        client.close();
        throw new PreviewProxyError("closed", "Preview closed while binding.");
      }
      entry.listener = listener;
      entry.client = client;
      entry.port = port;
      entry.state = "active";
      return;
    }
    client.close();
    throw new PreviewProxyError(
      "proxy_unavailable",
      "Every preview port offered was quarantined."
    );
  }

  private async authorize(
    entry: Entry,
    request: BrowserRequest
  ): Promise<Denial | null> {
    try {
      await entry.ready;
    } catch {
      return deny(503);
    }
    if (entry.state !== "active") return deny(410);
    const authorization = headerValues(request.headers, "authorization");
    const result = await this.options.auth.authenticate(
      {
        cookie: headerValues(request.headers, "cookie"),
        authorization: authorization.length ? authorization : undefined,
      },
      { refuseAuthorization: this.options.refuseAuthorization }
    );
    if (!result.ok) return deny(result.status);
    request.tagConnection(result.tag);
    entry.lastUsed = Date.now();
    return null;
  }

  private createClient(entry: Entry): StreamHttpClient {
    return new StreamHttpClient({
      connectStream: (signal) => this.dial(entry.preview, signal),
      maxHttpStreams: this.options.maxHttpStreams ?? 6,
      maxSseStreams: this.options.maxSseStreams ?? 4,
      maxWebSockets: this.options.maxWebSockets ?? 8,
    });
  }

  /**
   * One data stream to the preview's target through its runner. The first
   * dial of a preview (no pinned lease) is single-flight and pins the lease
   * before returning; later dials require it.
   */
  async dial(
    preview: ProxyPreview,
    signal?: AbortSignal
  ): Promise<{ stream: Duplex; lease: StreamLease }> {
    const runnerId = preview.runnerId;
    const max = this.options.maxRunnerStreams ?? 48;
    const inUse = this.runnerStreams.get(runnerId) ?? 0;
    if (inUse >= max)
      throw new StreamHttpError(
        "Too many preview streams on this runner",
        503,
        "runner_busy"
      );
    // Reserve the slot before dialing so concurrent dials cannot overshoot.
    this.runnerStreams.set(runnerId, inUse + 1);
    let reserved = true;
    const release = () => {
      if (!reserved) return;
      reserved = false;
      const now = (this.runnerStreams.get(runnerId) ?? 1) - 1;
      if (now <= 0) this.runnerStreams.delete(runnerId);
      else this.runnerStreams.set(runnerId, now);
    };
    try {
      const connection = await this.dialPinned(preview, signal);
      connection.stream.once("close", release);
      if (connection.stream.destroyed) release();
      return connection;
    } catch (error) {
      release();
      throw error;
    }
  }

  private async dialPinned(
    preview: ProxyPreview,
    signal?: AbortSignal
  ): Promise<{ stream: Duplex; lease: StreamLease }> {
    let record = await this.options.leases.get(preview.id);
    if (!record || record.status !== "open")
      throw new PreviewProxyError("closed", "Preview is closed.");
    if (!record.lease) {
      const gate = this.firstDials.get(preview.id);
      if (gate) {
        await gate.catch(() => {});
        record = await this.options.leases.get(preview.id);
        if (!record || record.status !== "open")
          throw new PreviewProxyError("closed", "Preview is closed.");
      }
    }
    const input = {
      sessionId: preview.agentId,
      host: preview.host,
      port: preview.port,
    };
    if (record.lease)
      return this.options.connector.connectPort(
        preview.runnerId,
        { ...input, expectedLease: record.lease },
        signal
      );
    const first = (async () => {
      const connection = await this.options.connector.connectPort(
        preview.runnerId,
        { ...input, expectedLease: null },
        signal
      );
      let pinned: PreviewLease | null;
      try {
        pinned = await this.options.leases.pinLease(
          preview.id,
          connection.lease
        );
      } catch (error) {
        connection.stream.destroy();
        throw error;
      }
      if (!pinned) {
        connection.stream.destroy();
        throw new PreviewProxyError("closed", "Preview closed while dialing.");
      }
      if (!sameLease(pinned, connection.lease)) {
        // Another open pinned a different listener first: never forward.
        connection.stream.destroy();
        throw new PreviewProxyError(
          "blocked",
          "The preview's listener changed; reopen the preview."
        );
      }
      return connection;
    })();
    this.firstDials.set(preview.id, first);
    try {
      return await first;
    } finally {
      if (this.firstDials.get(preview.id) === first)
        this.firstDials.delete(preview.id);
    }
  }

  /** Dial once (pinning on first use) and hang up: is the target reachable? */
  async probe(preview: ProxyPreview, signal?: AbortSignal): Promise<void> {
    const { stream } = await this.dial(preview, signal);
    stream.destroy();
  }

  /** Evict tombstones, then the least recently used idle listener. */
  private async makeRoom(self: Entry): Promise<void> {
    const max = this.options.maxListeners ?? 16;
    const others = [...this.entries.values()].filter((entry) => entry !== self);
    if (others.length < max) return;
    const tombstones = others.filter((entry) => entry.state === "tombstone");
    if (tombstones.length) {
      await this.release(tombstones[0]!);
      return;
    }
    const idle = others
      .filter(
        (entry) =>
          entry.state === "active" &&
          (entry.listener?.connectionCount ?? 0) === 0
      )
      .sort((a, b) => a.lastUsed - b.lastUsed);
    if (idle.length) {
      await this.release(idle[0]!);
      return;
    }
    // Every listener has an open pane: keep them rather than cut one off.
    throw new PreviewProxyError(
      "proxy_unavailable",
      "Too many previews are open at once."
    );
  }

  /** Unbind an entry's listener and quarantine its port. */
  private async release(entry: Entry): Promise<void> {
    entry.state = "closed";
    if (entry.tombstoneTimer) clearTimeout(entry.tombstoneTimer);
    entry.tombstoneTimer = null;
    if (this.entries.get(entry.preview.id) === entry)
      this.entries.delete(entry.preview.id);
    entry.client?.close();
    const port = entry.port;
    if (entry.listener) await entry.listener.close();
    if (port > 0)
      await this.options.ports
        .releasePort(port)
        .catch((error) => this.report(error, "quarantine"));
  }

  /**
   * Tear down a preview's listener and sockets. With `tombstone`, keep the
   * port answering `410 Gone` + `Clear-Site-Data` for a short while.
   */
  async close(
    previewId: string,
    options: { tombstone?: boolean } = {}
  ): Promise<void> {
    const entry = this.entries.get(previewId);
    if (!entry) return;
    if (entry.state === "binding") {
      entry.state = "closed";
      this.entries.delete(previewId);
      await entry.bound.catch(() => {});
      return;
    }
    if (entry.state === "tombstone" || entry.state === "closed") return;
    entry.client?.close();
    const tombstoneMs = this.options.tombstoneMs ?? 60_000;
    if (
      options.tombstone &&
      tombstoneMs > 0 &&
      !this.shuttingDown &&
      entry.listener
    ) {
      entry.state = "tombstone";
      entry.listener.setTombstone(true);
      entry.listener.destroyConnections();
      entry.tombstoneTimer = setTimeout(
        () => void this.release(entry),
        tombstoneMs
      );
      entry.tombstoneTimer.unref();
      return;
    }
    await this.release(entry);
  }

  async closeWhere(
    predicate: (preview: ProxyPreview) => boolean,
    options: { tombstone?: boolean } = {}
  ): Promise<void> {
    await Promise.all(
      [...this.entries.values()]
        .filter((entry) => predicate(entry.preview))
        .map((entry) => this.close(entry.preview.id, options))
    );
  }

  updateTls(next: ListenerTls): void {
    if (!this.tls) return;
    this.tls = next;
    for (const entry of this.entries.values()) entry.listener?.updateTls(next);
  }

  /** Server shutdown: release every port (tombstones included) now. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.recheck);
    this.stopInvalidations();
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        if (entry.state === "binding") {
          entry.state = "closed";
          await entry.bound.catch(() => {});
          return;
        }
        await this.release(entry);
      })
    );
    this.entries.clear();
  }

  /** Cut connections carrying an invalidated credential (null: all). */
  private cut(tag: string | null): void {
    for (const entry of this.entries.values()) {
      if (!entry.listener) continue;
      if (tag === null) entry.listener.destroyConnections();
      else entry.listener.destroyTagged(tag);
    }
  }

  /** Long-lived streams: drop those whose session expired or ended. */
  private async recheckSessions(): Promise<void> {
    const tags = new Set<string>();
    for (const entry of this.entries.values())
      for (const tag of entry.listener?.connectionTags() ?? []) tags.add(tag);
    for (const tag of tags) {
      let valid = false;
      try {
        valid = await this.options.auth.isTagValid(tag);
      } catch {
        valid = false;
      }
      if (!valid) this.cut(tag);
    }
  }

  private report(error: unknown, context: string): void {
    this.options.log?.warn({ err: error, context }, "Preview proxy error");
  }
}
