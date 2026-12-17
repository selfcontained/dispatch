import "../setup-runner-identity.js";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BlockStore } from "../../src/chat/store.js";
import { PreviewService } from "../../src/previews/service.js";
import { PreviewStore, previewSnapshot } from "../../src/previews/store.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "../db/setup.js";

let pool: Pool;
let store: PreviewStore;
const RUNNER = "rnr_preview_store";
const GONE_RUNNER = "rnr_preview_revoked";
const A = "agt_preview_a";
const B = "agt_preview_b";

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    `INSERT INTO runner_registrations (id, name, endpoint_host, enrolled_at, revoked_at)
     VALUES ($1, 'Build box', 'localhost', now(), NULL),
            ($2, 'Old box', 'localhost', now(), now())`,
    [RUNNER, GONE_RUNNER]
  );
  await pool.query(
    `INSERT INTO agents (id, name, cwd, status) VALUES
       ($1, 'A', '/tmp/a', 'running'), ($2, 'B', '/tmp/b', 'running')`,
    [A, B]
  );
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await pool.query("DELETE FROM previews");
  await pool.query("DELETE FROM preview_port_quarantine");
  await pool.query("DELETE FROM blocks");
  store = new PreviewStore(pool);
});

const target = (port: number, agentId = A, runnerId = RUNNER) => ({
  agentId,
  runnerId,
  host: "127.0.0.1",
  port,
  path: "/",
  title: `Port ${port}`,
});

