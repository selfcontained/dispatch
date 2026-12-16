import crypto from "node:crypto";
import type { Pool } from "pg";
import bcrypt from "bcryptjs";

import { getSetting, setSetting } from "./db/settings.js";

const BCRYPT_COST = 12;
const SESSION_TTL_DAYS = 30;

// SHA-256 is safe here because session tokens are random UUIDs (122 bits of entropy).
// Do not reuse this for user-supplied or low-entropy values.
function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createMcpScopeToken(secret: string, scope: string): string {
  const payload = Buffer.from(scope, "utf-8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(scope)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function validateMcpScopeToken(
  secret: string,
  token: string,
  expectedScope: string
): boolean {
  const actualScope = getValidMcpScope(secret, token);
  if (!actualScope) return false;
  return tokensEqual(actualScope, expectedScope);
}

/**
 * Constant-time string equality. Used by the MCP scope-token check
 * above and by browser-extension pairing. Falls back to a length-mismatch fail before
 * timingSafeEqual to avoid the throw-on-different-length contract.
 */
export function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function getValidMcpScope(secret: string, token: string): string | null {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  let scope: string;
  try {
    scope = Buffer.from(payload, "base64url").toString("utf-8");
  } catch {
    return null;
  }
  const expected = createMcpScopeToken(secret, scope);
  const actualBuffer = Buffer.from(token, "utf-8");
  const expectedBuffer = Buffer.from(expected, "utf-8");
  if (actualBuffer.length !== expectedBuffer.length) return null;
  return crypto.timingSafeEqual(actualBuffer, expectedBuffer) ? scope : null;
}

/** What a session invalidation covers: one session, or every session. */
export type SessionInvalidation = { tokenHash: string } | { all: true };

const sessionInvalidationListeners = new Set<
  (event: SessionInvalidation) => void
>();

/**
 * Subscribe to session invalidations (logout, session deletion, password
 * set/change). Listeners run synchronously right after the change commits,
 * so caches keyed on sessions never outlive them. Returns an unsubscribe.
 */
export function onSessionInvalidated(
  listener: (event: SessionInvalidation) => void
): () => void {
  sessionInvalidationListeners.add(listener);
  return () => sessionInvalidationListeners.delete(listener);
}

function emitSessionInvalidated(event: SessionInvalidation): void {
  for (const listener of [...sessionInvalidationListeners]) {
    try {
      listener(event);
    } catch {
      // A failing cache must not fail logout.
    }
  }
}

/** The stable key of a session token, as stored. */
export function sessionTokenHash(token: string): string {
  return hashToken(token);
}

export async function isPasswordSet(pool: Pool): Promise<boolean> {
  return (await getSetting(pool, "password_hash")) !== null;
}

export async function setPassword(pool: Pool, password: string): Promise<void> {
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  await setSetting(pool, "password_hash", hash);
  // Setting or changing the password ends passwordless and older access.
  emitSessionInvalidated({ all: true });
}

export async function verifyPassword(
  pool: Pool,
  password: string
): Promise<boolean> {
  const hash = await getSetting(pool, "password_hash");
  if (!hash) return false;
  return bcrypt.compare(password, hash);
}

export async function createSession(pool: Pool): Promise<string> {
  const token = crypto.randomUUID();
  const expiresAt = new Date(
    Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000
  );
  await pool.query("INSERT INTO sessions (token, expires_at) VALUES ($1, $2)", [
    hashToken(token),
    expiresAt,
  ]);
  return token;
}

export async function validateSession(
  pool: Pool,
  token: string
): Promise<boolean> {
  const hashed = hashToken(token);
  // Single query checks both hashed and legacy plaintext tokens to avoid timing side-channel
  const result = await pool.query(
    "SELECT token FROM sessions WHERE (token = $1 OR token = $2) AND expires_at > NOW() LIMIT 1",
    [hashed, token]
  );
  if ((result.rowCount ?? 0) === 0) return false;

  // Upgrade legacy plaintext token to hashed in-place
  const matched = result.rows[0].token as string;
  if (matched !== hashed) {
    await pool.query("UPDATE sessions SET token = $1 WHERE token = $2", [
      hashed,
      matched,
    ]);
  }
  return true;
}

/**
 * Like `validateSession`, but also says when the session expires, for
 * callers that cache the answer. Never upgrades legacy rows (validateSession
 * does that); a legacy plaintext row still validates.
 */
export async function validateSessionWithExpiry(
  pool: Pool,
  token: string
): Promise<{ expiresAt: Date } | null> {
  const result = await pool.query<{ expires_at: Date }>(
    "SELECT expires_at FROM sessions WHERE (token = $1 OR token = $2) AND expires_at > NOW() LIMIT 1",
    [hashToken(token), token]
  );
  const row = result.rows[0];
  return row ? { expiresAt: new Date(row.expires_at) } : null;
}

export async function deleteSession(pool: Pool, token: string): Promise<void> {
  try {
    await pool.query("DELETE FROM sessions WHERE token = $1 OR token = $2", [
      hashToken(token),
      token,
    ]);
  } finally {
    emitSessionInvalidated({ tokenHash: hashToken(token) });
  }
}

export async function deleteAllSessions(pool: Pool): Promise<void> {
  try {
    await pool.query("DELETE FROM sessions");
  } finally {
    emitSessionInvalidated({ all: true });
  }
}

export async function changePassword(
  pool: Pool,
  currentPassword: string,
  newPassword: string
): Promise<boolean> {
  const valid = await verifyPassword(pool, currentPassword);
  if (!valid) return false;
  // setPassword invalidates every session synchronously.
  await setPassword(pool, newPassword);
  return true;
}

export async function cleanExpiredSessions(pool: Pool): Promise<void> {
  await pool.query("DELETE FROM sessions WHERE expires_at <= NOW()");
}

export const LOGIN_LINK_TTL_MS = 60_000;

/**
 * In-memory store for one-time login-link tokens (see the
 * /api/v1/auth/login-links routes). Mirrors TerminalTokenStore: short TTL,
 * consumed on first use, never persisted. Lets an external orchestrator that
 * already holds the password (e.g. a provisioning control plane) hand a
 * browser a single-use URL that logs it in without exposing the password.
 */
export class LoginLinkStore {
  private readonly ttlMs: number;
  private readonly expiries = new Map<string, number>();

  constructor(ttlMs = LOGIN_LINK_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  issue(): string {
    this.cleanupExpired();
    const token = crypto.randomUUID().replaceAll("-", "");
    this.expiries.set(token, Date.now() + this.ttlMs);
    return token;
  }

  consume(token: string): boolean {
    this.cleanupExpired();
    const expiresAtMs = this.expiries.get(token);
    if (expiresAtMs === undefined) {
      return false;
    }
    this.expiries.delete(token);
    return expiresAtMs >= Date.now();
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [token, expiresAtMs] of this.expiries.entries()) {
      if (expiresAtMs < now) {
        this.expiries.delete(token);
      }
    }
  }
}

/**
 * Returns a stable auth token for agent-to-server communication, persisted in the settings table.
 * Generated automatically on first run and reused across restarts.
 */
export async function getOrCreateAuthToken(pool: Pool): Promise<string> {
  const stored = await getSetting(pool, "auth_token");
  if (stored) return stored;

  const token = crypto.randomBytes(32).toString("hex");
  await setSetting(pool, "auth_token", token);
  return token;
}

export function shouldAcceptApiBearerToken(
  token: string,
  serverAuthToken: string
): boolean {
  return token === serverAuthToken;
}

export function createAgentMcpToken(secret: string, agentId: string): string {
  return createMcpScopeToken(secret, `agent:${agentId}`);
}

export function validateAgentMcpToken(
  secret: string,
  token: string,
  agentId: string
): boolean {
  return validateMcpScopeToken(secret, token, `agent:${agentId}`);
}

export function createJobMcpToken(
  secret: string,
  runId: string,
  agentId: string
): string {
  return createMcpScopeToken(secret, `job:${runId}:${agentId}`);
}

export function validateJobMcpToken(
  secret: string,
  token: string,
  runId: string,
  agentId: string
): boolean {
  return validateMcpScopeToken(secret, token, `job:${runId}:${agentId}`);
}

/**
 * The login cookie's name, unique per install. Browsers don't scope cookies
 * by port, so two Dispatch servers on one host (a 0.x install beside 1.x, or
 * the Mac app beside a standalone server) would otherwise overwrite each
 * other's session. Derived from the install's cookie secret, so it is stable
 * for that install.
 */
export function sessionCookieName(cookieSecret: string): string {
  const id = crypto
    .createHash("sha256")
    .update(cookieSecret)
    .digest("hex")
    .slice(0, 12);
  return `dispatch_session_${id}`;
}

/**
 * Returns a stable cookie-signing secret, persisted in the settings table.
 * Generated automatically on first run and reused across restarts.
 */
export async function getOrCreateCookieSecret(pool: Pool): Promise<string> {
  const stored = await getSetting(pool, "cookie_secret");
  if (stored) return stored;

  const secret = crypto.randomBytes(32).toString("hex");
  await setSetting(pool, "cookie_secret", secret);
  return secret;
}
