import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as recoveryFiles from "../src/update-recovery/files.js";
import { createUpdateResumeRecovery } from "../src/update-recovery/resume-runtime.js";
import {
  readResumeReceipt,
  writeResumeReceipt,
} from "../src/update-recovery/resume-receipt.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

it("preserves unattempted intent across an EMFILE settlement read and controller restart", async () => {
  const f = await fixture();
  f.ready(true);
  const original = recoveryFiles.readPrivate;
  let exhaustDescriptors = false;
  const read = vi
    .spyOn(recoveryFiles, "readPrivate")
    .mockImplementation(async (file, options) => {
      if (file === f.file && exhaustDescriptors) {
        exhaustDescriptors = false;
        throw Object.assign(new Error("descriptor exhaustion"), {
          code: "EMFILE",
        });
      }
      return original(file, options);
    });
  const resume = f.resume.getMockImplementation()!;
  f.resume.mockImplementationOnce(async (entry) => {
    await resume(entry);
    exhaustDescriptors = true;
  });
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  await recovery.start();
  recovery.close();
  read.mockRestore();
  expect(f.started).toEqual(["agt_first"]);
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.agents },
  });
  const restarted = createUpdateResumeRecovery(f.deps);
  await restarted.load();
  await restarted.start();
  restarted.close();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
});

async function fixture() {
  const root = await mkdtemp("/tmp/dispatch-update-resume-");
  roots.push(root);
  const file = join(root, "resume.json");
  const agents = ["agt_first", "agt_second", "agt_third"].map((id) => ({
    id,
    updatedAt: "2026-01-01 00:00:00+00",
  }));
  await writeResumeReceipt(file, {
    formatVersion: 1,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents,
  });
  const rows = new Map(
    agents.map((entry) => [
      entry.id,
      { status: "running", stamp: entry.updatedAt },
    ])
  );
  let ready = false;
  const started: string[] = [];
  const hold = vi.fn();
  const resume = vi.fn(async (entry: (typeof agents)[number]) => {
    const row = rows.get(entry.id)!;
    if (row.status !== "running" || row.stamp !== entry.updatedAt) return;
    row.status = "creating";
    row.stamp = "new claim";
    started.push(entry.id);
  });
  const deps = {
    file,
    localReady: () => ready,
    hold,
    resume,
    log: { warn: vi.fn(), error: vi.fn() },
  };
  return {
    file,
    agents,
    rows,
    started,
    hold,
    resume,
    deps,
    ready(value: boolean) {
      ready = value;
    },
  };
}

it("keeps intent through repeated offline starts and waits for both Local and HTTP readiness", async () => {
  const f = await fixture();
  for (let restart = 0; restart < 2; restart++) {
    const recovery = createUpdateResumeRecovery(f.deps);
    await recovery.load();
    await recovery.ready();
    await recovery.start();
    expect(f.started).toEqual([]);
    expect(await readResumeReceipt(f.file)).toMatchObject({
      status: "ok",
      receipt: { agents: f.agents },
    });
    recovery.close();
  }
  f.ready(true);
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  await recovery.ready();
  expect(f.started).toEqual([]);
  await Promise.all([recovery.start(), recovery.ready(), recovery.ready()]);
  await recovery.ready();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
  expect(f.hold).toHaveBeenLastCalledWith([]);
  recovery.close();
});

it("lets a user stop or new work supersede the saved row claim", async () => {
  const f = await fixture();
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  await recovery.start();
  f.rows.get("agt_first")!.status = "stopped";
  f.rows.get("agt_second")!.stamp = "user started new work";
  f.ready(true);
  await recovery.ready();
  expect(f.started).toEqual(["agt_third"]);
  expect(recovery.pending()).toBe(false);
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
  recovery.close();
});

it("preserves unattempted entries on a failure and does not repeat a DB-claimed start after restart", async () => {
  const f = await fixture();
  f.ready(true);
  const recovery = createUpdateResumeRecovery(f.deps);
  const resume = f.resume.getMockImplementation()!;
  f.resume.mockImplementationOnce(async (entry) => {
    await resume(entry);
    throw new Error("crash before file fsync");
  });
  await recovery.load();
  await recovery.start();
  recovery.close();
  expect(f.started).toEqual(["agt_first"]);
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.agents },
  });
  const restarted = createUpdateResumeRecovery(f.deps);
  await restarted.load();
  await restarted.start();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  expect(await readResumeReceipt(f.file)).toEqual({ status: "none" });
  restarted.close();
});

it("retains the rest when Local goes down during the first resume, then completes on its next ready event", async () => {
  const f = await fixture();
  f.ready(true);
  const resume = f.resume.getMockImplementation()!;
  f.resume.mockImplementationOnce(async (entry) => {
    await resume(entry);
    f.ready(false);
  });
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  await recovery.start();
  expect(f.started).toEqual(["agt_first"]);
  expect(await readResumeReceipt(f.file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.agents.slice(1) },
  });
  f.ready(true);
  await recovery.ready();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  recovery.close();
});

it("does not expire an unchanged update claim because Local took more than a day to recover", async () => {
  const f = await fixture();
  const saved = await readResumeReceipt(f.file);
  if (saved.status !== "ok") throw new Error("missing fixture receipt");
  await writeResumeReceipt(f.file, {
    ...saved.receipt,
    createdAt: new Date(Date.now() - 7 * 86400_000).toISOString(),
  });
  const recovery = createUpdateResumeRecovery(f.deps);
  await recovery.load();
  await recovery.start();
  expect(recovery.pending()).toBe(true);
  expect(await readResumeReceipt(f.file, { maxAgeMs: Infinity })).toMatchObject(
    { status: "ok" }
  );
  f.ready(true);
  await recovery.ready();
  expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  recovery.close();
});

it("keeps a transient failure durable and never lets the retry timer start agents while Local is down", async () => {
  const f = await fixture();
  vi.useFakeTimers();
  f.ready(true);
  f.resume.mockRejectedValueOnce(new Error("DB unavailable"));
  const recovery = createUpdateResumeRecovery(f.deps);
  try {
    await recovery.load();
    await recovery.start();
    expect(f.started).toEqual([]);
    f.ready(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.started).toEqual([]);
    expect(await readResumeReceipt(f.file)).toMatchObject({
      status: "ok",
      receipt: { agents: f.agents },
    });
    f.ready(true);
    await recovery.ready();
    expect(f.started).toEqual(f.agents.map((entry) => entry.id));
  } finally {
    recovery.close();
  }
});
