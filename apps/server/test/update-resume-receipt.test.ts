import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  readResumeReceipt,
  settleResumeReceiptEntry,
  writeResumeReceipt,
} from "../src/update-recovery/resume-receipt.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

it("keeps late-start intent durable, retiring only terminal claims of the same transaction", async () => {
  const root = await mkdtemp("/tmp/dispatch-late-resume-");
  roots.push(root);
  const file = join(root, "resume.json");
  const agents = [
    { id: "agt_first", updatedAt: "2026-01-01 00:00:00+00" },
    { id: "agt_second", updatedAt: "2026-01-02 00:00:00+00" },
  ];
  const receipt = {
    formatVersion: 1 as const,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents,
  };
  await writeResumeReceipt(file, receipt);
  for (let restart = 0; restart < 3; restart++) {
    expect(await readResumeReceipt(file)).toEqual({ status: "ok", receipt });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(receipt);
  }
  await settleResumeReceiptEntry(
    file,
    "6f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    agents[0]
  );
  await settleResumeReceiptEntry(file, receipt.transactionId, {
    ...agents[0],
    updatedAt: "changed",
  });
  expect(await readResumeReceipt(file)).toEqual({ status: "ok", receipt });
  await settleResumeReceiptEntry(file, receipt.transactionId, agents[0]);
  expect(await readResumeReceipt(file)).toEqual({
    status: "ok",
    receipt: { ...receipt, agents: [agents[1]] },
  });
  await settleResumeReceiptEntry(file, receipt.transactionId, agents[0]);
  await settleResumeReceiptEntry(file, receipt.transactionId, agents[1]);
  expect(await readResumeReceipt(file)).toEqual({ status: "none" });
});
