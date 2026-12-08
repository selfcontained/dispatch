import { createInProcessUpcallLane } from "@dispatch/runner-host/testing";
import type { UpcallHandler } from "@dispatch/runner-protocol/contract";
import { runnerRuntimeDirectory } from "@dispatch/runner-utils/shared/process/runner-runtime";
/**
 * Shared harness for integration tests that boot a full Fastify app against an
 * isolated test database.  Eliminates the duplicated beforeAll / afterAll /
 * uncaughtException-filter boilerplate across route-level test files.
 *
 * Usage:
 *
 *   const ctx = useInjectApp();           // registers beforeAll + afterAll
 *   // ctx.pool, ctx.app, ctx.auth are populated by beforeAll
 *
 *   beforeEach(async () => {
 *     // per-test table cleanup
 *     sessionCookie = await ctx.sessionCookie();
 *   });
 */
import { access } from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  createInjectedRunner,
  type EnrolledRunnerOptions,
} from "./inject-runner.js";
import { startInProcessCheckoutRunner } from "./inprocess-checkout-runner.js";
import { stateDir, statePath } from "../../src/state-dir.js";
import { assertNoInstallPaths } from "../../../../scripts/test-support/isolated-state.js";

import {
  setupTestDb,
  teardownTestDb,
  runTestMigrations,
  getTestDatabaseUrl,
} from "../db/setup.js";

export interface InjectAppContext {
  pool: Pool;
  app: FastifyInstance;
  auth: typeof import("../../src/auth.js");
  mcpFetch(path: string, init?: RequestInit): Promise<Response>;
  mcpInject(input: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    payload?: unknown;
  }): Promise<{ statusCode: number; body: string; json(): any }>;

  /** Create a fresh session and return a signed cookie string ready for inject(). */
  sessionCookie: () => Promise<string>;
  /**
   * `POST /api/v1/agents` returns while the launch runs in the background.
   * A test that then reads or mutates the agent races that launch (status
   * flips, startup events land, the row may even be gone by the time the
   * launch writes). Wait here for the launch to settle first.
   */
  awaitLaunched: (agentId: string) => Promise<void>;
  /** Prepare a fixture checkout through the actual app runner connection. */
  prepareWorkspace: (agentId: string, directory: string) => Promise<void>;
  runner?: { id: string };
}

export interface InjectAppOptions {
  /** Whether to POST /auth/setup with a password (default: true). */
  setupAuth?: boolean;
  /** Extra env vars to set during the test; cleaned up in afterAll. */
  env?: Record<string, string>;
  enrolledRunner?: EnrolledRunnerOptions;
  checkoutExecute?: NonNullable<
    Parameters<typeof startInProcessCheckoutRunner>[0]
  >["execute"];
}

