import { runnerSessionReferences } from "../../src/runners/session-references.js";
import { testRunnerListener } from "../helpers/runner-host-public.js";
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRunnerDirectory } from "@dispatch/runner-host";
import {
  hostPrivateState,
  hostEnginePorts,
} from "../helpers/runner-host-ports.js";
import { createAcpRuntime } from "../../src/agents/acp/runtime.js";
import { runnerDirectory } from "../helpers/runner-host-public.js";
import { managerFixture } from "../helpers/agent-manager.js";
import { setupTestDb, runTestMigrations, teardownTestDb } from "./setup.js";
let administration: NonNullable<
  ReturnType<typeof createRunnerDirectory>["management"]
>["management"];
const roots: string[] = [];
afterEach(async () => {
  await administration?.close();
  administration = undefined;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await teardownTestDb();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
it.each([false, true])(
  "retains unreachable runner evidence without blocking other cleanup (interrupted preparation=%s)",
  async (interrupted) => {
    const pool = await setupTestDb();
    await runTestMigrations();
    const root = await mkdtemp("/tmp/dispatch-delivery-retire-");
    roots.push(root);
    vi.stubEnv("DISPATCH_RUNNER_HOST", "127.0.0.1");
    vi.stubEnv("DISPATCH_RUNNER_PORT", "0");
    administration = createRunnerDirectory({
      privateState: hostPrivateState,
      engines: hostEnginePorts,
      management: {
        enrollment: {
          pool,
          sessionReferences: runnerSessionReferences(pool),
          authorityKeyDirectory: path.join(root, "keys"),
          listenerFactory: testRunnerListener,
        },
        directory: {},
      },
    }).management!.management!;
    const registry = administration;
    const peer = await registry.createRegistration(
      "Retirement peer",
      "127.0.0.1"
    );
    const preparation = {
      source: { repository: { url: "https://example.invalid/repo" } },
      ...(interrupted && { pending: true }),
    };
    await pool.query(
      `INSERT INTO agents(id,name,status,cwd,runner_id,deleted_at,runner_cleanup_pending,runner_preparation)
    VALUES('agt_retire','Retire',$2,'/runner/checkout',$1,CASE WHEN $3 THEN NOW() ELSE NULL END,$3,$4)`,
      [peer.id, interrupted ? "stopped" : "running", interrupted, preparation]
    );
    await pool.query(
      "INSERT INTO pending_agent_stops(agent_id,runner_id,force) VALUES('agt_retire',$1,false)",
      [peer.id]
    );
    const evidence = async () => ({
      agent: (
        await pool.query(
          "SELECT status,deleted_at,runner_cleanup_pending,runner_preparation FROM agents WHERE id='agt_retire'"
        )
      ).rows,
      stops: (
        await pool.query(
          "SELECT agent_id,runner_id,force FROM pending_agent_stops"
        )
      ).rows,
    });
    const before = await evidence();
    const delivery = path.join(root, "agt_retire");
    const seed = async () => {
      await mkdir(delivery, { recursive: true });
      await writeFile(path.join(delivery, "launch.json"), "{}");
    };
    await seed();
    const runtime = createAcpRuntime({
      config: { agentStateRoot: root, agentRuntime: "acp" },
      logger,
      runners: runnerDirectory({}),
    } as never);
    const managementList = vi.fn(async (includeCleared: boolean) =>
      (await registry.list(includeCleared)).map((row) => ({
        id: row.id,
        status: row.status === "revoked" ? "revoked" : "offline",
      }))
    );
    const call = vi.fn();
    const manager = managerFixture({
      pool,
      logger,
      runtime,
      retiredDeliverySessions: new Set(),
      retryStopsOnReconnect() {},
      reconciler: {
        reconcileAgentStatuses: async () => [],
        cleanupOrphanedHosts: async () => {},
      },
      directory: {
        managementList,
        bind() {
          return this;
        },
        readyRunnerIds: async () => [],
        for: () => ({ connection: { state: "unavailable" }, call }),
      },
    });
    const reconcile = async () => {
      await manager.reconcileAgentStatuses();
      await vi.waitFor(() => expect(manager.runnerCleanupRunning).toBe(false));
    };
    await reconcile();
    await expect(access(delivery)).resolves.toBeUndefined(); // Offline is not revocation.
    await registry.revoke(peer.id);
    await reconcile();
    await expect(access(delivery)).resolves.toBeUndefined();
    expect(manager.retiredDeliverySessions.has("agt_retire")).toBe(false);
    expect(await evidence()).toEqual(before);
    expect(call).not.toHaveBeenCalled(); // No remote stop/release/retire is claimed.
    expect(await registry.clearRevoked([peer.id])).toBe(1);
    expect(await registry.list(false)).toEqual([]);
    // A controller restart must still find previously cleared revoked registrations.
    manager.retiredDeliverySessions.clear();
    await seed();
    await reconcile();
    await expect(access(delivery)).resolves.toBeUndefined();
    expect(manager.retiredDeliverySessions.has("agt_retire")).toBe(false);
    expect(managementList).toHaveBeenCalledWith(true);
    expect(await evidence()).toEqual(before);
    expect(call).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  }
);
