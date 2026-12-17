/**
 * Browser-session authentication for previews: the proxy listeners, the
 * waking `/session` route and `/open`. Explicit browser credentials only:
 * an `Authorization` header is refused outright, so an agent's bearer token
 * can never reach a runner port.
 *
 * - Password configured: Dispatch's signed session cookie, validated through
 *   a bounded cache whose entries live at most `min(5s, expiresAt - now)`
 *   and are dropped synchronously on logout, session deletion and password
 *   changes (`onSessionInvalidated`).
 * - Passwordless dev stack (`DISPATCH_DEV_STACK=1`): a signed, preview-only
 *   cookie minted by an origin-checked POST, as human terminals do.
 * - Passwordless otherwise: refused until a password is set.
 */
import { randomUUID } from "node:crypto";
import { fastifyCookie } from "@fastify/cookie";
import type { FastifyReply } from "fastify";
import type { Pool } from "pg";
import {
  isPasswordSet,
  onSessionInvalidated,
  sessionTokenHash,
  validateSessionWithExpiry,
  type SessionInvalidation,
} from "../auth.js";

export type PreviewAuthMode = "password" | "dev" | "refused";

export type PreviewAuthFailure = {
  ok: false;
  status: 401 | 403;
  code:
    | "bearer_refused"
    | "session_required"
    | "dev_session_required"
    | "password_required";
};

export type PreviewAuthSuccess = {
  ok: true;
  /** Identifies the browser credential; proxy connections are tagged with it. */
  tag: string;
  kind: "session" | "dev";
};

export type PreviewAuthResult = PreviewAuthSuccess | PreviewAuthFailure;

export type PreviewAuthHeaders = {
  cookie?: string | string[];
  authorization?: string | string[];
};

type CacheEntry = { token: string; until: number };

export type PreviewSessionAuthOptions = {
  pool: Pool;
  sessionCookie: string;
  cookieSecret: string;
  devStack?: boolean;
  /** Injected for tests; defaults to `validateSessionWithExpiry`. */
  validate?: (token: string) => Promise<{ expiresAt: Date } | null>;
  passwordSet?: () => Promise<boolean>;
  now?: () => number;
  cacheTtlMs?: number;
  maxEntries?: number;
  /** Default true: follow `onSessionInvalidated`. */
  subscribe?: boolean;
};

const SESSION_TAG = "session:";
const DEV_TAG = "dev:";

export class PreviewSessionAuth {
  readonly devCookieName: string;
  private readonly options: PreviewSessionAuthOptions;
  private readonly cache = new Map<string, CacheEntry>();
  /** Live session tokens by hash, for the periodic recheck of open streams. */
  private readonly live = new Map<string, string>();
  private readonly listeners = new Set<(tag: string | null) => void>();
  /** Invalidation events so far; lookups compare against their start. */
  private events = 0;
  /** The last event that invalidated every session. */
  private allAt = 0;
  /** The last event per token hash, kept only while lookups are in flight. */
  private readonly tokenAt = new Map<string, number>();
  private pending = 0;
  private passwordSetCache: boolean | null = null;
  private readonly unsubscribe: () => void;

  constructor(options: PreviewSessionAuthOptions) {
    this.options = options;
    this.devCookieName = `${options.sessionCookie}_preview_dev`;
    this.unsubscribe =
      options.subscribe === false
        ? () => {}
        : onSessionInvalidated((event) => this.invalidate(event));
  }

