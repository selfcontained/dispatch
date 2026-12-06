import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { engineLoginRunner } from "./helpers/engine-login-runner.js";
import { buildEngineLoginApp } from "./engine-login-golden-setup.js";
describe("engine login routes", () => {
  const app = Fastify();
  let script: ReturnType<typeof engineLoginRunner>;
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    script = engineLoginRunner({ installed: false, now: () => Date.now() });
    await buildEngineLoginApp(app, { calls: script.runner });
    await app.ready();
  });
  afterAll(async () => {
    script?.close();
    try {
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("has no sign-in for other engines", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/system/engines/opencode/login",
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it("wants a code", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/system/engines/logins/nope/code",
      payload: { code: "" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("does not know a login it never started", async () => {
    for (const [method, url, payload] of [
      ["GET", "/api/v1/system/engines/logins/nope", undefined],
      ["DELETE", "/api/v1/system/engines/logins/nope", undefined],
      ["POST", "/api/v1/system/engines/logins/nope/code", { code: "x" }],
    ] as const) {
      const res = await app.inject({ method, url, payload });
      expect(res.statusCode).toBe(404);
    }
  });

  it("reports a missing CLI as a failed login", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/system/engines/codex/login",
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().login).toMatchObject({ status: "failed" });
  });
});
