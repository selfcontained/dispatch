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
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  createInjectedRunner,
  type EnrolledRunnerOptions,
} from "./inject-runner.js";
import { launchBlockId } from "../../src/chat/service.js";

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
}

// The MCP SDK's StreamableHTTP transport schedules a 500ms drain timer
// that calls socket.destroySoon() — which Fastify inject() sockets don't
// implement. Swallow only that specific teardown error.
const uncaughtExceptionFilter = (err: Error): void => {
  if (
    err instanceof TypeError &&
    err.message.includes("destroySoon is not a function")
  ) {
    return;
  }
  throw err;
};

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
  let closeRunner: (() => Promise<void>) | undefined;
  // Each file's agents get their own state root, so its local runner child
  // (which prepares local launches, as in the app) holds a lock nobody else
  // takes; set before the server module reads its config.
  let agentStateRoot: string | undefined;
  let runnerConfigurationRoot: string | undefined;

  const ctx = {} as InjectAppContext;
  /** Wait until the asynchronous launch leaves its creation phase. */
  ctx.awaitLaunched = async (agentId: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const res = await ctx.pool.query<{ status: string; done: boolean }>(
        `SELECT a.status,
                EXISTS (
                  SELECT 1 FROM blocks b
                   WHERE b.id = $2
                     AND b.kind = 'launch'
                     AND (b.state->'startup'->>'readyAt' IS NOT NULL
                       OR b.state->'startup'->>'failed' IS NOT NULL)
                ) AS done
           FROM agents a WHERE a.id = $1`,
        [agentId, launchBlockId(agentId)]
      );
      const row = res.rows[0];
      if (!row || row.status === "error" || row.status === "stopped") return;
      if (row.status === "running" && row.done) return;
      if (Date.now() > deadline) {
        throw new Error(`Agent ${agentId} still creating after 10s`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  beforeAll(async () => {
    process.prependListener("uncaughtException", uncaughtExceptionFilter);

    const pool = await setupTestDb();
    await runTestMigrations();

    process.env.DATABASE_URL = getTestDatabaseUrl();
    process.env.DISPATCH_AGENT_RUNTIME = "inert";
    process.env.DISPATCH_PORT = "0";
    process.env.DISPATCH_HOST = "127.0.0.1";
    for (const [k, v] of Object.entries(extraEnv)) {
      process.env[k] = v;
    }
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
    const createLifecycle = composition.createRunnerLifecycle;
    let lifecycle: ReturnType<typeof createLifecycle> | undefined;
    const observer = vi
      .spyOn(composition, "createRunnerLifecycle")
      .mockImplementation((options) => {
        lifecycle = createLifecycle(options);
        return lifecycle;
      });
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
        { wait: true, signal: AbortSignal.timeout(10_000) }
      );
    };
    runnerConfigurationRoot = mkdtempSync("/tmp/app-inject-runner-");
    const runnerConfiguration = path.join(
      runnerConfigurationRoot,
      "fixture.json"
    );
    const { embeddedBuild } =
      await import("../../src/agents/build-identity.js");
    writeFileSync(
      runnerConfiguration,
      JSON.stringify({ env: {}, build: embeddedBuild }),
      { mode: 0o600 }
    );
    const app = await serverModule.initializeApp({
      runMigrations: false,
      reconcileState: false,
      superviseRunners: {
        command: [
          process.versions.bun ? process.execPath : "bun",
          fileURLToPath(
            new URL("../fixtures/public-runner-entry.ts", import.meta.url)
          ),
          runnerConfiguration,
          "local-runner",
        ],
      },
    });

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
    const serverModule = await import("../../src/server.js");
    await closeRunner?.();
    await serverModule.closeApp();
    if (runnerConfigurationRoot)
      rmSync(runnerConfigurationRoot, { recursive: true, force: true });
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
    await new Promise((resolve) => setTimeout(resolve, 600));
    process.off("uncaughtException", uncaughtExceptionFilter);
  });

  return ctx;
}
