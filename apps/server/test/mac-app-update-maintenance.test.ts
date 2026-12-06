import { createHash } from "node:crypto";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { useInjectApp } from "./helpers/inject-app.js";
import { MacAppUpdateBridge } from "../src/mac-app-update-bridge.js";
import {
  RecoveryMaintenance,
  type MaintenanceDeps,
} from "../src/update-recovery/maintenance.js";

const TOKEN = "a".repeat(64);
const ctx = useInjectApp({
  env: { DISPATCH_UPDATE_OWNER: "macos-app", DISPATCH_MAC_APP_TOKEN: TOKEN },
});
let base: string;
beforeAll(async () => {
  base = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(() => vi.restoreAllMocks());

it.each(["fenced", "probation"] as const)(
  "admits only authenticated recovery transport in %s",
  async (mode) => {
    const headers = { cookie: await ctx.sessionCookie() };
    // Capture the real registered bridge, with a memory-only app transport.
    let bridge!: MacAppUpdateBridge;
    const snapshot = MacAppUpdateBridge.prototype.snapshot;
    vi.spyOn(MacAppUpdateBridge.prototype, "snapshot").mockImplementation(
      function (this: MacAppUpdateBridge) {
        bridge = this;
        return snapshot.call(this);
      }
    );
    await ctx.app.inject({ url: "/api/v1/mac-app/update", headers });
    // A legacy plaintext session must remain untouched during maintenance.
    const token = ctx.app.unsignCookie(
      headers.cookie.slice(headers.cookie.indexOf("=") + 1)
    ).value!;
    await ctx.pool.query("UPDATE sessions SET token = $1 WHERE token = $2", [
      token,
      createHash("sha256").update(token).digest("hex"),
    ]);
    const write = vi.fn();
    const detach = bridge.attach({ write, end: vi.fn() });
    const maintenance = new RecoveryMaintenance(
      {
        version: "1.8.3",
        instance: {
          instanceId: "test",
          stateDir: "/test",
          port: 0,
          macInstanceId: null,
        },
        busyReasons: async () => [],
        stopWriters: async () => {},
        quiesceHosts: async () => [],
        probeDatabase: vi.fn(),
        boundary: vi.fn(),
        exit: vi.fn(),
        log: { info: vi.fn(), warn: vi.fn() },
      } satisfies MaintenanceDeps,
      mode === "probation"
        ? {
            transactionId: "test",
            nonce: "test",
            instanceId: "test",
            expectedVersion: "1.8.3",
          }
        : null
    );
    if (mode === "fenced")
      expect((await maintenance.fence({ transactionId: "test" })).ok).toBe(
        true
      );
    const admit = RecoveryMaintenance.prototype.admit;
    vi.spyOn(RecoveryMaintenance.prototype, "admit").mockImplementation(
      (request) => admit.call(maintenance, request)
    );
    vi.spyOn(RecoveryMaintenance.prototype, "mode", "get").mockReturnValue(
      mode
    );
    try {
      const before = await ctx.pool.query(
        "SELECT token FROM sessions ORDER BY token"
      );
      const signedIn = await ctx.app.inject({
        url: "/api/v1/auth/status",
        headers,
      });
      expect(signedIn.statusCode).toBe(200);
      expect(signedIn.json()).toMatchObject({
        authenticated: true,
        updating: true,
      });
      expect(signedIn.headers["set-cookie"]).toBeUndefined();
      const signedOut = await ctx.app.inject({ url: "/api/v1/auth/status" });
      expect(signedOut.json()).toMatchObject({
        authenticated: false,
        updating: true,
      });
      for (const action of [
        "login",
        "setup",
        "login-links",
        "login-links/exchange",
        "logout",
      ]) {
        expect(
          (
            await ctx.app.inject({
              method: "POST",
              url: `/api/v1/auth/${action}`,
              payload: {},
            })
          ).statusCode
        ).toBe(503);
      }
      expect(
        (await ctx.pool.query("SELECT token FROM sessions ORDER BY token")).rows
      ).toEqual(before.rows);
      expect(maintenance.mode).toBe(mode);
      const state = {
        version: "1.8.3",
        phase: "recovery",
        availableVersion: null,
        checkedAt: null,
        error: null,
        automatic: true,
        recoveryRetry: true,
      };
      const report = (authorization: string) =>
        ctx.app.inject({
          method: "POST",
          url: "/api/v1/mac-app/state",
          headers: { authorization },
          payload: state,
        });
      expect((await report("Bearer wrong")).statusCode).toBe(401);
      expect((await report(`Bearer ${TOKEN}`)).statusCode).toBe(200);
      expect(
        (await ctx.app.inject({ url: "/api/v1/mac-app/update" })).statusCode
      ).toBe(401);
      const read = await ctx.app.inject({
        url: "/api/v1/mac-app/update",
        headers,
      });
      expect(read.statusCode).toBe(200);
      expect(read.json().state).toEqual(state);
      const retry = {
        method: "POST" as const,
        url: "/api/v1/mac-app/update/retry",
      };
      expect((await ctx.app.inject(retry)).statusCode).toBe(401);
      expect(
        (
          await ctx.app.inject({
            ...retry,
            headers: { authorization: `Bearer ${TOKEN}` },
          })
        ).statusCode
      ).toBe(401);
      expect(
        (
          await ctx.app.inject({
            url: "/api/v1/mac-app/control",
            headers: { authorization: "Bearer wrong" },
          })
        ).statusCode
      ).toBe(401);
      for (const action of ["check", "install"]) {
        expect(
          (
            await ctx.app.inject({
              method: "POST",
              url: "/api/v1/mac-app/update",
              headers,
              payload: { action },
            })
          ).statusCode
        ).toBe(503);
      }
      expect(
        (
          await ctx.app.inject({
            method: "POST",
            url: "/api/v1/agents",
            headers,
            payload: {},
          })
        ).statusCode
      ).toBe(503);
      expect(write).not.toHaveBeenCalled();
      expect((await ctx.app.inject({ ...retry, headers })).statusCode).toBe(
        202
      );
      expect(write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(write.mock.calls[0][0]).slice(6))).toMatchObject(
        { action: "retry" }
      );
      const controller = new AbortController();
      try {
        const response = await fetch(`${base}/api/v1/mac-app/control`, {
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          '"type":"ready"'
        );
        expect((await report(`Bearer ${TOKEN}`)).statusCode).toBe(200);
        const send = vi.spyOn(bridge, "send");
        for (const action of ["check", "install"]) {
          expect(
            (
              await ctx.app.inject({
                method: "POST",
                url: "/api/v1/mac-app/update",
                headers,
                payload: { action },
              })
            ).statusCode
          ).toBe(503);
        }
        expect(send).not.toHaveBeenCalled();
        expect((await ctx.app.inject({ ...retry, headers })).statusCode).toBe(
          202
        );
        expect(send.mock.calls).toEqual([["retry"]]);
        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          '"action":"retry"'
        );
      } finally {
        controller.abort();
      }
      expect(
        (await ctx.pool.query("SELECT token FROM sessions ORDER BY token")).rows
      ).toEqual(before.rows);
    } finally {
      detach();
    }
  }
);
