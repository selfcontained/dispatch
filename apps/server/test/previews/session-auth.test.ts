import { describe, expect, it, vi } from "vitest";
import { fastifyCookie } from "@fastify/cookie";
import { sessionTokenHash } from "../../src/auth.js";
import { PreviewSessionAuth } from "../../src/previews/session-auth.js";

const SECRET = "s".repeat(64);
const COOKIE = "dispatch_session_test";
const signed = (value: string) => fastifyCookie.sign(value, SECRET);
const cookie = (name: string, value: string) =>
  `other=1; ${name}=${encodeURIComponent(signed(value))}`;

function make(
  options: {
    passwordSet?: boolean;
    devStack?: boolean;
    expiresInMs?: number | null;
  } = {}
) {
  let now = 1_000_000;
  const validate = vi.fn(async () =>
    options.expiresInMs === null
      ? null
      : { expiresAt: new Date(now + (options.expiresInMs ?? 3_600_000)) }
  );
  const auth = new PreviewSessionAuth({
    pool: {} as never,
    sessionCookie: COOKIE,
    cookieSecret: SECRET,
    devStack: options.devStack ?? false,
    passwordSet: async () => options.passwordSet ?? true,
    validate,
    now: () => now,
    subscribe: false,
  });
  return {
    auth,
    validate,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("PreviewSessionAuth", () => {
  it("accepts a signed session cookie and caches it for at most 5s", async () => {
    const { auth, validate, advance } = make();
    const headers = { cookie: cookie(COOKIE, "tok") };
    expect(await auth.authenticate(headers)).toEqual({
      ok: true,
      kind: "session",
      tag: `session:${sessionTokenHash("tok")}`,
    });
    await auth.authenticate(headers);
    expect(validate).toHaveBeenCalledTimes(1);
    advance(5_001);
    await auth.authenticate(headers);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it("caps the cache at the session's own expiry", async () => {
    const { auth, validate, advance } = make({ expiresInMs: 1_000 });
    const headers = { cookie: cookie(COOKIE, "tok") };
    await auth.authenticate(headers);
    advance(1_001);
    await auth.authenticate(headers);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it("refuses bearer tokens, unsigned cookies and unknown sessions", async () => {
    const { auth } = make();
    expect(
      await auth.authenticate({
        cookie: cookie(COOKIE, "tok"),
        authorization: "Bearer x",
      })
    ).toMatchObject({ ok: false, status: 403, code: "bearer_refused" });
    // A proxy may narrow refusal to Dispatch's own tokens.
    expect(
      await auth.authenticate(
        { cookie: cookie(COOKIE, "tok"), authorization: "Bearer app" },
        { refuseAuthorization: (value) => value === "Bearer dispatch" }
      )
    ).toMatchObject({ ok: true });
    expect(await auth.authenticate({ cookie: `${COOKIE}=tok` })).toMatchObject({
      ok: false,
      status: 401,
      code: "session_required",
    });
    const missing = make({ expiresInMs: null });
    expect(
      await missing.auth.authenticate({ cookie: cookie(COOKIE, "tok") })
    ).toMatchObject({ ok: false, code: "session_required" });
  });

  it("drops cached sessions synchronously and tells listeners", async () => {
    const { auth, validate } = make();
    const headers = { cookie: cookie(COOKIE, "tok") };
    await auth.authenticate(headers);
    const cut: Array<string | null> = [];
    auth.onInvalidate((tag) => cut.push(tag));
    auth.invalidate({ tokenHash: sessionTokenHash("tok") });
    expect(cut).toEqual([`session:${sessionTokenHash("tok")}`]);
    await auth.authenticate(headers);
    expect(validate).toHaveBeenCalledTimes(2);
    auth.invalidate({ all: true });
    expect(cut.at(-1)).toBeNull();
  });

  it("never caches an answer an invalidation raced", async () => {
    const { auth, validate } = make();
    let release!: () => void;
    validate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ expiresAt: new Date(Date.now() + 3_600_000) });
        })
    );
    const pending = auth.authenticate({ cookie: cookie(COOKIE, "tok") });
    await Promise.resolve();
    await Promise.resolve();
    auth.invalidate({ tokenHash: sessionTokenHash("tok") });
    release();
    expect(await pending).toMatchObject({ ok: false });
  });

  it("lets another token's logout race a lookup, but not a logout of all", async () => {
    const { auth, validate } = make();
    const held = () => {
      let release!: () => void;
      validate.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({ expiresAt: new Date(Date.now() + 3_600_000) });
          })
      );
      return () => release();
    };
    const settle = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    let release = held();
    const desktop = auth.authenticate({ cookie: cookie(COOKIE, "desktop") });
    await settle();
    auth.invalidate({ tokenHash: sessionTokenHash("phone") });
    release();
    expect(await desktop).toMatchObject({ ok: true });

    release = held();
    const other = auth.authenticate({ cookie: cookie(COOKIE, "other") });
    await settle();
    auth.invalidate({ all: true });
    release();
    expect(await other).toMatchObject({ ok: false });
  });

  it("rechecks tags of open connections", async () => {
    const { auth, validate } = make();
    const result = await auth.authenticate({ cookie: cookie(COOKIE, "tok") });
    if (!result.ok) throw new Error("expected ok");
    expect(await auth.isTagValid(result.tag)).toBe(true);
    validate.mockResolvedValue(null);
    auth.invalidate({ tokenHash: sessionTokenHash("tok") });
    expect(await auth.isTagValid(result.tag)).toBe(false);
    expect(await auth.isTagValid("session:unknown")).toBe(false);
  });

  it("uses a signed dev cookie only on a passwordless dev stack", async () => {
    const dev = make({ passwordSet: false, devStack: true });
    expect(await dev.auth.mode()).toBe("dev");
    expect(await dev.auth.authenticate({})).toMatchObject({
      ok: false,
      status: 401,
      code: "dev_session_required",
    });
    const devHeaders = { cookie: cookie(dev.auth.devCookieName, "who") };
    expect(await dev.auth.authenticate(devHeaders)).toEqual({
      ok: true,
      kind: "dev",
      tag: "dev:who",
    });
    expect(await dev.auth.isTagValid("dev:who")).toBe(true);
    const lan = make({ passwordSet: false, devStack: false });
    expect(await lan.auth.mode()).toBe("refused");
    expect(await lan.auth.authenticate(devHeaders)).toMatchObject({
      ok: false,
      status: 403,
      code: "password_required",
    });
    expect(await lan.auth.isTagValid("dev:who")).toBe(false);
  });
});
