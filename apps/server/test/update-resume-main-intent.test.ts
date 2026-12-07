import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as files from "../src/update-recovery/files.js";
import { createUpdateResumeRecovery } from "../src/update-recovery/resume-runtime.js";
import {
  readResumeReceipt,
  writeResumeReceipt,
} from "../src/update-recovery/resume-receipt.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
async function fixture() {
  const root = await mkdtemp("/tmp/dispatch-late-resume-");
  roots.push(root);
  const file = path.join(root, "resume.json");
  const agents = ["agt_first", "agt_second", "agt_third", "agt_fourth"].map(
    (id) => ({ id, updatedAt: "2026-01-01 00:00:00.123456+00" })
  );
  const rows = new Map(
    agents.map((entry) => [
      entry.id,
      { status: "running", stamp: entry.updatedAt },
    ])
  );
  rows.set("agt_user_stopped_before_update", {
    status: "stopped",
    stamp: agents[0].updatedAt,
  });
  const started: string[] = [];
  const resume = vi.fn(async (entry: (typeof agents)[number]) => {
    const row = rows.get(entry.id);
    if (!row || row.status !== "running" || row.stamp !== entry.updatedAt)
      return;
    row.status = "creating";
    row.stamp = "claimed start";
    started.push(entry.id);
  });
  const hold = vi.fn(async (_entries: typeof agents) => {});
  const deps = {
    file,
    localReady: () => true,
    hold,
    resume,
    log: { warn: vi.fn(), error: vi.fn() },
  };
  const receipt = {
    formatVersion: 1 as const,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents,
  };
  await writeResumeReceipt(file, receipt);
  return { file, agents, rows, started, deps, receipt };
}

it.each([
  "automatic restart",
  "Start Server",
  "Retry",
  "app relaunch",
  "reboot",
])(
  "retains all four claims through a failed listen, then resumes once on %s",
  async () => {
    const f = await fixture();
    const failed = createUpdateResumeRecovery(f.deps);
    await failed.load();
    failed.close(); // HTTP never listened: no resume and no receipt consumption.
    expect(f.started).toEqual([]);
    expect(await readResumeReceipt(f.file)).toMatchObject({
      status: "ok",
      receipt: { agents: f.agents },
    });
    const later = createUpdateResumeRecovery(f.deps);
    await later.load();
    await Promise.all([later.start(), later.start()]);
    await later.start();
    later.close();
    expect(f.started).toEqual(f.agents.map((entry) => entry.id));
    expect(f.rows.get("agt_user_stopped_before_update")?.status).toBe(
      "stopped"
    );
    expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
    expect(f.deps.hold).toHaveBeenLastCalledWith([]);
  }
);

it("user stop and microsecond-new work supersede the original claims", async () => {
  const f = await fixture();
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  f.rows.get("agt_first")!.status = "stopped";
  f.rows.get("agt_second")!.stamp = "2026-01-01 00:00:00.123457+00";
  expect(Date.parse(f.agents[1].updatedAt)).toBe(
    Date.parse(f.rows.get("agt_second")!.stamp)
  );
  await recovery.start();
  recovery.close();
  expect(f.started).toEqual(["agt_third", "agt_fourth"]);
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
});

it.each([-7, 7])(
  "does not use elapsed days (%s) as eligibility for an unchanged claim",
  async (days) => {
    const f = await fixture();
    await writeResumeReceipt(f.file, {
      ...f.receipt,
      createdAt: new Date(Date.now() + days * 86400_000).toISOString(),
    });
    const recovery = createUpdateResumeRecovery(f.deps);
    await recovery.load();
    await recovery.start();
    recovery.close();
    expect(f.started).toHaveLength(4);
  }
);

it("retains unattempted intent across a crash after DB claim and before receipt settlement", async () => {
  const f = await fixture();
  const resume = f.deps.resume.getMockImplementation()!;
  f.deps.resume.mockImplementationOnce(async (entry) => {
    await resume(entry);
    throw new Error("crash after claimed start");
  });
  const first = createUpdateResumeRecovery(f.deps);
  await first.load();
  await first.start();
  first.close();
  expect(f.started).toEqual(["agt_first"]);
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.agents },
  });
  const second = createUpdateResumeRecovery(f.deps);
  await second.load();
  await second.start();
  second.close();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
});

it("preserves the receipt name and pending agents on operational read errors", async () => {
  const f = await fixture();
  const spy = vi
    .spyOn(files, "readPrivate")
    .mockRejectedValueOnce(
      Object.assign(new Error("descriptor exhaustion"), { code: "EMFILE" })
    );
  const recovery = createUpdateResumeRecovery(f.deps);
  await expect(recovery.load()).rejects.toThrow("descriptor exhaustion");
  recovery.close();
  spy.mockRestore();
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: f.receipt,
  });
  expect(f.started).toEqual([]);
});

it("retires only the settled agent and keeps remaining claims through shutdown", async () => {
  const f = await fixture();
  const recovery = createUpdateResumeRecovery(f.deps);
  const resume = f.deps.resume.getMockImplementation()!;
  f.deps.resume.mockImplementationOnce(async (entry) => {
    await resume(entry);
    recovery.close();
  });
  await recovery.load();
  await recovery.start();
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.agents.slice(1) },
  });
  const second = createUpdateResumeRecovery(f.deps);
  await second.load();
  await second.start();
  second.close();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
});

it("retains the claimed entry on settlement I/O failure without duplicating its start", async () => {
  const f = await fixture();
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  const spy = vi
    .spyOn(files, "readPrivate")
    .mockRejectedValueOnce(
      Object.assign(new Error("temporary I/O failure"), { code: "EIO" })
    );
  await recovery.start();
  recovery.close();
  spy.mockRestore();
  expect(f.started).toEqual(["agt_first"]);
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.agents },
  });
  const later = createUpdateResumeRecovery(f.deps);
  await later.load();
  await later.start();
  later.close();
  expect(f.started).toEqual(f.agents.map((a) => a.id));
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
});