export function useInjectApp(opts?: InjectAppOptions): InjectAppContext {
  const setupAuth = opts?.setupAuth ?? true;
  const extraEnv = {
    ...opts?.env,
    ...(opts?.enrolledRunner && {
      DISPATCH_RUNNERS: "1",
      DISPATCH_RUNNER_HOST: "127.0.0.1",
      DISPATCH_RUNNER_PORT: "0",
      DISPATCH_RUNNER_ENDPOINT_HOST: "127.0.0.1",
    }),
  };
  let upcalls: ((runnerId: string) => UpcallHandler) | undefined;
  const mcpLanes = new Map<
    string,
    Awaited<ReturnType<typeof createInProcessUpcallLane>>
  >();
  let closeRunner: (() => Promise<void>) | undefined;
  // Each file owns its app state and checkout receipts. Set the path before
  // the server module reads config; the runner itself stays in process.
  let agentStateRoot: string | undefined;

  const ctx = {} as InjectAppContext;
  ctx.mcpFetch = async (path, init = {}) => {
    if (!upcalls) throw new Error("MCP upcall handler is not initialized");
    const match = /^\/mcp\/(?:jobs\/[^/]+\/)?(agt_[^/]+)$/.exec(path);
    if (!match) return Response.json({ error: "Not found" }, { status: 404 });
    const runnerId =
      (
        await ctx.pool.query("SELECT runner_id FROM agents WHERE id = $1", [
          match[1],
        ])
      ).rows[0]?.runner_id ??
      (await import("../../src/runners/host.js")).defaultRunnerId();
    let lane = mcpLanes.get(runnerId);
    if (!lane) {
      lane = await createInProcessUpcallLane("local", upcalls(runnerId));
      mcpLanes.set(runnerId, lane);
    }
    const headers = new Headers(init.headers);
    try {
      const response = await lane.request({
        path,
        authorization: headers.get("authorization") ?? "",
        body: String(init.body ?? "{}"),
        contentType: headers.get("content-type") ?? "application/json",
        accept: headers.get("accept") ?? "application/json, text/event-stream",
      });
      return new Response(response.body || null, {
        status: response.head.status,
        headers: { "content-type": response.head.contentType },
      });
    } catch (error) {
      const status =
        (
          {
            unauthenticated: 401,
            forbidden: 403,
            not_found: 404,
            too_large: 413,
          } as Record<string, number>
        )[(error as { code: string }).code] ?? 503;
      return Response.json({ error: (error as Error).message }, { status });
    }
  };
  ctx.mcpInject = async ({ url, headers, payload }) => {
    const response = await ctx.mcpFetch(url, {
      headers,
      body: JSON.stringify(payload ?? {}),
    });
    const body = await response.text();
    return { statusCode: response.status, body, json: () => JSON.parse(body) };
  };
  const launches = new Map<string, Promise<unknown>>();
  let restoreLaunchObserver: (() => void) | undefined;
  ctx.awaitLaunched = async (agentId) => {
    const pending = launches.get(agentId);
    if (!pending) throw new Error(`No observed launch for ${agentId}`);
    await pending.catch(() => {}); // Failed launches persist their error state too.
  };

  beforeAll(async () => {
    const pool = await setupTestDb();
    await runTestMigrations();

    process.env.DATABASE_URL = getTestDatabaseUrl();
    process.env.DISPATCH_AGENT_RUNTIME = "inert";
    process.env.DISPATCH_PORT = "0";
    process.env.DISPATCH_HOST = "127.0.0.1";
    for (const [k, v] of Object.entries(extraEnv)) {
      process.env[k] = v;
    }
    // Every location the app resolves stays out of real installations.
    assertNoInstallPaths(process.env, {
      stateDir: stateDir(),
      filesRoot: process.env.DISPATCH_FILES_ROOT ?? statePath("files"),
    });
    if (!process.env.DISPATCH_AGENT_STATE_ROOT) {
      agentStateRoot = realpathSync(
        mkdtempSync(path.join(os.tmpdir(), "dispatch-test-agents-"))
      );
      process.env.DISPATCH_AGENT_STATE_ROOT = agentStateRoot;
    }

    const auth = await import("../../src/auth.js");
    const composition = await import("../../src/runners/host.js");
    const injectedRunner =
      opts?.enrolledRunner && createInjectedRunner(opts.enrolledRunner);
    const createManaged = composition.createManagedRunnerDirectory;
    const managedObserver =
      injectedRunner &&
      vi
        .spyOn(composition, "createManagedRunnerDirectory")
        .mockImplementation((enrollment, ports) => {
          const managed = createManaged(enrollment, ports);
          return {
            ...managed,
            directory: composition.runnerDirectory({
              ...ports,
              remote: injectedRunner.remote,
            }),
          };
        });
    const checkout = await startInProcessCheckoutRunner({
      execute: opts?.checkoutExecute,
      installDependencies: async (directory, report) => {
        // Route fixtures contain no dependency projects. A new one needs an
        // explicit script, rather than accidentally invoking a package manager.
        for (const manifest of [
          "pnpm-lock.yaml",
          "yarn.lock",
          "package-lock.json",
          "bun.lock",
          "bun.lockb",
        ])
          if (
            await access(path.join(directory, manifest)).then(
              () => true,
              (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return false;
                throw error;
              }
            )
          )
            throw new Error(`Unscripted dependency project: ${manifest}`);
        await report({
          status: "done",
          detail:
            "No supported lockfile found; automatic dependency installation skipped.",
        });
      },
    });
    checkout.fixture.on("session.list", async () => ({ sessions: [] }));
    checkout.fixture.on("session.stop", async () => ({}));
    checkout.fixture.on("session.discard", async () => ({}));
    checkout.fixture.on("engine.list", async () => ({ entries: [] }));
    checkout.fixture.on("engine.status", async () => ({
      engines: [],
      updateBlocked: false,
    }));
    checkout.fixture.on("runner.health", async () => ({
      version: "fixture",
      sessions: 0,
      working: 0,
      cpuPercent: 0,
      memoryUsed: 0,
      memoryTotal: 1,
    }));
    let resolveHealth!: () => void;
    let rejectHealth!: (error: unknown) => void;
    const firstHealth = new Promise<void>((resolve, reject) => {
      resolveHealth = resolve;
      rejectHealth = reject;
    });
    const refreshHealth = composition.refreshRunnerHealth;
    const healthObserver = vi
      .spyOn(composition, "refreshRunnerHealth")
      .mockImplementation((...args) => {
        const pending = refreshHealth(...args);
        void pending.then(resolveHealth, rejectHealth);
        return pending;
      });
    let started = false;
    let readiness = Promise.resolve();
    const lifecycle: ReturnType<typeof composition.createRunnerLifecycle> = {
      onUpcall: (factory) => {
        upcalls = factory;
      },
      connection: () => (started ? checkout.session : undefined),
      status: () => (started ? { state: "ready" } : { state: "starting" }),
      writers: {
        activity: async () => "idle",
        freeze: checkout.freeze,
        thaw: checkout.thaw,
        frozenSessions: async () => 0,
        frozenProof: async () => ({
          sessions: 0,
          runtimeDirectory: runnerRuntimeDirectory(),
        }),
      },
      start(input) {
        started = true;
        readiness = (async () => {
          if (input.frozen) await checkout.freeze();
          // The app readiness callback is delivered after its database gate.
          await lifecycleOptions!.databaseReady();
          if (started) input.onReady();
        })();
      },
      async stop() {
        started = false;
        await readiness;
        await checkout.stop();
      },
    };
    let lifecycleOptions:
      | Parameters<typeof composition.createRunnerLifecycle>[0]
      | undefined;
    const observer = vi
      .spyOn(composition, "createRunnerLifecycle")
      .mockImplementation((options) => {
        lifecycleOptions = options;
        return lifecycle;
      });
    const { AgentManager } = await import("../../src/agents/manager.js");
    // Observe actual detached work; a status read is not a completion handshake.
    const prototype = AgentManager.prototype as unknown as {
      launchAgent(input: { id: string }): Promise<unknown>;
    };
    const launchAgent = prototype.launchAgent;
    const launchObserver = vi
      .spyOn(prototype, "launchAgent")
      .mockImplementation(function (this: typeof prototype, input) {
        const pending = launchAgent.call(this, input);
        launches.set(input.id, pending);
        return pending;
      });
    restoreLaunchObserver = () => launchObserver.mockRestore();
    let serverModule: typeof import("../../src/server.js");
    try {
      serverModule = await import("../../src/server.js");
    } finally {
      observer.mockRestore();
      managedObserver?.mockRestore();
    }
    ctx.prepareWorkspace = async (agentId, directory) => {
      const { pathFromWire, sessionFromWire } =
        await import("@dispatch/runner-protocol/contract");
      const connection = lifecycle?.connection();
      if (!connection)
        throw new Error("The app's runner connection is unavailable");
      await connection.call(
        "workspace.prepare",
        {
          session: sessionFromWire(agentId),
          source: { directory: pathFromWire(directory) },
          copyIgnored: [],
          installDependencies: false,
        },
        { wait: true }
      );
    };
    // Node's HTTP drain invokes destroySoon on injected sockets too. Supply
    // that missing socket operation instead of waiting out its 500ms timer.
    serverModule.app.addHook("onRequest", async (request, reply) => {
      const socket = request.raw.socket;
      if (typeof socket.destroySoon !== "function")
        socket.destroySoon = () => {
          reply.raw.destroy();
          return socket;
        };
    });
    const app = await serverModule.initializeApp({
      runMigrations: false,
      reconcileState: false,
      superviseRunners: {},
    });

    await firstHealth;
    healthObserver.mockRestore();

    if (setupAuth) {
      const setupResponse = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { password: "hunter2hunter2" },
      });
      expect(setupResponse.statusCode).toBe(200);
    }

    ctx.pool = pool;
    ctx.app = app;
    ctx.auth = auth;
    ctx.sessionCookie = async () => {
      const session = await auth.createSession(pool);
      const signed = (
        app as FastifyInstance & { signCookie: (value: string) => string }
      ).signCookie(session);
      const secret = await auth.getOrCreateCookieSecret(pool);
      return `${auth.sessionCookieName(secret)}=${signed}`;
    };
    if (opts?.enrolledRunner) {
      const runner = await injectedRunner!.register(
        app,
        await ctx.sessionCookie(),
        pool
      );
      ctx.runner = { id: runner.id };
      closeRunner = runner.close;
    }
  });

  afterAll(async () => {
    for (const lane of mcpLanes.values()) lane.close();
    mcpLanes.clear();
    const serverModule = await import("../../src/server.js");
    await Promise.allSettled(launches.values());
    restoreLaunchObserver?.();
    await closeRunner?.();
    await serverModule.closeApp();
    delete process.env.DISPATCH_AGENT_RUNTIME;
    delete process.env.DATABASE_URL;
    delete process.env.DISPATCH_PORT;
    delete process.env.DISPATCH_HOST;
    for (const k of Object.keys(extraEnv)) {
      delete process.env[k];
    }
    if (agentStateRoot) {
      delete process.env.DISPATCH_AGENT_STATE_ROOT;
      rmSync(agentStateRoot, { recursive: true, force: true });
    }
    await teardownTestDb();
  });

  return ctx;
}
