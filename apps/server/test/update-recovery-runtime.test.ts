import "./setup-runner-identity.js";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createUpdateRecoveryRuntime } from "../src/server/update-recovery-runtime.js";
import {
  takeResumeReceipt,
  readResumeReceipt,
  writeResumeReceipt,
} from "../src/update-recovery/resume-receipt.js";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
it("retains successfully stopped host intent when another host refuses to quiesce", async () => {
  const root = await mkdtemp("/tmp/dispatch-partial-fence-");
  roots.push(root);
  vi.stubEnv("DISPATCH_STATE_DIR", root);
  const agents = [{ id: "agt_stopped", updatedAt: "2026-01-01 00:00:00+00" }];
  const manager = {
    listAgents: vi.fn(async () => []),
    recoveryHostActivity: vi.fn(async () => ({ busy: [], unattached: [] })),
    stopIdleHostsForRecovery: vi.fn(async () => ({
      stopped: ["agt_stopped"],
      remaining: ["agt_remaining"],
    })),
    updateResumeSnapshot: vi.fn(async () => agents),
  };
  const runtime = createUpdateRecoveryRuntime({
    pool: { query: vi.fn(async () => ({ rows: [{ count: 0 }] })) } as never,
    agentManager: manager as never,
    streamService: { inFlightDeliveryCount: 0 },
    releaseRuntime: { hasActiveCreateJob: () => false },
    config: { port: 12345, filesRoot: root, agentStateRoot: root },
    serverDir: root,
    version: "1.0.1",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    stopWriters: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  });
  const transactionId = "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11";
  const result = await runtime.maintenance.fence({ transactionId });
  expect(result).toMatchObject({
    ok: false,
    code: "HOSTS_NOT_QUIESCED",
    reasons: [{ kind: "host-still-running", agentId: "agt_remaining" }],
  });
  expect(
    await takeResumeReceipt(
      path.join(root, "update-recovery/resume-hosts.json")
    )
  ).toMatchObject({ status: "ok", receipt: { transactionId, agents } });
});

it("preserves earlier stopped agents when probation retries after a process restart", async () => {
  const root = await mkdtemp("/tmp/dispatch-retry-receipt-");
  roots.push(root);
  const file = path.join(root, "resume.json");
  const receipt = {
    formatVersion: 1 as const,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents: [{ id: "agt_first", updatedAt: "2026-01-01 00:00:00+00" }],
  };
  await writeResumeReceipt(file, receipt);
  await writeResumeReceipt(
    file,
    {
      ...receipt,
      agents: [{ id: "agt_second", updatedAt: "2026-01-02 00:00:00+00" }],
    },
    true
  );
  expect(await takeResumeReceipt(file)).toMatchObject({
    status: "ok",
    receipt: {
      agents: [
        ...receipt.agents,
        { id: "agt_second", updatedAt: "2026-01-02 00:00:00+00" },
      ],
    },
  });
});

