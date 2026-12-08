import "./setup-runner-identity.js";
import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { defaultRunnerPlacement } from "../src/runners/host.js";

function fixture() {
  let legacy = true,
    busy = false,
    failed = false;
  const row = {
    id: "agt_legacy",
    status: "running",
    cliSessionId: "saved-session",
    placement: defaultRunnerPlacement(),
  };
  const hold = {
    quiesce: vi.fn(async () => !busy),
    current: () => true,
    shutdown: vi.fn(async () => true),
    release: vi.fn(),
  };
  const restart = vi.fn(async () => {
    if (failed) throw new Error("resume failed");
    legacy = false;
    return { ...row };
  });
  const status = vi.fn(async (_id: string, state: string, message: string) => {
    row.status = state;
    expect(message).toContain("Start it to resume");
  });
  const manager = Object.assign(Object.create(AgentManager.prototype), {
    recyclingHosts: new Set(),
    lifecycleOperations: new Map(),
    stoppingOrArchiving: new Set(),
    getAgent: async () => ({ ...row }),
    runtime: {
      runnerTurn: async () => ({ open: busy }),
      runnerHosts: () => [{ agentId: row.id, legacyControllerMcp: legacy }],
      holdForRecycle: () => hold,
    },
    serializeLifecycle: async (_id: string, work: () => Promise<unknown>) =>
      work(),
    restartHostLocked: restart,
    setAgentStatus: status,
    logger: { error: vi.fn() },
  });
  return {
    migrate: () => manager.recycleLegacyMcpHost(row.id),
    hold,
    restart,
    status,
    busy: (value: boolean) => {
      busy = value;
    },
    fail: () => {
      failed = true;
    },
    local: () => {
      legacy = false;
    },
  };
}
it("recycles an idle legacy host once, requiring its saved session on resume", async () => {
  const f = fixture();
  await f.migrate();
  await f.migrate();
  expect(f.restart).toHaveBeenCalledTimes(1);
  expect(f.restart).toHaveBeenCalledWith(
    expect.objectContaining({ cliSessionId: "saved-session" }),
    expect.objectContaining({ requireResume: true })
  );
});
it("waits for a legacy turn boundary before shutdown", async () => {
  const f = fixture();
  f.busy(true);
  await f.migrate();
  expect(f.hold.shutdown).not.toHaveBeenCalled();
  f.busy(false);
  await f.migrate();
  expect(f.hold.shutdown).toHaveBeenCalledTimes(1);
});
it("does not recycle hosts already using local tools", async () => {
  const f = fixture();
  f.local();
  await f.migrate();
  expect(f.restart).not.toHaveBeenCalled();
});
it("reports a failed migration with a restart message", async () => {
  const f = fixture();
  f.fail();
  await f.migrate();
  expect(f.status).toHaveBeenCalledWith(
    "agt_legacy",
    "error",
    expect.stringContaining("Start it to resume")
  );
});
