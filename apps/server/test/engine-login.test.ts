import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { buildEngineLoginApp } from "./engine-login-golden-setup.js";
describe("engine login routes", () => {
  // No CLI on the local runner: configured where nothing is.
  const missing = path.join(os.tmpdir(), "dispatch-no-such-engine-cli");
  const app = Fastify();

  const home = mkdtempSync("/tmp/app-login-routes-");
  let cleanup = async () => {};
  beforeAll(async () => {
    cleanup = await buildEngineLoginApp(app, {
      bins: {
        claude: missing,
        codex: missing,
        opencode: missing,
        antigravity: missing,
      },
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await cleanup();
    rmSync(home, { recursive: true, force: true });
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
