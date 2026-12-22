import Fastify, { type FastifyInstance } from "fastify";
import { fastifyCookie } from "@fastify/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewMetadata, PreviewSessionResponse } from "@dispatch/shared";
import {
  controllerOriginOf,
  registerPreviewRoutes,
} from "../../src/routes/previews.js";
import { PreviewSessionAuth } from "../../src/previews/session-auth.js";
import type { PreviewWakeContext } from "../../src/previews/service.js";

const SECRET = "c".repeat(64);
const COOKIE = "dispatch_session_routes";
const ID = "prv_routepreview01";

const metadata: PreviewMetadata = {
  id: ID,
  agentId: "agt_a",
  runnerId: "rnr_local",
  runnerLabel: "Local",
  title: "App",
  port: 5173,
  path: "/docs?x=1",
  status: "open",
  openUrl: `/api/v1/previews/${ID}/open`,
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
  closedAt: null,
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function build(
  options: {
    passwordSet?: boolean;
    devStack?: boolean;
    tls?: boolean;
    externalTls?: boolean;
    session?: (
      id: string,
      ctx: PreviewWakeContext
    ) => PreviewSessionResponse | null;
  } = {}
) {
  const app = Fastify();
  apps.push(app);
  await app.register(fastifyCookie, { secret: SECRET });
  const routes: Array<{ url: string; config: unknown }> = [];
  app.addHook("onRoute", (route) =>
    routes.push({ url: route.url, config: route.config })
  );
  const auth = new PreviewSessionAuth({
    pool: {} as never,
    sessionCookie: COOKIE,
    cookieSecret: SECRET,
    devStack: options.devStack ?? false,
    passwordSet: async () => options.passwordSet ?? true,
    validate: async (token) =>
      token === "good" ? { expiresAt: new Date(Date.now() + 3_600_000) } : null,
    subscribe: false,
  });
  const allowHostname = vi.fn();
  const session = vi.fn(async (id: string, ctx: PreviewWakeContext) =>
    options.session
      ? options.session(id, ctx)
      : id === ID
        ? {
            status: "ready" as const,
            frameOrigin: `${ctx.scheme}://${ctx.hostname.includes(":") ? `[${ctx.hostname.replace(/^\[|\]$/g, "")}]` : ctx.hostname}:47001`,
            frameUrl: `${ctx.scheme}://${ctx.hostname.includes(":") ? `[${ctx.hostname.replace(/^\[|\]$/g, "")}]` : ctx.hostname}:47001${metadata.path}`,
            preview: metadata,
          }
        : null
  );
  await registerPreviewRoutes(app, {
    previews: {
      session,
      metadata: async (ids: readonly string[]) =>
        Object.fromEntries(
          ids.filter((id) => id === ID).map((id) => [id, metadata])
        ),
      proxy: { allowHostname },
    } as never,
    auth,
    tls: options.tls ?? true,
    externalTls: options.externalTls,
    devStack: options.devStack ?? false,
  });
  await app.ready();
  return { app, session, allowHostname, routes, auth };
}

const signedCookie = (name: string, value: string) =>
  `${name}=${encodeURIComponent(fastifyCookie.sign(value, SECRET))}`;
const session = signedCookie(COOKIE, "good");

describe("preview routes", () => {
  it("marks browser routes for their own auth", async () => {
    const { routes } = await build();
    const flagged = routes
      .filter(
        (route) =>
          (route.config as { previewBrowserAuth?: boolean } | undefined)
            ?.previewBrowserAuth
      )
      .map((route) => route.url);
    expect(new Set(flagged)).toEqual(
      new Set([
        "/api/v1/previews/dev-session",
        "/api/v1/previews/:id/session",
        "/api/v1/previews/:id/open",
      ])
    );
    expect(flagged).not.toContain("/api/v1/previews");
  });

  it("reads metadata in batches without waking", async () => {
    const { app, session: wake } = await build();
    const res = await app.inject(
      `/api/v1/previews?ids=${ID},prv_unknownunknown,bad`
    );
    expect(res.json()).toEqual({ previews: { [ID]: metadata } });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(wake).not.toHaveBeenCalled();
    const many = Array.from({ length: 51 }, (_, i) => `prv_x${i}xxxxxxx`).join(
      ","
    );
    expect((await app.inject(`/api/v1/previews?ids=${many}`)).statusCode).toBe(
      400
    );
  });

  it("redirects a signed-out navigation to login and refuses JSON callers", async () => {
    const { app } = await build();
    const html = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { accept: "text/html", host: "dispatch.test:6767" },
    });
    expect(html.statusCode).toBe(302);
    expect(html.headers.location).toBe(
      `/login?next=${encodeURIComponent(`/api/v1/previews/${ID}/open`)}`
    );
    expect(html.headers["cache-control"]).toBe("no-store");
    expect(html.headers["referrer-policy"]).toBe("no-referrer");
    const json = await app.inject({ url: `/api/v1/previews/${ID}/open` });
    expect(json.statusCode).toBe(401);
  });

  it("opens to the proxy origin built from the validated Host, bracketing IPv6", async () => {
    const { app, session: wake, allowHostname } = await build();
    const open = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { accept: "text/html", cookie: session, host: "[::1]:6767" },
    });
    expect(open.statusCode).toBe(302);
    expect(open.headers.location).toBe("https://[::1]:47001/docs?x=1");
    expect(wake.mock.calls[0]![1]).toMatchObject({
      scheme: "https",
      hostname: "[::1]",
    });
    expect(allowHostname).toHaveBeenCalledWith("[::1]");
    const bad = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { cookie: session, host: "evil.test/x" },
    });
    expect(bad.statusCode).toBe(404);
  });

  it("refuses HEAD, prefetch and bearer tokens without waking", async () => {
    const { app, session: wake } = await build();
    const head = await app.inject({
      method: "HEAD",
      url: `/api/v1/previews/${ID}/open`,
      headers: { cookie: session },
    });
    expect(head.statusCode).toBe(405);
    const prefetch = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { cookie: session, "sec-purpose": "prefetch" },
    });
    expect(prefetch.statusCode).toBe(403);
    const bearer = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { cookie: session, authorization: "Bearer x" },
    });
    expect(bearer.statusCode).toBe(403);
    const sessionBearer = await app.inject({
      method: "POST",
      url: `/api/v1/previews/${ID}/session`,
      headers: { cookie: session, authorization: "Bearer x" },
    });
    expect(sessionBearer.statusCode).toBe(403);
    expect(wake).not.toHaveBeenCalled();
  });

  it("sends a passwordless dev stack to the bootstrap page, then mints its cookie", async () => {
    const { app, auth } = await build({
      passwordSet: false,
      devStack: true,
      tls: false,
    });
    const open = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { accept: "text/html", host: "192.168.1.5:6767" },
    });
    expect(open.statusCode).toBe(302);
    expect(open.headers.location).toBe(`/preview-open/${ID}`);
    // The mint is origin-checked.
    const foreign = await app.inject({
      method: "POST",
      url: "/api/v1/previews/dev-session",
      headers: { host: "192.168.1.5:6767", origin: "http://evil.test" },
    });
    expect(foreign.statusCode).toBe(403);
    const minted = await app.inject({
      method: "POST",
      url: "/api/v1/previews/dev-session",
      headers: { host: "192.168.1.5:6767", origin: "http://192.168.1.5:6767" },
    });
    expect(minted.statusCode).toBe(200);
    const setCookie = String(minted.headers["set-cookie"]);
    expect(setCookie).toContain(`${auth.devCookieName}=`);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const devCookie = setCookie.split(";")[0]!;
    const ready = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: {
        accept: "text/html",
        host: "192.168.1.5:6767",
        cookie: devCookie,
      },
    });
    expect(ready.statusCode).toBe(302);
    expect(ready.headers.location).toBe("http://192.168.1.5:47001/docs?x=1");
    // The session endpoint mints on an origin-checked POST.
    const wake = await app.inject({
      method: "POST",
      url: `/api/v1/previews/${ID}/session`,
      headers: { host: "192.168.1.5:6767", origin: "http://192.168.1.5:6767" },
    });
    expect(wake.json()).toMatchObject({ status: "ready" });
    expect(String(wake.headers["set-cookie"])).toContain(auth.devCookieName);
  });

  it("refuses passwordless LAN access until a password is set", async () => {
    const { app, session: wake } = await build({
      passwordSet: false,
      devStack: false,
    });
    const open = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { accept: "text/html" },
    });
    expect(open.statusCode).toBe(403);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/previews/${ID}/session`,
    });
    expect(res.json()).toEqual({
      status: "proxy_unavailable",
      reason: "password_required",
      preview: metadata,
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/previews/dev-session",
        })
      ).statusCode
    ).toBe(404);
    expect(wake).not.toHaveBeenCalled();
  });

  it("reports external TLS termination as proxy_unavailable", async () => {
    const { app, session: wake } = await build({ tls: false });
    await app.inject({
      method: "POST",
      url: `/api/v1/previews/${ID}/session`,
      headers: {
        cookie: session,
        host: "dispatch.test",
        origin: "https://dispatch.test",
      },
    });
    expect(wake.mock.calls[0]![1]).toMatchObject({
      scheme: "http",
      unavailable: "external_tls",
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/previews/${ID}/session`,
      headers: { cookie: session, host: "192.168.1.5:6767" },
    });
    expect(wake.mock.calls[1]![1].unavailable).toBeUndefined();
    const flagged = await build({ tls: true, externalTls: true });
    await flagged.app.inject({
      method: "POST",
      url: `/api/v1/previews/${ID}/session`,
      headers: { cookie: session, host: "dispatch.test" },
    });
    expect(flagged.session.mock.calls[0]![1].unavailable).toBe("external_tls");
  });

  it("answers unavailable opens without redirecting", async () => {
    const { app } = await build({
      session: (id) =>
        id === ID
          ? { status: "closed", preview: { ...metadata, status: "closed" } }
          : null,
    });
    const res = await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: { accept: "text/html", cookie: session, host: "dispatch.test" },
    });
    expect(res.statusCode).toBe(410);
    expect(res.headers.location).toBeUndefined();
    expect(
      (
        await app.inject({
          url: `/api/v1/previews/prv_nosuchpreview/open`,
          headers: { cookie: session, host: "dispatch.test" },
        })
      ).statusCode
    ).toBe(404);
  });
  it("trusts only the same-origin Dispatch page that asks for a session", async () => {
    const { app, session: wake } = await build();
    const ask = (headers: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: `/api/v1/previews/${ID}/session`,
        headers: { cookie: session, ...headers },
      });
    expect(
      (
        await ask({
          host: "Dispatch.test:6767",
          origin: "http://dispatch.test:6767",
        })
      ).statusCode
    ).toBe(200);
    // Another port on the same host (a preview, the app) is never trusted.
    await ask({
      host: "dispatch.test:6767",
      origin: "http://dispatch.test:47001",
    });
    await ask({
      host: "dispatch.test:6767",
      origin: "https://dispatch.test:6767",
    });
    await ask({ host: "dispatch.test:6767" });
    await ask({ host: "dispatch.test:6767", origin: "null" });
    expect(wake.mock.calls.map(([, ctx]) => ctx.controllerOrigin)).toEqual([
      "http://dispatch.test:6767",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // A top-level open has no framing page to trust.
    await app.inject({
      url: `/api/v1/previews/${ID}/open`,
      headers: {
        accept: "text/html",
        cookie: session,
        host: "dispatch.test:6767",
        origin: "http://dispatch.test:6767",
      },
    });
    expect(wake.mock.calls.at(-1)![1].controllerOrigin).toBeUndefined();
  });
  it("records an https Dispatch origin, default port and all", () => {
    const at = (protocol: string, host: string, origin?: string) =>
      controllerOriginOf({ protocol, headers: { host, origin } } as never);
    expect(
      at("https", "dispatch.test:6767", "https://dispatch.test:6767")
    ).toBe("https://dispatch.test:6767");
    expect(at("https", "dispatch.test", "https://dispatch.test")).toBe(
      "https://dispatch.test"
    );
    expect(at("https", "[::1]:6767", "https://[::1]:6767")).toBe(
      "https://[::1]:6767"
    );
    // A plain-HTTP page never vouches for an HTTPS Dispatch, or vice versa.
    expect(at("https", "dispatch.test:6767", "http://dispatch.test:6767")).toBe(
      undefined
    );
    expect(at("http", "dispatch.test:6767", "https://dispatch.test:6767")).toBe(
      undefined
    );
  });
});
