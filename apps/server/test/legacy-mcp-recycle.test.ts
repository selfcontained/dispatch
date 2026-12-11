import "./setup-runner-identity.js";
import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { defaultRunnerPlacement } from "../src/runners/host.js";

function fixture() {
  let legacy = true,
    busy = false,
    failed = false,
    refusal: string | undefined;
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
    deferredLegacyMcp: new Set(),
    stoppingOrArchiving: new Set(),
    getAgent: async () => ({ ...row }),
    runtime: {
      runnerTurn: async () => ({ open: busy }),
      runnerHosts: () => [{ agentId: row.id, legacyControllerMcp: legacy }],
      holdForRecycle: (
        _runner: string,
        _host: unknown,
        _epoch: unknown,
        refused: (reason: string) => void
      ) => {
        if (refusal) {
          refused(refusal);
          return null;
        }
        return hold;
      },
    },
    restartHostLocked: restart,
    setAgentStatus: status,
    logger: { error: vi.fn() },
  });
  return {
    migrate: () => manager.recycleLegacyMcpHost(row.id),
    lifecycle: (work: () => Promise<void>) =>
      manager.serializeLifecycle(row.id, work),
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
    refuse: (reason?: string) => {
      refusal = reason;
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

it("retries an idle legacy migration when a concurrent lifecycle operation drains", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const changing = f.lifecycle(() => gate);
  await f.migrate();
  expect(f.restart).not.toHaveBeenCalled();
  release();
  await changing;
  await vi.waitFor(() => expect(f.restart).toHaveBeenCalledTimes(1));
  expect(f.status).not.toHaveBeenCalled();
});

it.each([
  "delivery_in_progress",
  "interrupt_in_progress",
  "runner_update_hold",
  "host_already_held",
])("defers %s without declaring the saved session lost", async (reason) => {
  const f = fixture();
  f.refuse(reason);
  await f.migrate();
  expect(f.status).not.toHaveBeenCalled();
  expect(f.restart).not.toHaveBeenCalled();
  f.refuse();
  await f.migrate();
  expect(f.restart).toHaveBeenCalledTimes(1);
});
