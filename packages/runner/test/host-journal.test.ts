import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Journal } from "../src/host/main.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const agentId = "agt_journal";
const event = {
  type: "exit" as const,
  agentId,
  code: 0,
  signal: null,
  stderrTail: "",
  expected: true,
};
const row = (seq: number) => ({
  v: 1,
  seq,
  at: "2026-12-06T17:38:00Z",
  journalId: "original",
  event,
});
function fixture(entries: unknown[]) {
  const root = mkdtempSync("/tmp/runner-journal-");
  roots.push(root);
  const file = join(root, "journal.jsonl"),
    idFile = join(root, "journal.id");
  const original =
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(file, original, { mode: 0o600 });
  writeFileSync(idFile, "stale-sidecar\n");
  const launchFile = join(root, "launch.json");
  writeFileSync(
    launchFile,
    JSON.stringify({ resumeSessionId: "stored-engine-session" })
  );
  return { root, file, idFile, original, launchFile };
}

it("adopts a valid v2 journal and rebuilds its sidecar without rotating or replaying the cursor", () => {
  const f = fixture([row(1), row(2)]);
  const journal = new Journal(f.file, f.idFile, agentId);
  expect(journal.id).toBe("original");
  expect(journal.lastSeq).toBe(2);
  expect(journal.after(1)).toEqual([row(2)]);
  expect(journal.retiredFile).toBeUndefined();
  expect(readFileSync(f.idFile, "utf8")).toBe("original\n");
  expect(journal.append(event).seq).toBe(3);
});

it.each([
  ["pure v1", [{ seq: 1, at: row(1).at, journalId: "original", event }]],
  [
    "v2 prefix plus rollback exit after restored cursor",
    [row(1), { seq: 2, at: row(2).at, journalId: "original", event }],
  ],
  [
    "invalid later event",
    [row(1), { ...row(2), event: { type: "config", agentId, options: [] } }],
  ],
  ["sequence gap", [row(1), row(3)]],
  [
    "foreign agent",
    [row(1), { ...row(2), event: { ...event, agentId: "other" } }],
  ],
  ["changed journal identity", [row(1), { ...row(2), journalId: "other" }]],
])(
  "archives %s as a whole, preserving the engine session and starting a fresh contiguous history",
  (_name, entries) => {
    const f = fixture(entries as unknown[]);
    const journal = new Journal(f.file, f.idFile, agentId);
    expect(journal.id).not.toBe("original");
    expect(journal.id).not.toBe("stale-sidecar");
    expect(journal.lastSeq).toBe(0);
    expect(journal.after(1)).toEqual([]);
    expect(readFileSync(journal.retiredFile!, "utf8")).toBe(f.original);
    expect(
      readdirSync(f.root).filter((name) => name.includes(".retired-"))
    ).toHaveLength(1);
    expect(JSON.parse(readFileSync(f.launchFile, "utf8")).resumeSessionId).toBe(
      "stored-engine-session"
    );
    const fresh = journal.append(event);
    expect(fresh.seq).toBe(1);
    expect(fresh.journalId).toBe(journal.id);
    const restart = new Journal(f.file, f.idFile, agentId);
    expect(restart.id).toBe(journal.id);
    expect(restart.after(0)).toEqual([fresh]);
  }
);

it("archives a truncated suffix instead of silently skipping it", () => {
  const f = fixture([row(1)]);
  const original = f.original + '{"seq":2';
  writeFileSync(f.file, original);
  const journal = new Journal(f.file, f.idFile, agentId);
  expect(journal.lastSeq).toBe(0);
  expect(readFileSync(journal.retiredFile!, "utf8")).toBe(original);
});

it.each([false, true])(
  "preserves an adopted ID-less journal through append and restart (sidecar lost=%s)",
  (loseSidecar) => {
    const { journalId: _id, ...original } = row(1);
    const f = fixture([original]);
    const journal = new Journal(f.file, f.idFile, agentId);
    expect(journal.id).toMatch(/^legacy-/);
    const appended = journal.append(event);
    if (loseSidecar) rmSync(f.idFile);
    const restarted = new Journal(f.file, f.idFile, agentId);
    expect(restarted.retiredFile).toBeUndefined();
    expect(restarted.id).toBe(journal.id);
    expect(restarted.lastSeq).toBe(2);
    expect(restarted.after(1)).toEqual([appended]);
    expect(restarted.append(event).seq).toBe(3);
    expect(new Journal(f.file, f.idFile, agentId).id).toBe(journal.id);
    expect(readFileSync(f.file, "utf8").split("\n")[0]).toBe(
      JSON.stringify(original)
    );
  }
);

it("still retires a foreign explicit identity after an ID-less prefix", () => {
  const { journalId: _id, ...original } = row(1);
  const f = fixture([original, { ...row(2), journalId: "foreign" }]);
  const journal = new Journal(f.file, f.idFile, agentId);
  expect(journal.lastSeq).toBe(0);
  expect(readFileSync(journal.retiredFile!, "utf8")).toBe(f.original);
});