describe("PreviewStore", () => {
  it("upserts one open preview per target and mints a fresh id after close", async () => {
    const first = await store.upsertOpen(target(5173));
    expect(first.created).toBe(true);
    expect(first.record).toMatchObject({
      agentId: A,
      runnerId: RUNNER,
      runnerLabel: "Build box",
      port: 5173,
      status: "open",
      lease: null,
    });
    const again = await store.upsertOpen({
      ...target(5173),
      title: "Renamed",
      path: "/docs",
    });
    expect(again.created).toBe(false);
    expect(again.record.id).toBe(first.record.id);
    expect(again.record).toMatchObject({ title: "Renamed", path: "/docs" });
    // Concurrent opens of one target land on one row.
    const racing = await Promise.all(
      Array.from({ length: 8 }, () => store.upsertOpen(target(4000)))
    );
    expect(new Set(racing.map((r) => r.record.id)).size).toBe(1);
    expect(racing.filter((r) => r.created)).toHaveLength(1);
    // Another agent's same port is its own preview.
    const other = await store.upsertOpen(target(5173, B));
    expect(other.record.id).not.toBe(first.record.id);

    const [closed] = await store.close({ id: first.record.id });
    expect(closed).toMatchObject({ id: first.record.id, status: "closed" });
    expect(closed!.closedAt).toBeInstanceOf(Date);
    const reopened = await store.upsertOpen(target(5173));
    expect(reopened.created).toBe(true);
    expect(reopened.record.id).not.toBe(first.record.id);
    // The closed row stays as a tombstone.
    expect((await store.get(first.record.id))?.status).toBe("closed");
  });

  it("pins the first lease atomically and reports a concurrent winner", async () => {
    const { record } = await store.upsertOpen(target(5173));
    const leases = Array.from({ length: 6 }, (_, i) => ({
      pid: 100 + i,
      startTime: `t${i}`,
    }));
    const results = await Promise.all(
      leases.map((lease) => store.pinLease(record.id, lease))
    );
    const winner = results[0]!;
    // Every caller sees the same pinned lease, which is one of theirs.
    expect(results.every((r) => r?.pid === winner.pid)).toBe(true);
    expect(leases.some((l) => l.pid === winner.pid)).toBe(true);
    expect((await store.get(record.id))?.lease).toEqual(winner);
    await store.close({ id: record.id });
    expect(
      await store.pinLease(record.id, { pid: 1, startTime: "x" })
    ).toBeNull();
  });

  it("re-pins after a repeat open: a restarted server is vouched for again", async () => {
    const { record } = await store.upsertOpen(target(5174));
    await store.pinLease(record.id, { pid: 100, startTime: "old" });
    const again = await store.upsertOpen(target(5174));
    expect(again.record.id).toBe(record.id);
    expect(again.record.lease).toBeNull();
    expect(
      await store.pinLease(record.id, { pid: 200, startTime: "new" })
    ).toEqual({ pid: 200, startTime: "new" });
  });

  it("lets only one concurrent call claim a request's auto-post", async () => {
    const { record } = await store.upsertOpen(target(5180));
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => store.claimPost(record.id, "req-1"))
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    // A failed post releases its claim so a retry can post.
    await store.releasePostClaim(record.id, "req-1");
    expect(await store.claimPost(record.id, "req-1")).toBe(true);
    // A claim nobody finished goes stale and can be retaken.
    expect(await store.claimPost(record.id, "req-1")).toBe(false);
    expect(await store.claimPost(record.id, "req-1", 0)).toBe(true);
    // Once posted, the same request never claims again while its card
    // exists, and may post again once that card was deleted.
    const card = await new BlockStore(pool).insert({
      streamId: A,
      author: { kind: "agent", agentId: A },
      attachments: [previewSnapshot(record)],
    });
    await store.markPosted(record.id, "req-1", card.id);
    expect(await store.claimPost(record.id, "req-1", 0)).toBe(false);
    await pool.query("DELETE FROM blocks WHERE id = $1", [card.id]);
    expect(await store.claimPost(record.id, "req-1", 0)).toBe(true);
  });

  it("claims ports, skips quarantined ones, and recovers crash-orphaned rows", async () => {
    const short = new PreviewStore(pool, 60_000);
    expect(await short.claimPort(41000, "prv_a")).toBe(true);
    // Active for another listener.
    expect(await short.claimPort(41000, "prv_b")).toBe(false);
    await short.releasePort(41000);
    // Quarantined inside the cooldown.
    expect(await short.claimPort(41000, "prv_b")).toBe(false);
    await pool.query(
      `UPDATE preview_port_quarantine SET released_at = now() - interval '2 minutes' WHERE port = 41000`
    );
    expect(await short.claimPort(41000, "prv_b")).toBe(true);
    expect(await short.quarantine()).toEqual([
      { port: 41000, previewId: "prv_b", status: "active" },
    ]);
    // A crash leaves rows active; startup quarantines them.
    expect(await short.claimPort(41001, "prv_c")).toBe(true);
    expect(await short.reconcileOrphans()).toBe(2);
    expect(
      (await short.quarantine()).every((row) => row.status === "quarantined")
    ).toBe(true);
    await pool.query(
      `UPDATE preview_port_quarantine SET released_at = now() - interval '2 minutes' WHERE port = 41001`
    );
    await short.prune();
    expect((await short.quarantine()).map((row) => row.port)).toEqual([41000]);
  });

  it("closes by agent, runner, orphaned agent and revoked runner", async () => {
    const a = await store.upsertOpen(target(1));
    const b = await store.upsertOpen(target(2, B));
    const gone = await store.upsertOpen(target(3, "agt_missing"));
    const revoked = await store.upsertOpen(target(4, A, GONE_RUNNER));
    expect((await store.close({ agentIds: [B] })).map((r) => r.id)).toEqual([
      b.record.id,
    ]);
    expect(
      (await store.close({ orphaned: true, revokedRunners: true }))
        .map((r) => r.id)
        .sort()
    ).toEqual([gone.record.id, revoked.record.id].sort());
    expect((await store.close({ runnerId: RUNNER })).map((r) => r.id)).toEqual([
      a.record.id,
    ]);
    expect(await store.listOpen()).toEqual([]);
  });

  it("finds the newest posted open preview and refreshes stored snapshots", async () => {
    const blocks = new BlockStore(pool);
    const older = await store.upsertOpen(target(1));
    const newer = await store.upsertOpen(target(2));
    const draft = await store.upsertOpen(target(3));
    const author = { kind: "agent" as const, agentId: A };
    const first = await blocks.insert({
      streamId: A,
      author,
      attachments: [previewSnapshot(older.record)],
    });
    await blocks.insert({
      streamId: A,
      author,
      attachments: [
        { type: "link", url: "https://example.com" },
        previewSnapshot(newer.record),
      ],
    });
    // Legacy URL-only cards never count.
    await blocks.insert({
      streamId: A,
      author,
      attachments: [
        { type: "preview", url: "http://192.168.1.2:1", title: "Old" } as never,
      ],
    });
    // Unposted drafts never count.
    expect(draft.created).toBe(true);
    expect((await store.currentPosted(A))?.id).toBe(newer.record.id);
    const [closed] = await store.close({ id: newer.record.id });
    // Falls back to the prior still-open posted preview.
    expect((await store.currentPosted(A))?.id).toBe(older.record.id);
    const touched = await store.refreshSnapshots(closed!);
    expect(touched).toHaveLength(1);
    const renamed = await store.updateOpen(older.record.id, {
      title: "Renamed",
      path: "/x",
    });
    await store.refreshSnapshots(renamed!);
    const stored = await blocks.getById(first.id);
    expect(stored?.attachments[0]).toMatchObject({
      previewId: older.record.id,
      title: "Renamed",
      path: "/x",
      status: "open",
    });
    expect(await store.currentPosted(B)).toBeNull();
  });

  it("rewrites only cards whose snapshot changed", async () => {
    const { record } = await store.upsertOpen(target(5191));
    const blocks = new BlockStore(pool);
    const card = await blocks.insert({
      streamId: A,
      author: { kind: "agent", agentId: A },
      attachments: [previewSnapshot(record)],
    });
    const before = (await blocks.getById(card.id))!.updatedAt;
    // A repeat open with nothing new touches and republishes nothing.
    expect(await store.refreshSnapshots(record)).toHaveLength(0);
    expect((await blocks.getById(card.id))!.updatedAt).toEqual(before);
    const renamed = await store.updateOpen(record.id, {
      title: "Renamed",
      path: record.path,
    });
    expect(await store.refreshSnapshots(renamed!)).toHaveLength(1);
    expect(await store.refreshSnapshots(renamed!)).toHaveLength(0);
  });

  it("never reopens a closed card from a stale open snapshot", async () => {
    const { record } = await store.upsertOpen(target(5190));
    const card = await new BlockStore(pool).insert({
      streamId: A,
      author: { kind: "agent", agentId: A },
      attachments: [previewSnapshot(record)],
    });
    const [closed] = await store.close({ id: record.id });
    expect(await store.refreshSnapshots(closed!)).toHaveLength(1);
    // open_preview's refresh with the record it read before the close.
    expect(await store.refreshSnapshots(record)).toHaveLength(0);
    const stored = await new BlockStore(pool).getById(card.id);
    expect(stored?.attachments[0]).toMatchObject({
      previewId: record.id,
      status: "closed",
    });
  });
});