it("registers the durable receipt before restoration and resumes after late Local readiness and HTTP startup", async () => {
  const root = await mkdtemp("/tmp/dispatch-runtime-late-local-");
  roots.push(root);
  vi.stubEnv("DISPATCH_STATE_DIR", root);
  const file = path.join(root, "update-recovery/resume-hosts.json");
  const agents = [{ id: "agt_waiting", updatedAt: "2026-01-01 00:00:00+00" }];
  await writeResumeReceipt(file, {
    formatVersion: 1,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents,
  });
  const order: string[] = [];
  let ready = false;
  let releaseResume!: () => void;
  const resumeGate = new Promise<void>((resolve) => {
    releaseResume = resolve;
  });
  let notifyResume!: () => void;
  const resumeStarted = new Promise<void>((resolve) => {
    notifyResume = resolve;
  });
  const manager = {
    setUpdateRecoveryClaims: vi.fn((entries) => {
      if (entries.length) order.push("hold");
    }),
    restoreRunningAgents: vi.fn(async () => {
      order.push("restore");
      return { resumes: [] };
    }),
    resumeAgentsAfterUpdate: vi.fn(async () => {
      notifyResume();
      await resumeGate;
      return ["agt_waiting"];
    }),
  };
  const runtime = createUpdateRecoveryRuntime({
    pool: {} as never,
    agentManager: manager as never,
    streamService: { inFlightDeliveryCount: 0 },
    releaseRuntime: { hasActiveCreateJob: () => false },
    config: { port: 12345, filesRoot: root, agentStateRoot: root },
    serverDir: root,
    version: "2.0.0",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    stopWriters: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    localRunnerReady: () => ready,
  });
  try {
    await runtime.restoreAgents();
    expect(order).toEqual(["hold", "restore"]);
    ready = true;
    await runtime.runnerReady();
    expect(manager.resumeAgentsAfterUpdate).not.toHaveBeenCalled();
    ready = false;
    await runtime.resumePending();
    expect(manager.resumeAgentsAfterUpdate).not.toHaveBeenCalled();
    expect(await readResumeReceipt(file)).toMatchObject({
      status: "ok",
      receipt: { agents },
    });
    ready = true;
    const firstReady = runtime.runnerReady();
    const repeatedReady = runtime.runnerReady();
    expect(repeatedReady).toBe(firstReady);
    await resumeStarted;
    expect(await readResumeReceipt(file)).toMatchObject({ status: "ok" });
    releaseResume();
    await Promise.all([firstReady, repeatedReady]);
    expect(await readResumeReceipt(file)).toEqual({ status: "none" });
    expect(manager.resumeAgentsAfterUpdate).toHaveBeenCalledExactlyOnceWith(
      agents,
      "running"
    );
    expect(manager.setUpdateRecoveryClaims).toHaveBeenLastCalledWith([]);
  } finally {
    releaseResume();
    runtime.close();
  }
});

it("wires non-consuming restore before listen and conditional resumes only after readiness", async () => {
  const root = await mkdtemp("/tmp/dispatch-ready-resume-");
  roots.push(root);
  vi.stubEnv("DISPATCH_STATE_DIR", root);
  const file = path.join(root, "update-recovery/resume-hosts.json");
  const agents = [
    { id: "agt_late", updatedAt: "2026-01-01 00:00:00.123456+00" },
  ];
  await writeResumeReceipt(file, {
    formatVersion: 1,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents,
  });
  const events: string[] = [];
  const manager = {
    setUpdateRecoveryClaims: vi.fn(async () => {
      events.push("hold");
    }),
    restoreRunningAgents: vi.fn(async () => {
      events.push("restore");
      return { resumes: [] };
    }),
    resumeAgentsAfterUpdate: vi.fn(async () => {
      events.push("resume");
      return ["agt_late"];
    }),
  };
  const deps = {
    pool: {} as never,
    agentManager: manager as never,
    streamService: { inFlightDeliveryCount: 0 },
    releaseRuntime: { hasActiveCreateJob: () => false },
    config: { port: 12345, filesRoot: root, agentStateRoot: root },
    serverDir: root,
    version: "2.0.0",
    localRunnerReady: () => true,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    stopWriters: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
  const first = createUpdateRecoveryRuntime(deps);
  await first.restoreAgents();
  expect(events).toEqual(["hold", "restore"]);
  first.close(); // Listen failed; no resume or receipt retirement.
  const later = createUpdateRecoveryRuntime(deps);
  await later.restoreAgents();
  expect(events).toEqual(["hold", "restore", "hold", "restore"]);
  await later.resumePending();
  later.close();
  expect(manager.resumeAgentsAfterUpdate).toHaveBeenCalledExactlyOnceWith(
    agents,
    "running"
  );
  expect(await takeResumeReceipt(file)).toEqual({ status: "none" });
});
