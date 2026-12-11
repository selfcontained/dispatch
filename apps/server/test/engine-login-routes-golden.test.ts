import type { EngineCalls } from "@dispatch/runner-host";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildEngineLoginApp } from "./engine-login-golden-setup.js";
import { engineLoginRunner } from "./helpers/engine-login-runner.js";

/*
 * Pins main's `/api/v1/system/engines/*` responses: bodies byte for byte
 * (ids and times masked), status codes, error text and when each login state
 * shows. A scripted typed runner supplies provider states; the real routes
 * and engine manager execute. Native argv/shutdown proof is separate.
 */

let app: FastifyInstance | null = null;
let script: ReturnType<typeof engineLoginRunner>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
});
afterEach(async () => {
  // Release a held starting response even if its assertion failed.
  script?.close();
  try {
    await app?.close();
  } finally {
    app = null;
    vi.useRealTimers();
  }
});
async function build(
  opts: { installed?: boolean; mode?: string; calls?: EngineCalls } = {}
) {
  script?.close();
  script = engineLoginRunner({
    installed: opts.installed,
    signedOut: opts.mode === "signed-out",
    deferLink: opts.mode === "slow-link",
    now: () => Date.now(),
  });
  app = Fastify();
  await buildEngineLoginApp(app, { calls: opts.calls ?? script.runner });
  return app;
}

/** The body with ids and times masked, key order kept: what goes on the wire. */
function wire(body: string): string {
  return JSON.stringify(JSON.parse(body), (key, value) =>
    key === "id"
      ? "<id>"
      : key === "expiresAt" || key === "finishedAt"
        ? "<time>"
        : value
  );
}

async function call(
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: unknown
) {
  const res = await app!.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return { status: res.statusCode, body: wire(res.body), raw: res.body };
}

const loginId = (raw: string) =>
  (JSON.parse(raw) as { login: { id: string } }).login.id;

