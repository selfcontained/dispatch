import { PassThrough } from "node:stream";
import type {
  CallerChannel,
  Runner,
  RunnerSignInEvent,
} from "@dispatch/runner-protocol/contract";
import { createRunnerSignInReports } from "../src/runners/host.js";
import { UiEventBroker } from "../src/server/ui-events.js";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import {
  createTestEngineManager,
  createTestSnapshots,
} from "./helpers/runner-host-public.js";
import {
  registerRunnerGitHub,
  RunnerGitHubAccounts,
} from "../src/routes/runner-github.js";

afterEach(() => vi.useRealTimers());
it("records engine transitions for snapshot-only reads and rejects a late pending reply", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-08T12:00:00Z") });
  const snapshots = createTestSnapshots(null);
  const calls = vi.fn(() => {
    throw new Error("No status polling");
  });
  const signedIn = vi.fn();
  const managerDeps = {
    snapshots,
    onSignedIn: signedIn,
    engineActions: {
      calls,
      models: () => ({ defaultModel: null, models: [] }),
      usage: () => {
        throw new Error("unused");
      },
      updates: () => ({ read: async () => ({}) }) as never,
    },
  };
  const manager = createTestEngineManager(managerDeps);
  const scope = { runnerId: "runner" };
  const login = {
    id: "signin",
    engine: "claude",
    status: "starting",
    needsCode: true,
    expiresAt: "2026-12-08T12:15:00Z",
  } as const;
  await manager.recordSignIn(scope, login);
  const pending = {
    ...login,
    status: "waiting",
    url: "https://claude.com/login",
    userCode: "ONE-TIME",
  } as const;
  await manager.recordSignIn(scope, pending);
  expect((await manager.currentLogin(scope, "claude")).login).toEqual(pending);
  expect(snapshots.view("runner")?.engineLogins).toEqual([pending]);
  expect(calls).not.toHaveBeenCalled();
  vi.setSystemTime(new Date("2026-12-08T12:16:00Z"));
  expect(await manager.currentLogin(scope, "claude")).toEqual({ ok: true });
  vi.setSystemTime(new Date("2026-12-08T12:01:00Z"));
  const done = {
    ...login,
    status: "succeeded",
    finishedAt: "2026-12-08T12:01:00Z",
  } as const;
  await manager.recordSignIn(scope, done);
  const changed = vi.fn();
  const off = snapshots.onChange(changed);
  await manager.recordSignIn(scope, {
    finishedAt: done.finishedAt,
    status: done.status,
    engine: done.engine,
    id: done.id,
    expiresAt: done.expiresAt,
    needsCode: done.needsCode,
  });
  const restoredManager = createTestEngineManager(managerDeps);
  await restoredManager.recordSignIn(scope, done);
  expect(changed).not.toHaveBeenCalled();
  off();
  await manager.recordSignIn(scope, pending);
  expect(snapshots.view("runner")?.engineLogins).toEqual([done]);
  expect(signedIn).toHaveBeenCalledExactlyOnceWith(scope, "claude");
});
it("stores GitHub device and terminal states and rejects replies overtaken by a push", () => {
  const snapshots = createTestSnapshots(null);
  const accounts = new RunnerGitHubAccounts(snapshots);
  const action = accounts.act("runner");
  const pending = {
    status: "pending",
    code: "ABCD-1234",
    verificationUrl: "https://github.com/login/device",
  } as const;
  accounts.act("runner");
  accounts.record("runner", pending);
  expect(snapshots.view("runner")?.github).toEqual(pending);
  accounts.act("runner");
  accounts.record("runner", { status: "signed-in", login: "octocat" });
  const changed = vi.fn();
  const off = snapshots.onChange(changed);
  accounts.record("runner", { login: "octocat", status: "signed-in" });
  expect(changed).not.toHaveBeenCalled();
  off();
  accounts.recordAction("runner", pending, action);
  expect(accounts.stored("runner")).toEqual({
    status: "signed-in",
    login: "octocat",
  });
  accounts.act("runner");
  accounts.record("runner", { status: "failed", message: "Denied" });
  expect(accounts.stored("runner")).toEqual({
    status: "failed",
    message: "Denied",
  });
});

it("serves pending device state from the snapshot without asking the runner", async () => {
  const accounts = new RunnerGitHubAccounts(createTestSnapshots(null));
  const pending = {
    status: "pending",
    code: "ABCD-1234",
    verificationUrl: "https://github.com/login/device",
  } as const;
  accounts.record("runner", pending);
  const forRunner = vi.fn(() => {
    throw new Error("No polling");
  });
  const app = Fastify();
  registerRunnerGitHub(app, { for: forRunner }, accounts);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/runners/runner/github",
    });
    expect(response.json()).toEqual(pending);
    expect(forRunner).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each(["engine", "github"] as const)(
  "publishes runners.changed when the runner pushes a %s sign-in transition",
  async (kind) => {
    const snapshots = createTestSnapshots(null);
    const manager = createTestEngineManager({
      snapshots,
      engineActions: {
        calls: () => {
          throw new Error("No status polling");
        },
        models: () => ({ defaultModel: null, models: [] }),
        usage: () => {
          throw new Error("unused");
        },
        updates: () => ({ read: async () => ({}) }) as never,
      },
    });
    const accounts = new RunnerGitHubAccounts(snapshots);
    const broker = new UiEventBroker();
    const stream = new PassThrough();
    const disconnect = broker.subscribe(stream);
    const stopSnapshots = broker.watchRunnerSnapshots(snapshots);
    let push: ((event: RunnerSignInEvent) => void) | undefined;
    const subscribed = Promise.withResolvers<void>();
    const recorded = Promise.withResolvers<void>();
    const channel: CallerChannel<"runner.signin.watch"> = {
      write(message) {
        expect(message).toEqual({ type: "subscribe" });
        subscribed.resolve();
      },
      onData(listener) {
        push = listener;
        return () => {
          push = undefined;
        };
      },
      onClose() {
        return () => {};
      },
      close() {},
    };
    const reports = createRunnerSignInReports(async (id, event) => {
      if (event.type === "login_update")
        await manager.recordSignIn({ runnerId: id }, event.login);
      else {
        accounts.act(id);
        accounts.record(id, event.account);
        snapshots.set(id, "github-login", event);
      }
      recorded.resolve();
    });
    try {
      reports.watch("runner", {
        connection: { state: "ready", epoch: 1 },
        open: async () => ({ info: {}, channel }),
      } as unknown as Runner);
      await subscribed.promise;
      push!(
        kind === "engine"
          ? {
              type: "login_update",
              login: {
                id: "push-login",
                engine: "claude",
                status: "waiting",
                needsCode: false,
                url: "https://example.com/device",
              },
            }
          : {
              type: "github_login_update",
              phase: "waiting",
              account: {
                status: "pending",
                code: "ABCD-1234",
                verificationUrl: "https://github.com/login/device",
              },
            }
      );
      await recorded.promise;
      expect(
        snapshots.get("runner", kind === "engine" ? "engine-logins" : "github")
      ).toBeDefined();
      const bytes: unknown = stream.read();
      expect(Buffer.isBuffer(bytes) && bytes.toString()).toContain(
        `data: {"type":"runners.changed","snapshot":"${kind === "engine" ? "engine-logins" : "github"}"}`
      );
    } finally {
      reports.close();
      stopSnapshots();
      disconnect();
      stream.destroy();
    }
  }
);
