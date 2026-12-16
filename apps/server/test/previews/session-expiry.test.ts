import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changePassword,
  createSession,
  deleteAllSessions,
  deleteSession,
  onSessionInvalidated,
  sessionTokenHash,
  setPassword,
  validateSession,
  validateSessionWithExpiry,
  type SessionInvalidation,
} from "../../src/auth.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "../db/setup.js";

let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
});

afterAll(async () => {
  await teardownTestDb();
});

describe("session validation for preview caches", () => {
  it("keeps validateSession boolean and adds expiry-aware validation", async () => {
    const token = await createSession(pool);
    // The existing contract: a plain boolean.
    expect(await validateSession(pool, token)).toBe(true);
    expect(await validateSession(pool, "nope")).toBe(false);
    const result = await validateSessionWithExpiry(pool, token);
    expect(result?.expiresAt).toBeInstanceOf(Date);
    expect(result!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await validateSessionWithExpiry(pool, "nope")).toBeNull();
    await pool.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token = $1",
      [sessionTokenHash(token)]
    );
    expect(await validateSessionWithExpiry(pool, token)).toBeNull();
  });

  it("emits invalidations synchronously on logout, delete-all and password changes", async () => {
    const events: SessionInvalidation[] = [];
    const stop = onSessionInvalidated((event) => events.push(event));
    try {
      const token = await createSession(pool);
      await deleteSession(pool, token);
      expect(events).toEqual([{ tokenHash: sessionTokenHash(token) }]);
      expect(await validateSessionWithExpiry(pool, token)).toBeNull();
      await deleteAllSessions(pool);
      expect(events.at(-1)).toEqual({ all: true });
      await setPassword(pool, "first-password");
      expect(events.at(-1)).toEqual({ all: true });
      const before = events.length;
      expect(await changePassword(pool, "wrong", "x".repeat(12))).toBe(false);
      expect(events).toHaveLength(before);
      expect(
        await changePassword(pool, "first-password", "second-password")
      ).toBe(true);
      expect(events).toHaveLength(before + 1);
    } finally {
      stop();
    }
  });
});
