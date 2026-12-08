import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  keepIfCrossing,
  keepPreV2,
  preV2History,
  PRE_V2_RETENTION_MS,
  sealPreV2,
} from "../src/update-recovery/pre-v2.js";
import { macPreV2History } from "../src/update-recovery/pre-v2-report.js";
import { RecoveryStore } from "../src/update-recovery/store.js";

const startCrossingCopy = vi.fn();
vi.mock("../src/update-recovery/linux.js", () => ({
  startCrossingCopy: (...args: unknown[]) => startCrossingCopy(...args),
}));

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  startCrossingCopy.mockReset();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const gone = (file: string) =>
  expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });

/** A sealed point shaped like the Linux helper's checkpoint. */
async function fixture(previous: string, target: string) {
  const base = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "dispatch-pre-v2-"))
  );
  roots.push(base);
  const stateRoot = path.join(base, "state");
  await mkdir(path.join(stateRoot, "server"), { recursive: true });
  const runtime = path.join(base, "dispatch");
  await writeFile(runtime, "old executable", { mode: 0o755 });
  await writeFile(path.join(stateRoot, "server", ".env"), "DATABASE_URL=x\n", {
    mode: 0o600,
  });
  const store = await RecoveryStore.open(path.join(base, "state.recovery"));
  const tx = await store.begin({
    instanceId: "instance-one",
    wasRunning: true,
    previous: { version: previous, sha256: sha256("old executable") },
    target: { version: target, sha256: sha256("new executable") },
  });
  const work = path.join(`${store.root}.staging`, tx.id);
  await mkdir(work, { recursive: true, mode: 0o700 });
  const dump = path.join(work, "database.dump");
  await writeFile(dump, "database snapshot", { mode: 0o600 });
  await writeFile(
    path.join(work, "inventory.json"),
    JSON.stringify({
      version: 1,
      roots: [
        {
          path: stateRoot,
          present: true,
          directories: [
            { relative: "", mode: 0o755 },
            { relative: "server", mode: 0o700 },
          ],
        },
      ],
    }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(work, "database-metadata.json"),
    JSON.stringify({ serverMajor: 17, toolMajor: 17 }),
    { mode: 0o600 }
  );
  await store.checkpoint(tx.id, {
    files: [
      { role: "runtime", source: runtime },
      { role: "database", source: dump },
      { role: "state", source: path.join(work, "inventory.json") },
      { role: "state", source: path.join(work, "database-metadata.json") },
      { role: "state", source: path.join(stateRoot, "server", ".env") },
    ],
    verifyDatabaseRestore: async () => {},
  });
  await store.transition(tx.id, "backed-up", "activating");
  await store.transition(tx.id, "activating", "probation");
  const layout = {
    stateRoot,
    runtime,
    envFile: path.join(stateRoot, "server", ".env"),
    service: "dispatch",
    database: "dispatch",
    databaseOwner: "dispatch",
    databaseHost: "127.0.0.1",
    databasePort: 5432,
  };
  const kept = path.join(store.root, "pre-v2", tx.id);
  return { store, tx, layout, kept, stateRoot };
}

/** What the installed 1.8.x helper does right after it commits. */
const oldHelperPrune = (store: RecoveryStore, instance: string) =>
  store.pruneCompleted(instance);

