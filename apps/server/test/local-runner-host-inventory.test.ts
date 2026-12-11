import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunnerLifecycle } from "../src/runners/host.js";
import { createUpdateRecoveryRuntime } from "../src/server/update-recovery-runtime.js";
import { loadRunnerDirectory } from "./helpers/runner-host-public.js";
import { SEEDED_RUNNER_IDENTITIES } from "./setup-runner-identity.js";
let stateRoot: string;
let cwd: string;
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
beforeEach(() => {
  stateRoot = mkdtempSync("/tmp/dispatch-inventory-");
  cwd = stateRoot;
});
afterEach(async () => {
  const original = SEEDED_RUNNER_IDENTITIES;
  await loadRunnerDirectory({
    query: async () => ({
      rows: original.runners.map((row) => ({
        id: row.id,
        name: row.name,
        built_in: row.builtIn,
        revoked_at: row.revoked ? new Date() : null,
        default_runner_id: original.defaultRunnerId,
      })),
    }),
  } as never);
  rmSync(stateRoot, { recursive: true, force: true });
});
async function removeRunnerRegistrations() {
  await loadRunnerDirectory({ query: async () => ({ rows: [] }) } as never);
}
describe("writer inventory policy", () => {
  it("blocks recovery for residual host ownership without a runner row, preserving the writer", async () => {
    const agentId = "agt_orphan_writer";
    mkdirSync(path.join(stateRoot, agentId));
    writeFileSync(path.join(stateRoot, agentId, "ownership"), "fixture");
    await removeRunnerRegistrations();
    const log = { info: vi.fn(), warn: vi.fn() };
    const lifecycle = createRunnerLifecycle({
      pool: {} as never,
      stateRoot,
      filesRoot: cwd,
      build: { version: "1.0.0", revision: null },
      log,
      databaseReady: async () => {},
    });
    lifecycle.start({ frozen: false, onReady() {} });
    expect(lifecycle.connection()).toBeUndefined();
    expect(await lifecycle.writers.activity()).toBe("unavailable");
    await expect(lifecycle.writers.freeze()).rejects.toThrow(agentId);
    await expect(lifecycle.writers.frozenSessions()).rejects.toThrow(agentId);
    expect(log.warn).toHaveBeenCalledWith(
      {
        err: expect.objectContaining({
          message: expect.stringContaining(agentId),
        }),
      },
      "Cannot establish runner writer inventory"
    );
    const stopWriters = vi.fn();
    const recovery = createUpdateRecoveryRuntime({
      pool: { query: async () => ({ rows: [{ count: 0 }] }) } as never,
      agentManager: {
        listAgents: async () => [],
        recoveryHostActivity: async () => ({ busy: [], unattached: [] }),
      } as never,
      streamService: { inFlightDeliveryCount: 0 },
      releaseRuntime: { hasActiveCreateJob: () => false },
      config: { port: 12345, filesRoot: cwd, agentStateRoot: stateRoot },
      serverDir: cwd,
      version: "1.0.0",
      log: logger,
      stopWriters,
      shutdown: async () => {},
      runnerWriters: () => lifecycle.writers,
      env: {
        DISPATCH_RECOVERY_PROBATION_FILE: path.join(cwd, "probation.json"),
      },
    });
    expect(
      await recovery.maintenance.fence({
        transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
      })
    ).toMatchObject({
      ok: false,
      status: 409,
      code: "BUSY",
      reasons: [{ kind: "local-runner", detail: "unavailable" }],
    });
    expect(stopWriters).not.toHaveBeenCalled();
  });

  it("permits empty ownership inventory without a built-in registration", async () => {
    await removeRunnerRegistrations();
    const lifecycle = createRunnerLifecycle({
      pool: {} as never,
      stateRoot,
      filesRoot: cwd,
      build: { version: "fixture", revision: null },
      log: { info() {}, warn() {} },
      databaseReady: async () => {},
    });
    expect(await lifecycle.writers.activity()).toBe("idle");
    await expect(lifecycle.writers.freeze()).resolves.toBeUndefined();
    expect(await lifecycle.writers.frozenSessions()).toBe(0);
    // Empty writer inventory is not proof that the required Local runner works.
    await expect(lifecycle.writers.frozenProof()).rejects.toThrow(
      "not running"
    );
  });
});
