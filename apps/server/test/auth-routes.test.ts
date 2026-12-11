import Fastify from "fastify";
import cookie from "@fastify/cookie";
import type { Pool } from "pg";
import { registerAuthRoutes } from "../src/routes/auth.js";
import { LoginLinkStore } from "../src/auth.js";
import { describe, expect, it, vi } from "vitest";

import { useInjectApp } from "./helpers/inject-app.js";

const ctx = useInjectApp();

describe("encoded API paths", () => {
  it.each([
    "/%61pi/v1/templates",
    "/a%70i/v1/templates",
    "/%61%70%69/v1/templates?x=1",
  ])("requires authentication for %s", async (url) => {
    for (const method of ["GET", "POST"] as const) {
      const res = await ctx.app.inject({
        method,
        url,
        ...(method === "POST" ? { payload: {} } : {}),
      });
      expect(res.statusCode).toBe(401);
    }
    const authorized = await ctx.app.inject({
      method: "GET",
      url,
      headers: { cookie: await ctx.sessionCookie() },
    });
    expect(authorized.statusCode).toBe(200);
  });

  it("preserves public routes and leaves former encoded web MCP paths absent", async () => {
    const health = await ctx.app.inject({
      method: "GET",
      url: "/%61pi/v1/health",
    });
    expect(health.statusCode).toBe(200);
    const invalidToken = await ctx.app.inject({
      method: "POST",
      url: "/%61pi/mcp/nonexistent",
      headers: { authorization: "Bearer invalid" },
      payload: {},
    });
    expect(invalidToken.statusCode).toBe(404);
    const secret = await ctx.auth.getOrCreateAuthToken(ctx.pool);
    const validToken = ctx.auth.createAgentMcpToken(secret, "nonexistent");
    const scoped = await ctx.app.inject({
      method: "POST",
      url: "/%61pi/mcp/nonexistent",
      headers: { authorization: `Bearer ${validToken}` },
      payload: {},
    });
    expect(scoped.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/auth/status
// ---------------------------------------------------------------------------
describe("GET /api/v1/auth/status", () => {
  it("returns passwordSet=true and authenticated=false without cookie", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().passwordSet).toBe(true);
    expect(res.json().authenticated).toBe(false);
  });

  it("returns authenticated=true with valid session cookie", async () => {
    const loginRes = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: "hunter2hunter2" },
    });
    const cookie = loginRes.headers["set-cookie"] as string;

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().authenticated).toBe(true);
    expect(res.json().passwordSet).toBe(true);
  });

  it("returns authenticated=false with invalid cookie", async () => {
    const name = ctx.auth.sessionCookieName(
      await ctx.auth.getOrCreateCookieSecret(ctx.pool)
    );
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
      headers: { cookie: `${name}=s:bogus.invalidsig` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().authenticated).toBe(false);
  });

  it("ignores another server's session cookie on the same host", async () => {
    // A 0.x install (or any second server) on another port sets its own
    // cookie; browsers send it here too because cookies ignore the port.
    const valid = (await ctx.sessionCookie()).split("=").slice(1).join("=");
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
      headers: { cookie: `dispatch_session=${valid}` },
    });
    expect(res.json().authenticated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/auth/setup
// ---------------------------------------------------------------------------
describe("POST /api/v1/auth/setup", () => {
  it("rejects when password is already set", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { password: "anotherpass1" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/already set/i);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/auth/login
// ---------------------------------------------------------------------------
describe("POST /api/v1/auth/login", () => {
  it("rejects missing password", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects empty password", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: "" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects incorrect password", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: "wrongpassword" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/invalid password/i);
  });

  it("succeeds with correct password and returns session cookie", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { password: "hunter2hunter2" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(res.headers["set-cookie"]).toBeTruthy();
    const cookie = res.headers["set-cookie"] as string;
    expect(cookie).toMatch(/dispatch_session_[0-9a-f]{12}=/);
  });
});

// ---------------------------------------------------------------------------
// One-time login links
// ---------------------------------------------------------------------------
// NOTE: the mint route shares login's 5/min rate limit and this file runs
// against one shared app — keep the total number of mint calls below 5.
describe("POST /api/v1/auth/login-links", () => {
  it("rejects incorrect password", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links",
      payload: { password: "wrongpassword" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/invalid password/i);
  });

  it("returns a single-use token for the correct password", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links",
      payload: { password: "hunter2hunter2" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.token).toMatch(/^[0-9a-f]{32}$/);
    expect(body.path).toBe(`/login#login-link=${body.token}`);
    expect(body.expiresInSeconds).toBeGreaterThan(0);
    // Minting must not set a session cookie itself.
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});

describe("POST /api/v1/auth/login-links/exchange", () => {
  async function mintLink(): Promise<string> {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links",
      payload: { password: "hunter2hunter2" },
    });
    expect(res.statusCode).toBe(200);
    return res.json().token as string;
  }

  it("logs the browser in on first use", async () => {
    const token = await mintLink();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links/exchange",
      payload: { token },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const cookie = res.headers["set-cookie"] as string;
    expect(cookie).toMatch(/dispatch_session_[0-9a-f]{12}=/);

    const statusRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
      headers: { cookie },
    });
    expect(statusRes.json().authenticated).toBe(true);
  });

  it("is single-use: second exchange is rejected without a cookie", async () => {
    const token = await mintLink();

    const first = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links/exchange",
      payload: { token },
    });
    expect(first.statusCode).toBe(200);

    const second = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links/exchange",
      payload: { token },
    });
    expect(second.statusCode).toBe(401);
    expect(second.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects unknown tokens without a cookie", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login-links/exchange",
      payload: { token: "00000000000000000000000000000000" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/auth/logout
// ---------------------------------------------------------------------------
describe("POST /api/v1/auth/logout", () => {
  it("invalidates session and clears cookie", async () => {
    const cookie = await ctx.sessionCookie();

    const logoutRes = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { cookie },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(logoutRes.json().ok).toBe(true);

    const statusRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
      headers: { cookie },
    });
    expect(statusRes.json().authenticated).toBe(false);
  });

  it("succeeds without a session cookie", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/auth/change-password
// ---------------------------------------------------------------------------
describe("POST /api/v1/auth/change-password", () => {
  it("rejects missing fields", async () => {
    const cookie = await ctx.sessionCookie();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects short new password", async () => {
    const cookie = await ctx.sessionCookie();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      headers: { cookie },
      payload: {
        currentPassword: "hunter2hunter2",
        newPassword: "short",
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects wrong current password", async () => {
    const cookie = await ctx.sessionCookie();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      headers: { cookie },
      payload: {
        currentPassword: "wrongpassword",
        newPassword: "newpass12345",
      },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/incorrect/i);
  });

  it("succeeds with correct current password and issues new session", async () => {
    const cookie = await ctx.sessionCookie();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      headers: { cookie },
      payload: {
        currentPassword: "hunter2hunter2",
        newPassword: "newpass123456",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(res.headers["set-cookie"]).toBeTruthy();

    const statusRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/auth/status",
      headers: { cookie },
    });
    expect(statusRes.json().authenticated).toBe(false);
  });
});

describe("auth status exposure", () => {
  const cases = [false, true].flatMap((passwordSet) =>
    ["127.0.0.1", "::1", "::ffff:127.0.0.1", "192.168.1.20"].flatMap(
      (address) =>
        [undefined, "x-forwarded-for", "forwarded"].flatMap((header) =>
          [false, true].map((devStack) => ({
            passwordSet,
            address,
            header,
            devStack,
          }))
        )
    )
  );
  it.each(cases)(
    "exposure for %j",
    async ({ passwordSet, address, header, devStack }) => {
      vi.stubEnv("DISPATCH_DEV_STACK", devStack ? "1" : "0");
      const app = Fastify();
      try {
        await app.register(cookie);
        await registerAuthRoutes(app, {
          pool: {} as Pool,
          tls: null,
          sessionCookie: "session",
          sessionMaxAgeSeconds: 60,
          isPasswordSetCached: async () => passwordSet,
          invalidatePasswordSetCache: () => {},
          loginLinkStore: new LoginLinkStore(),
        });
        const response = await app.inject({
          method: "GET",
          url: "/api/v1/auth/status",
          remoteAddress: address,
          // Even an empty/spoofed forwarding header must not hide exposure.
          headers: header ? { [header]: "" } : {},
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
          passwordSet,
          authenticated: !passwordSet,
          exposed:
            !passwordSet &&
            !devStack &&
            (address === "192.168.1.20" || !!header),
        });
      } finally {
        await app.close();
        vi.unstubAllEnvs();
      }
    }
  );
});