describe("PreviewService lifecycle", () => {
  it("startup quarantines orphans and closes previews of gone agents or runners", async () => {
    const events: unknown[] = [];
    const service = new PreviewService({
      store,
      proxy: null,
      getAgent: async (id) => (id === A ? { id, status: "running" } : null),
      runnerIdFor: async () => RUNNER,
      publishUiEvent: (event) => events.push(event),
    });
    const kept = await store.upsertOpen(target(1));
    const gone = await store.upsertOpen(target(2, "agt_missing"));
    await store.claimPort(42000, kept.record.id);
    await service.startup();
    expect(await store.quarantine()).toEqual([
      { port: 42000, previewId: kept.record.id, status: "quarantined" },
    ]);
    expect((await store.get(kept.record.id))?.status).toBe("open");
    expect((await store.get(gone.record.id))?.status).toBe("closed");
    expect(events).toEqual([
      {
        type: "preview.closed",
        previewId: gone.record.id,
        agentId: "agt_missing",
      },
    ]);
    // Archive and runner revocation close too.
    await service.closeForAgents([A]);
    expect((await store.get(kept.record.id))?.status).toBe("closed");
    const again = await store.upsertOpen(target(1));
    await service.closeForRunner(RUNNER);
    expect((await store.get(again.record.id))?.status).toBe("closed");
  });

  it("open_preview racing a close neither reopens the card nor announces it open", async () => {
    const events: Array<{ type: string }> = [];
    // The close lands between upsertOpen and open()'s card refresh.
    const racing = Object.create(store) as PreviewStore;
    racing.upsertOpen = async (input) => {
      const result = await store.upsertOpen(input);
      const [closed] = await store.close({ id: result.record.id });
      await store.refreshSnapshots(closed!);
      return result;
    };
    const service = new PreviewService({
      store: racing,
      proxy: null,
      getAgent: async (id) => ({ id, status: "running" }),
      runnerIdFor: async () => RUNNER,
      publishUiEvent: (event) => events.push(event),
    });
    const { record } = await store.upsertOpen(target(5191));
    const card = await new BlockStore(pool).insert({
      streamId: A,
      author: { kind: "agent", agentId: A },
      attachments: [previewSnapshot(record)],
    });
    await service.open(A, {
      port: 5191,
      title: record.title,
      postToStream: false,
    });
    const stored = await new BlockStore(pool).getById(card.id);
    expect(stored?.attachments[0]).toMatchObject({ status: "closed" });
    expect(events.filter((event) => event.type === "preview.updated")).toEqual(
      []
    );
  });

  it("a waking session reports closed previews and closes ones whose agent is archiving", async () => {
    let status = "running";
    const service = new PreviewService({
      store,
      proxy: null,
      getAgent: async (id) => ({ id, status }),
      runnerIdFor: async () => RUNNER,
      publishUiEvent: () => {},
    });
    const { record } = await store.upsertOpen(target(9));
    const context = { scheme: "https" as const, hostname: "dispatch.test" };
    expect(await service.session("prv_doesnotexist", context)).toBeNull();
    expect(await service.session(record.id, context)).toMatchObject({
      status: "proxy_unavailable",
      reason: "proxy_disabled",
    });
    status = "archiving";
    expect(await service.session(record.id, context)).toMatchObject({
      status: "closed",
    });
    expect((await store.get(record.id))?.status).toBe("closed");
  });
});