describe("pre-v2 recovery point", () => {
  it("survives the 1.8.x helper's prune, seals later, and expires after 30 days", async () => {
    const { store, tx, layout, kept, stateRoot } = await fixture(
      "1.8.2",
      "2.0.0-beta.3"
    );
    expect(await keepPreV2(store, tx.id, tx.instanceId, layout)).toBe(true);
    const committed = await store.transition(tx.id, "probation", "committed");
    await oldHelperPrune(store, tx.instanceId);
    await gone(path.join(store.root, "points", tx.id));
    // The probation process was stopped before its seal ran: the restarted
    // server's maintenance finishes it instead of deleting the point.
    await gone(path.join(kept, "complete"));
    const [report] = await preV2History(store, tx.instanceId, stateRoot, true);
    expect(report).toMatchObject({
      transactionId: tx.id,
      platform: "linux",
      status: "kept",
      path: kept,
      restoreGuide: path.join(kept, "RESTORE.md"),
      previousVersion: "1.8.2",
      targetVersion: "2.0.0-beta.3",
      reason: null,
    });
    expect(report.sizeBytes).toBeGreaterThan(0);
    expect(await readFile(path.join(kept, "complete"), "utf8")).toBe(
      committed.manifestSha256
    );
    const manifest = JSON.parse(
      await readFile(path.join(kept, "point", "manifest.json"), "utf8")
    );
    const dump = manifest.files.find(
      (file: { role: string }) => file.role === "database"
    );
    expect(
      await readFile(path.join(kept, "point", String(dump.slot)), "utf8")
    ).toBe("database snapshot");
    const guide = await readFile(path.join(kept, "RESTORE.md"), "utf8");
    expect(guide).toContain(`DIR='${kept}'`);
    expect(guide).toContain(`STATE='${stateRoot}'`);
    expect(guide).toContain(`"$DIR/point/${dump.slot}"`);
    expect(guide).toContain("unset PGPASSWORD");
    expect(guide).not.toMatch(
      /(psql|pg_restore)[^\n]*(DATABASE_URL|ADMIN_URL)/
    );
    // Every shell block parses.
    const blocks = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map(
      ([, block]) => block!
    );
    for (const block of blocks) execFileSync("sh", ["-n"], { input: block });
    expect(guide.endsWith("\n")).toBe(true);
    // Expected absence/inactivity succeeds under errexit; actual faults stop.
    const stop = blocks.find((b) => b.includes("--user stop"))!;
    const start = blocks.find((b) => b.includes("--user start"))!;
    const runner = blocks.find((b) => b.includes("RUNNER_HOSTS="))!;
    const mocks = `
SERVICE=dispatch
RUNTIME=/test/dispatch
systemctl() {
  case "$*" in
    *is-enabled*) echo "\${ENABLED:-disabled}"; return 1 ;;
    *is-active*) echo "$ACTIVE"; test "$ACTIVE" = active; return ;;
  esac
}
sudo() { "$@"; }
journalctl() { case "$*" in --user*) return 1;; esac; }
pgrep() { return 1; }
pkill() { return 1; }
sleep() { :; }
`;
    for (const [block, active] of [
      [stop, "inactive"],
      [stop, "failed"],
      [start, "active"],
      [runner, "inactive"],
      [runner, "failed"],
    ]) {
      execFileSync("sh", ["-e"], {
        input: mocks + `\nACTIVE=${active}\n` + block,
      });
    }
    for (const [block, active] of [
      [stop, "active"],
      [start, "inactive"],
      [runner, "active"],
    ]) {
      expect(() =>
        execFileSync("sh", ["-e"], {
          input: mocks + `\nACTIVE=${active}\n` + block,
        })
      ).toThrow();
    }
    // TERM, wait, recheck, KILL fallback, final absence. No real process is touched.
    for (const stubborn of [false, true]) {
      const script =
        mocks +
        `
ACTIVE=inactive
alive=1
pgrep() { test "$alive" = 1; }
pkill() { case "$1" in -TERM) ${stubborn ? ":" : "alive=0"};; -KILL) alive=0;; esac; }
` +
        runner;
      execFileSync("sh", ["-e"], { input: script });
    }
    expect(runner).toContain(
      "[/]opt/dispatch-runner/dispatch agent-host --state /var/lib/dispatch-runner/runner/hosts/"
    );
    expect(runner).not.toContain("reboot");
    const installer = await readFile(
      path.resolve("../../bin/install-dispatch-runner.sh"),
      "utf8"
    );
    expect(installer).toContain("runtime=/opt/dispatch-runner");
    expect(installer).toContain("state=/var/lib/dispatch-runner");
    expect(installer).toContain('"state": "$state/runner"');

    for (const exit of [0, 2]) {
      expect(() =>
        execFileSync("sh", ["-e"], {
          input:
            mocks + `\nACTIVE=inactive\npgrep() { return ${exit}; }\n` + runner,
        })
      ).toThrow();
    }

    // Keep all three remote-runner command copies identical.
    const swift = await readFile(
      path.resolve(
        "../macos/Sources/DispatchCore/UpdateArtifactRetention.swift"
      ),
      "utf8"
    );
    const macRunner = swift
      .slice(
        swift.indexOf("        sudo systemctl disable --now"),
        swift.indexOf("        Reboot only")
      )
      .replace(/^        /gm, "")
      .replace(/```\s*$/, "")
      .trim();
    expect(macRunner).toBe(runner.trim());
    const runbook = await readFile(
      path.resolve("../../docs/10-operations-runbook.md"),
      "utf8"
    );
    expect(runbook.replace(/^   /gm, "")).toContain(runner.trim());

    // The restored install leaves the v2 channel that offered the crossing.
    expect(blocks.find((b) => b.includes("release_channel"))).toContain(
      "UPDATE settings SET value = 'stable', updated_at = now() WHERE key = 'release_channel' AND value = 'v2'"
    );
    // Output that a block prints must end its line.
    expect(guide).toMatch(/cat "\$DIR\/point\/\d+"\necho /);
    // Agent hosts are found and stopped by the runtime they run from.
    expect(guide).toContain('pkill -TERM -u "$(id -u)" -f -- "$RUNTIME"');
    // The conditional enrollment rewrite is its own block, never run with
    // the check, and keeps the file in the format the check reads.
    const check = blocks.find(
      (b) =>
        b.trimEnd().split("\n").length === 1 && b.includes("installation.json")
    );
    expect(check).toMatch(/^grep -o/);
    const rewrite = blocks.find((b) => b.includes('d["policy"]'))!;
    expect(rewrite).not.toContain("PGPASSWORD");
    const recoveryDir = await mkdtemp(path.join(os.tmpdir(), "restore-guide-"));
    try {
      const installation = path.join(recoveryDir, "installation.json");
      await writeFile(
        installation,
        JSON.stringify({ policy: { database: "dispatch_v2_other" }, x: [1] })
      );
      execFileSync("sh", ["-e"], {
        input: `RECOVERY='${recoveryDir}'\n${rewrite}`,
      });
      expect(await readFile(installation, "utf8")).toBe(
        JSON.stringify({ policy: { database: "dispatch" }, x: [1] })
      );
    } finally {
      await rm(recoveryDir, { recursive: true, force: true });
    }
    const mediaBlock = blocks.find((b) =>
      b.includes('find "$STATE.v2-$STAMP/files"')
    )!;
    const mediaRoot = await mkdtemp(path.join(os.tmpdir(), "restore-media-"));
    try {
      const env = {
        ...process.env,
        STATE: path.join(mediaRoot, "state"),
        STAMP: "test",
        DIR: mediaRoot,
      };
      expect(() =>
        execFileSync("sh", ["-ec", mediaBlock], { env })
      ).not.toThrow();
      await mkdir(path.join(mediaRoot, "point"));
      await writeFile(path.join(mediaRoot, "point/manifest.json"), "");
      // -newer compares mtimes; a file written in the same clock tick is not newer.
      const before = new Date(Date.now() - 60_000);
      await utimes(path.join(mediaRoot, "point/manifest.json"), before, before);
      await mkdir(env.STATE + ".v2-test/files", { recursive: true });
      await writeFile(env.STATE + ".v2-test/files/attachment", "media");
      expect(
        execFileSync("sh", ["-ec", mediaBlock], { env, encoding: "utf8" })
      ).toContain("/files/attachment");
    } finally {
      await rm(mediaRoot, { recursive: true, force: true });
    }
    // Files from after the update are listed, not copied where nothing reads them.
    expect(guide).not.toContain("cp -an");
    expect(guide).toContain(
      'find "$STATE.v2-$STAMP/files" -type f -newer "$DIR/point/manifest.json"'
    );
    expect(guide).toContain(
      'sudo journalctl _SYSTEMD_USER_UNIT="$SERVICE.service" _UID="$(id -u)"'
    );
    expect(guide).toContain("press\n**Reload**");
    expect(guide).toContain("Settings → Updates shows 1.8.2");
    expect(guide).not.toContain("Settings → Support");
    // The runner's hosts outlive its unit; the guide ends them.
    expect(guide).toContain(
      "sudo systemctl disable --now dispatch-runner.service\n"
    );
    expect(await readFile(path.join(kept, "SHA256SUMS"), "utf8")).toContain(
      `${dump.sha256}  point/${dump.slot}`
    );
    expect(await readFile(path.join(kept, "dirs.tsv"), "utf8")).toBe(
      "0755\t.\n0700\tserver\n"
    );

    const expires = Date.parse(committed.updatedAt) + PRE_V2_RETENTION_MS;
    await preV2History(store, tx.instanceId, stateRoot, true, expires - 1);
    expect((await lstat(kept)).isDirectory()).toBe(true);
    const [expired] = await preV2History(
      store,
      tx.instanceId,
      stateRoot,
      true,
      expires
    );
    expect(expired).toMatchObject({ status: "expired", path: null });
    await gone(kept);
  });

  it.each([
    ["1.8.1", "1.8.2"],
    ["2.0.0-beta.2", "2.0.0-beta.3"],
  ])("leaves a %s → %s update to the ordinary discard", async (a, b) => {
    const { store, tx, layout, kept, stateRoot } = await fixture(a, b);
    expect(await keepPreV2(store, tx.id, tx.instanceId, layout)).toBe(false);
    await store.transition(tx.id, "probation", "committed");
    await oldHelperPrune(store, tx.instanceId);
    await gone(kept);
    expect(await preV2History(store, tx.instanceId, stateRoot, true)).toEqual(
      []
    );
  });

  it("removes the kept links of a rolled-back crossing but not the restored data", async () => {
    const { store, tx, layout, kept, stateRoot } = await fixture(
      "1.8.2",
      "2.0.0"
    );
    await keepPreV2(store, tx.id, tx.instanceId, layout);
    await store.transition(tx.id, "probation", "restoring");
    // Mid-rollback: unfinished, so nothing is touched.
    await preV2History(store, tx.instanceId, stateRoot, true);
    expect((await lstat(kept)).isDirectory()).toBe(true);
    await store.verify(tx.id);
    await store.transition(tx.id, "restoring", "rolled-back");
    expect(await preV2History(store, tx.instanceId, stateRoot, true)).toEqual(
      []
    );
    await gone(kept);
  });

  it("repairs a partial keep after a probation restart", async () => {
    const { store, tx, layout, kept, stateRoot } = await fixture(
      "1.8.2",
      "2.0.0"
    );
    await keepPreV2(store, tx.id, tx.instanceId, layout);
    await rm(path.join(kept, "point", "1"));
    await rm(path.join(kept, "point", "2"));
    await writeFile(path.join(kept, "point", "2"), "torn copy", {
      mode: 0o600,
    });
    await keepPreV2(store, tx.id, tx.instanceId, layout);
    expect(await sealPreV2(store, tx.id, tx.instanceId)).toBe(true);
    await store.transition(tx.id, "probation", "committed");
    await oldHelperPrune(store, tx.instanceId);
    const [report] = await preV2History(store, tx.instanceId, stateRoot);
    expect(report.status).toBe("kept");
  });

  it("reports and keeps a damaged copy instead of deleting it", async () => {
    const { store, tx, layout, kept, stateRoot } = await fixture(
      "1.8.2",
      "2.0.0"
    );
    await keepPreV2(store, tx.id, tx.instanceId, layout);
    await store.transition(tx.id, "probation", "committed");
    await oldHelperPrune(store, tx.instanceId);
    await writeFile(path.join(kept, "point", "1"), "database snapshoT");
    const [report] = await preV2History(store, tx.instanceId, stateRoot, true);
    expect(report).toMatchObject({ status: "unverified", path: kept });
    expect(report.reason).toMatch(/did not match/);
    expect(await readdir(path.join(kept, "point"))).toContain("1");
  });

  it("withholds readiness only for a crossing whose keep fails", async () => {
    const failing = vi.fn(async () => {
      throw new Error("enrollment check failed");
    });
    const ordinary = await fixture("2.0.0-beta.2", "2.0.0-beta.3");
    expect(
      await keepIfCrossing(ordinary.store.root, ordinary.tx.id, failing)
    ).toBe(true);
    expect(failing).not.toHaveBeenCalled();
    expect(
      await keepIfCrossing(
        ordinary.store.root,
        "00000000-0000-4000-8000-000000000000",
        failing
      )
    ).toBe(true);
    const crossing = await fixture("1.8.2", "2.0.0");
    await expect(
      keepIfCrossing(crossing.store.root, crossing.tx.id, failing)
    ).rejects.toThrow("enrollment check failed");
  });

  it("says why when a committed crossing has no kept copy", async () => {
    const { store, tx, stateRoot } = await fixture("1.8.2", "2.0.0");
    await store.transition(tx.id, "probation", "committed");
    const [report] = await preV2History(store, tx.instanceId, stateRoot, true);
    expect(report).toMatchObject({ status: "missing", path: null });
    expect(report.reason).toBeTruthy();
  });
});

describe("pre-v2 probation readiness", () => {
  async function runtimeFor(env: NodeJS.ProcessEnv) {
    const { createUpdateRecoveryRuntime } =
      await import("../src/server/update-recovery-runtime.js");
    const root = await mkdtemp("/tmp/dispatch-pre-v2-runtime-");
    roots.push(root);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = createUpdateRecoveryRuntime({
      pool: { query: vi.fn() } as never,
      agentManager: {} as never,
      streamService: { inFlightDeliveryCount: 0 },
      releaseRuntime: { hasActiveCreateJob: () => false },
      config: { port: 1, filesRoot: root, agentStateRoot: root },
      serverDir: root,
      version: "2.0.0",
      log: log as never,
      stopWriters: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
      env: {
        DISPATCH_STATE_DIR: root,
        DISPATCH_RECOVERY_PROBATION: "1",
        DISPATCH_RECOVERY_TRANSACTION_ID:
          "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
        DISPATCH_RECOVERY_NONCE: "6b1a2f0e-1c52-4d4b-9b61-5a7f8a2f0c11",
        DISPATCH_RECOVERY_INSTANCE_ID: "instance-one",
        ...env,
      },
    });
    return { runtime, log };
  }

  it("withholds readiness when the crossing's point cannot be kept", async () => {
    startCrossingCopy.mockRejectedValueOnce(new Error("EIO"));
    const { runtime, log } = await runtimeFor({});
    await runtime.loadProbation();
    expect(await runtime.finishPreservation()).toBe(false);
    expect(log.error).toHaveBeenCalled();
  });

  it("reports ready once the point is kept", async () => {
    startCrossingCopy.mockResolvedValueOnce(true);
    const { runtime } = await runtimeFor({});
    await runtime.loadProbation();
    expect(await runtime.finishPreservation()).toBe(true);
  });
});

describe("Mac pre-v2 report", () => {
  async function macFixture(record: Record<string, unknown>, point = true) {
    const base = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-mac-pre-v2-"))
    );
    roots.push(base);
    const stateDir = path.join(base, ".dispatch-mac");
    const id = "6f1c2b8e-0a51-4d1e-9a3b-2f0c1e5d7a90";
    const kept = path.join(`${stateDir}-recovery`, "pre-v2", id);
    await mkdir(path.join(kept, "point", "state", "postgres"), {
      recursive: true,
    });
    await writeFile(
      path.join(kept, "point", "state", "postgres", "PG_VERSION"),
      "17\n"
    );
    await writeFile(path.join(kept, "RESTORE.md"), "# Restore\n");
    if (!point) await rm(path.join(kept, "point"), { recursive: true });
    await writeFile(
      path.join(kept, "retention.json"),
      JSON.stringify({
        formatVersion: 1,
        transactionId: id,
        previousVersion: "1.8.2",
        targetVersion: "2.0.0",
        createdAt: "2026-12-01T10:00:00Z",
        committedAt: "2026-12-01T10:05:00Z",
        expiresAt: "2026-12-31T10:05:00Z",
        appPath: "/Applications/Dispatch.app",
        stateRoot: stateDir,
        ...record,
      })
    );
    return { stateDir, kept, id };
  }

  it("reports the moved point with its size, dates and the media exclusion", async () => {
    const { stateDir, kept, id } = await macFixture({});
    const [report] = await macPreV2History(
      stateDir,
      Date.parse("2026-12-04T00:00:00Z")
    );
    expect(report).toEqual({
      transactionId: id,
      platform: "macos",
      status: "kept",
      previousVersion: "1.8.2",
      targetVersion: "2.0.0",
      path: kept,
      restoreGuide: path.join(kept, "RESTORE.md"),
      sizeBytes: 3,
      createdAt: "2026-12-01T10:00:00Z",
      expiresAt: "2026-12-31T10:05:00Z",
      reason: null,
      notIncluded: [
        `${stateDir}/files (agent media; carry it across from the current install)`,
        "Project repositories and worktrees outside the data folder",
      ],
    });
    expect(
      (await macPreV2History(stateDir, Date.parse("2026-12-31T10:05:00Z")))[0]
        .status
    ).toBe("expired");
  });

  it("reports a committed backup when preservation failed before retention was written", async () => {
    const { stateDir, kept, id } = await macFixture({});
    await rm(path.dirname(kept), { recursive: true });
    const tx = path.join(`${stateDir}-recovery`, id);
    await mkdir(tx, { recursive: true });
    await writeFile(
      path.join(tx, "manifest.json"),
      JSON.stringify({ id, phase: "committed" })
    );
    await writeFile(
      path.join(tx, "preservation-error.txt"),
      "Cannot read app version"
    );
    expect(await macPreV2History(stateDir)).toMatchObject([
      {
        transactionId: id,
        status: "unverified",
        reason: "Cannot read app version",
      },
    ]);
  });

  it("does not report ordinary committed updates as missing pre-v2 backups", async () => {
    const { stateDir, kept, id } = await macFixture({});
    await rm(path.dirname(kept), { recursive: true });
    const tx = path.join(`${stateDir}-recovery`, id);
    await mkdir(tx, { recursive: true });
    await writeFile(
      path.join(tx, "manifest.json"),
      JSON.stringify({ id, phase: "committed" })
    );
    expect(await macPreV2History(stateDir)).toEqual([]);
  });

  it("says why when the point is not there", async () => {
    const { stateDir } = await macFixture({}, false);
    const [report] = await macPreV2History(
      stateDir,
      Date.parse("2026-12-04T00:00:00Z")
    );
    expect(report).toMatchObject({ status: "missing", path: null });
    expect(report.reason).toBeTruthy();
  });
});