describe.each(["child"] as const)(
  "main's engine sign-in routes, local runner %s",
  (_mode) => {
    it("reports each engine's sign-in", async () => {
      await build();
      expect(await call("GET", "/api/v1/system/engines/auth")).toMatchObject({
        status: 200,
        body: '{"engines":[{"engine":"claude","installed":true,"signedIn":true,"detail":"me@example.com"},{"engine":"codex","installed":true,"signedIn":true,"detail":"ChatGPT"},{"engine":"antigravity","installed":false,"signedIn":false}]}',
      });
    });

    it("runs only main's sign-in checks for each engine's sign-in", async () => {
      await build();
      await call("GET", "/api/v1/system/engines/auth");
      // The app asks for sign-in only; actual CLI argv is also pinned by the
      // native route witness and runner's in-process provider tests.
      expect(script.calls).toEqual([
        {
          op: "engine.list",
          input: { refresh: true, include: ["signIn"] },
          at: Date.now(),
        },
      ]);
    });

    it("reports signed-out and missing engines", async () => {
      await build({ mode: "signed-out" });
      expect((await call("GET", "/api/v1/system/engines/auth")).body).toBe(
        '{"engines":[{"engine":"claude","installed":true,"signedIn":false},{"engine":"codex","installed":true,"signedIn":false},{"engine":"antigravity","installed":false,"signedIn":false}]}'
      );
      await app!.close();
      await build({ installed: false });
      expect((await call("GET", "/api/v1/system/engines/auth")).body).toBe(
        '{"engines":[{"engine":"claude","installed":false,"signedIn":false},{"engine":"codex","installed":false,"signedIn":false},{"engine":"antigravity","installed":false,"signedIn":false}]}'
      );
    });

    it("has no sign-in for other engines", async () => {
      await build();
      for (const method of ["GET", "POST"] as const) {
        expect(
          await call(method, "/api/v1/system/engines/opencode/login", {})
        ).toMatchObject({
          status: 404,
          body: '{"error":"No sign-in for that engine."}',
        });
      }
    });

    it("refuses a bad body and a missing code", async () => {
      await build();
      expect(
        await call("POST", "/api/v1/system/engines/claude/login", {
          restart: "yes",
        })
      ).toMatchObject({ status: 400, body: '{"error":"Invalid body."}' });
      expect(
        await call("POST", "/api/v1/system/engines/logins/nope/code", {})
      ).toMatchObject({
        status: 400,
        body: '{"error":"Paste the code to continue."}',
      });
    });

    it("does not know a login it never started", async () => {
      await build();
      const missing = {
        status: 404,
        body: '{"error":"Sign-in not found."}',
      };
      expect(await call("GET", "/api/v1/system/engines/logins/nope")).toEqual(
        expect.objectContaining(missing)
      );
      expect(
        await call("POST", "/api/v1/system/engines/logins/nope/code", {
          code: "x",
        })
      ).toEqual(expect.objectContaining(missing));
      expect(
        await call("DELETE", "/api/v1/system/engines/logins/nope")
      ).toEqual(expect.objectContaining(missing));
      expect(await call("GET", "/api/v1/system/engines/claude/login")).toEqual(
        expect.objectContaining({ status: 200, body: '{"login":null}' })
      );
    });

    it("signs Claude in with the code, state by state", async () => {
      await build();
      const started = await call(
        "POST",
        "/api/v1/system/engines/claude/login",
        {}
      );
      // The answer waits for the link.
      expect(started).toMatchObject({
        status: 200,
        body: '{"login":{"id":"<id>","engine":"claude","status":"waiting","needsCode":true,"expiresAt":"<time>","url":"https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz"}}',
      });
      const id = loginId(started.raw);
      expect(
        (await call("GET", "/api/v1/system/engines/claude/login")).body
      ).toBe(started.body);
      expect(
        (await call("GET", `/api/v1/system/engines/logins/${id}`)).body
      ).toBe(started.body);
      // Joining the waiting login returns it.
      const joined = await call(
        "POST",
        "/api/v1/system/engines/claude/login",
        {}
      );
      expect(loginId(joined.raw)).toBe(id);
      // The code goes in and the answer says so at once.
      expect(
        await call("POST", `/api/v1/system/engines/logins/${id}/code`, {
          code: " good ",
        })
      ).toMatchObject({
        status: 200,
        body: '{"login":{"id":"<id>","engine":"claude","status":"verifying","needsCode":true,"expiresAt":"<time>","url":"https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz"}}',
      });
      expect(
        script.calls.filter((call) => call.op === "engine.login.submit")
      ).toMatchObject([{ input: { loginId: id, code: " good " } }]);
      script.finish("claude", "succeeded", { detail: "me@example.com" });
      const done = await call("GET", "/api/v1/system/engines/claude/login");
      expect(done.body).toBe(
        '{"login":{"id":"<id>","engine":"claude","status":"succeeded","needsCode":true,"expiresAt":"<time>","detail":"me@example.com","finishedAt":"<time>"}}'
      );
      expect(loginId(done.raw)).toBe(id);
    });

    it("shows a login as starting while its link is on the way", async () => {
      await build({ mode: "slow-link" });
      const created = script.observe(
        () => script.latest("claude")?.status === "starting"
      );
      const pending = call("POST", "/api/v1/system/engines/claude/login", {});
      await created;
      expect(
        (await call("GET", "/api/v1/system/engines/claude/login")).body
      ).toBe(
        '{"login":{"id":"<id>","engine":"claude","status":"starting","needsCode":true,"expiresAt":"<time>"}}'
      );
      script.releaseLink("claude");
      expect((await pending).body).toContain('"status":"waiting"');
    });

    it("finishes Codex's device flow on its own", async () => {
      await build();
      const started = await call(
        "POST",
        "/api/v1/system/engines/codex/login",
        {}
      );
      expect(started.body).toBe(
        '{"login":{"id":"<id>","engine":"codex","status":"waiting","needsCode":false,"expiresAt":"<time>","url":"https://auth.openai.com/codex/device","userCode":"R7CN-6RVWW"}}'
      );
      const id = loginId(started.raw);
      script.finish("codex", "succeeded", { detail: "ChatGPT" });
      expect(
        (await call("GET", `/api/v1/system/engines/logins/${id}`)).body
      ).toBe(
        '{"login":{"id":"<id>","engine":"codex","status":"succeeded","needsCode":false,"expiresAt":"<time>","detail":"ChatGPT","finishedAt":"<time>"}}'
      );
    });

    it("reports a rejected code with the CLI's words", async () => {
      await build();
      const id = loginId(
        (await call("POST", "/api/v1/system/engines/claude/login", {})).raw
      );
      await call("POST", `/api/v1/system/engines/logins/${id}/code`, {
        code: "bad",
      });
      expect(
        script.calls.filter((call) => call.op === "engine.login.submit")
      ).toMatchObject([{ input: { loginId: id, code: "bad" } }]);
      script.finish("claude", "failed", { error: "OAuth error: invalid code" });
      expect(
        (await call("GET", `/api/v1/system/engines/logins/${id}`)).body
      ).toBe(
        '{"login":{"id":"<id>","engine":"claude","status":"failed","needsCode":true,"expiresAt":"<time>","error":"OAuth error: invalid code","finishedAt":"<time>"}}'
      );
    });

    it("cancels, and starts over on request", async () => {
      await build();
      const first = loginId(
        (await call("POST", "/api/v1/system/engines/claude/login", {})).raw
      );
      const fresh = await call("POST", "/api/v1/system/engines/claude/login", {
        restart: true,
      });
      const second = loginId(fresh.raw);
      expect(second).not.toBe(first);
      expect(
        (await call("GET", `/api/v1/system/engines/logins/${first}`)).body
      ).toBe(
        '{"login":{"id":"<id>","engine":"claude","status":"cancelled","needsCode":true,"expiresAt":"<time>","finishedAt":"<time>"}}'
      );
      expect(
        await call("DELETE", `/api/v1/system/engines/logins/${second}`)
      ).toMatchObject({
        status: 200,
        body: '{"login":{"id":"<id>","engine":"claude","status":"cancelled","needsCode":true,"expiresAt":"<time>","finishedAt":"<time>"}}',
      });
      // Cancelling again returns how it ended.
      expect(
        (await call("DELETE", `/api/v1/system/engines/logins/${second}`)).status
      ).toBe(200);
      expect(
        loginId((await call("GET", "/api/v1/system/engines/claude/login")).raw)
      ).toBe(second);
    });

    it("reports a missing CLI as a failed login", async () => {
      await build({ installed: false });
      expect(
        await call("POST", "/api/v1/system/engines/codex/login", {})
      ).toMatchObject({
        status: 200,
        body: '{"login":{"id":"<id>","engine":"codex","status":"failed","needsCode":false,"expiresAt":"<time>","error":"Codex is not installed on this machine.","finishedAt":"<time>"}}',
      });
    });

    it("preserves a runner-reported missing-link failure", async () => {
      const login = {
        id: "fixture-expired",
        engine: "claude",
        status: "failed",
        needsCode: true,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        error:
          "The CLI did not print a sign-in link. Run the login in a terminal on the machine running this runner.",
        finishedAt: new Date().toISOString(),
      };
      await build({ calls: { call: async () => login } as never });
      expect(
        (await call("POST", "/api/v1/system/engines/claude/login", {})).body
      ).toBe(
        '{"login":{"id":"<id>","engine":"claude","status":"failed","needsCode":true,"expiresAt":"<time>","error":"The CLI did not print a sign-in link. Run the login in a terminal on the machine running this runner.","finishedAt":"<time>"}}'
      );
    });

    it("cancels a login under way when the app closes", async () => {
      await build();
      const id = loginId(
        (await call("POST", "/api/v1/system/engines/claude/login", {})).raw
      );
      expect(script.logins.get(id)?.status).toBe("waiting");
      await app!.close();
      app = null;
      expect(script.logins.get(id)?.status).toBe("cancelled");
      expect(
        script.calls.filter((call) => call.op === "engine.login.cancel")
      ).toMatchObject([{ input: { loginId: id } }]);
    });
  }
);