  dispose(): void {
    this.unsubscribe();
    this.listeners.clear();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get devStack(): boolean {
    return this.options.devStack ?? process.env.DISPATCH_DEV_STACK === "1";
  }

  /** Called with a tag that just became invalid, or null for every tag. */
  onInvalidate(listener: (tag: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Drop cached answers synchronously and tell open connections. */
  invalidate(event: SessionInvalidation): void {
    this.events++;
    if ("all" in event) this.allAt = this.events;
    else if (this.pending > 0) this.tokenAt.set(event.tokenHash, this.events);
    if ("all" in event) {
      this.cache.clear();
      this.live.clear();
      this.passwordSetCache = null;
    } else {
      this.cache.delete(event.tokenHash);
      this.live.delete(event.tokenHash);
    }
    const tag = "all" in event ? null : `${SESSION_TAG}${event.tokenHash}`;
    for (const listener of [...this.listeners]) listener(tag);
  }

  async mode(): Promise<PreviewAuthMode> {
    if (this.passwordSetCache === null) {
      const start = this.events;
      const set = await (this.options.passwordSet?.() ??
        isPasswordSet(this.options.pool));
      if (this.allAt <= start) this.passwordSetCache = set;
      if (set) return "password";
    } else if (this.passwordSetCache) return "password";
    return this.devStack ? "dev" : "refused";
  }

  private cookies(headers: PreviewAuthHeaders): Record<string, string> {
    const raw = [headers.cookie ?? []].flat().join("; ");
    if (!raw) return {};
    try {
      return fastifyCookie.parse(raw) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private unsign(value: string | undefined): string | null {
    if (!value) return null;
    const result = fastifyCookie.unsign(value, this.options.cookieSecret);
    return result.valid && result.value ? result.value : null;
  }

  /** Validate a session token through the bounded short-TTL cache. */
  async validateToken(token: string): Promise<boolean> {
    const hash = sessionTokenHash(token);
    const now = this.now();
    const cached = this.cache.get(hash);
    if (cached && cached.until > now) return true;
    if (cached) this.cache.delete(hash);
    const start = this.events;
    this.pending++;
    let result: Awaited<ReturnType<typeof validateSessionWithExpiry>>;
    let raced: boolean;
    try {
      result = await (this.options.validate?.(token) ??
        validateSessionWithExpiry(this.options.pool, token));
    } finally {
      // Only an invalidation of this token, or of all, races its lookup:
      // that answer may predate the logout. Another token's logout does not.
      raced = this.allAt > start || (this.tokenAt.get(hash) ?? 0) > start;
      if (--this.pending === 0) this.tokenAt.clear();
    }
    if (raced) return false;
    if (!result) return false;
    const remaining = result.expiresAt.getTime() - this.now();
    if (remaining <= 0) return false;
    const ttl = Math.min(this.options.cacheTtlMs ?? 5_000, remaining);
    this.cache.set(hash, { token, until: this.now() + ttl });
    this.live.set(hash, token);
    const max = this.options.maxEntries ?? 256;
    while (this.cache.size > max)
      this.cache.delete(this.cache.keys().next().value!);
    while (this.live.size > max)
      this.live.delete(this.live.keys().next().value!);
    return true;
  }

  /**
   * Authenticate a browser request by its cookies. `Authorization` is never
   * a credential here: by default any such header is refused (403); a proxy
   * listener may narrow that to Dispatch's own tokens so an app's own
   * `Authorization` headers still reach it.
   */
  async authenticate(
    headers: PreviewAuthHeaders,
    options: { refuseAuthorization?: (value: string) => boolean } = {}
  ): Promise<PreviewAuthResult> {
    const authorization = [headers.authorization ?? []].flat();
    const refuse = options.refuseAuthorization ?? (() => true);
    if (authorization.some((value) => refuse(value)))
      return { ok: false, status: 403, code: "bearer_refused" };
    const mode = await this.mode();
    const cookies = this.cookies(headers);
    if (mode === "password") {
      const token = this.unsign(cookies[this.options.sessionCookie]);
      if (!token || !(await this.validateToken(token)))
        return { ok: false, status: 401, code: "session_required" };
      return {
        ok: true,
        kind: "session",
        tag: `${SESSION_TAG}${sessionTokenHash(token)}`,
      };
    }
    if (mode === "dev") {
      const identity = this.unsign(cookies[this.devCookieName]);
      if (!identity)
        return { ok: false, status: 401, code: "dev_session_required" };
      return { ok: true, kind: "dev", tag: `${DEV_TAG}${identity}` };
    }
    return { ok: false, status: 403, code: "password_required" };
  }

  /** Whether a tagged connection may stay open (periodic recheck). */
  async isTagValid(tag: string): Promise<boolean> {
    const mode = await this.mode();
    if (tag.startsWith(DEV_TAG)) return mode === "dev";
    if (!tag.startsWith(SESSION_TAG) || mode !== "password") return false;
    const token = this.live.get(tag.slice(SESSION_TAG.length));
    return token ? this.validateToken(token) : false;
  }

  /** Mint the dev-stack preview cookie (caller checked mode and origin). */
  setDevCookie(reply: FastifyReply, secure: boolean): void {
    reply.setCookie(this.devCookieName, randomUUID(), {
      // Proxy listeners share the host on other ports, under any path.
      path: "/",
      signed: true,
      httpOnly: true,
      sameSite: "strict",
      secure,
    });
  }

  hasDevCookie(headers: PreviewAuthHeaders): boolean {
    return this.unsign(this.cookies(headers)[this.devCookieName]) !== null;
  }
}
