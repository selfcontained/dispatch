import "./setup-runner-identity.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { BlockAuthor, StreamBlockEntry } from "@dispatch/shared";

import {
  clampFeedLimit,
  compactFeedTurnDetails,
  composeStreamFeed,
  decodeFeedCursor,
  encodeFeedCursor,
  loadBlockEntry,
} from "../src/chat/feed.js";
import { BlockStore } from "../src/chat/store.js";
import { PreviewStore, previewSnapshot } from "../src/previews/store.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";

let pool: Pool;
let store: BlockStore;

const A = "agt_feed_a";
const OTHER = "agt_feed_other";
const ARCHIVED_CHILD = "agt_feed_archived_child";
const USER: BlockAuthor = { kind: "user" };
const agent = (agentId: string): BlockAuthor => ({ kind: "agent", agentId });

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  store = new BlockStore(pool);
  await pool.query(
    `INSERT INTO agents (id, name, cwd, status, parent_agent_id, deleted_at)
     VALUES ($1, 'Feed A', '/tmp', 'running', NULL, NULL),
            ($2, 'Other', '/tmp', 'running', NULL, NULL),
            ($3, 'Archived child', '/tmp', 'stopped', $1, NOW())`,
    [A, OTHER, ARCHIVED_CHILD]
  );
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await pool.query("DELETE FROM blocks");
  await pool.query("DELETE FROM agent_stream_events");
  await pool.query("DELETE FROM files");
});

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));

async function stamp(id: string, when: Date): Promise<void> {
  await pool.query(`UPDATE blocks SET created_at = $2 WHERE id = $1`, [
    id,
    when,
  ]);
}

const blockEntries = (feed: { entries: unknown[] }) =>
  feed.entries.filter(
    (e): e is StreamBlockEntry => (e as { type: string }).type === "block"
  );

async function seedAll() {
  const m1 = await store.insert({ streamId: A, author: agent(A), text: "hi" });
  await stamp(m1.id, at(2));
  const m3 = await store.insert({
    streamId: A,
    author: agent(A),
    text: "Looks good",
  });
  await stamp(m3.id, at(3));
  const m2 = await store.insert({
    streamId: A,
    author: USER,
    toAgentId: A,
    text: "hello",
    delivered: true,
  });
  await stamp(m2.id, at(5));
  return { m1, m2, m3 };
}

describe("composeStreamFeed", () => {
  it("pages archived and active reviews independently of feed advancement and stream scope", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const review = await store.insert({
        streamId: A,
        author: agent(i % 2 ? A : ARCHIVED_CHILD),
        kind: "review",
      });
      await stamp(review.id, at(1));
      ids.push(review.id);
    }
    await store.insert({
      streamId: OTHER,
      author: agent(OTHER),
      kind: "review",
    });
    for (let i = 0; i < 5; i++)
      await store.insert({ streamId: A, author: USER, text: "newer" });
    expect(
      (await composeStreamFeed(store, A, { limit: 2 })).entries.every(
        (e) => e.block.kind !== "review"
      )
    ).toBe(true);
    const first = await composeStreamFeed(store, A, {
      reviewsOnly: true,
      includeLaunchReplies: ARCHIVED_CHILD,
      limit: 2,
    });
    const second = await composeStreamFeed(store, A, {
      reviewsOnly: true,
      includeLaunchReplies: ARCHIVED_CHILD,
      limit: 2,
      cursor: decodeFeedCursor(first.nextCursor!),
    });
    expect(
      [...first.entries, ...second.entries].map((e) => e.block.id).sort()
    ).toEqual(ids.sort());
    expect(second.hasMore).toBe(false);
  });
  it("lists a reviewer's home review for the agent it reviewed, after the reviewer is archived", async () => {
    // Reviews live at the reviewer's home and are addressed to the reviewed agent.
    const review = await store.insert({
      streamId: ARCHIVED_CHILD,
      author: agent(ARCHIVED_CHILD),
      toAgentId: A,
      kind: "review",
      data: { summary: "Two issues" },
    });
    const open = await store.insert({
      streamId: ARCHIVED_CHILD,
      author: agent(ARCHIVED_CHILD),
      toAgentId: A,
      kind: "finding",
      threadId: review.id,
      replyTo: review.id,
      data: { severity: "major", title: "Open one", body: "x" },
      state: { status: "open" },
    });
    const resolved = await store.insert({
      streamId: ARCHIVED_CHILD,
      author: agent(ARCHIVED_CHILD),
      toAgentId: A,
      kind: "finding",
      threadId: review.id,
      replyTo: review.id,
      data: { severity: "minor", title: "Settled one", body: "y" },
      state: { status: "resolved" },
    });
    await store.update(review.id, {
      state: { blocks: [open.id, resolved.id] },
    });
    // A review addressed to someone else stays out of A's list.
    await store.insert({
      streamId: OTHER,
      author: agent(OTHER),
      toAgentId: OTHER,
      kind: "review",
    });
    const ownReview = await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: OTHER,
      kind: "review",
    });

    const feed = await composeStreamFeed(store, A, { reviewsOnly: true });
    expect(feed.entries.map((e) => e.block.id).sort()).toEqual(
      [review.id, ownReview.id].sort()
    );
    const listed = feed.entries.find((e) => e.block.id === review.id)!.block;
    expect(listed.streamId).toBe(ARCHIVED_CHILD);
    expect((listed.blocks ?? []).map((b) => [b.id, b.state?.status])).toEqual([
      [open.id, "open"],
      [resolved.id, "resolved"],
    ]);
    expect(feed.agentNames[ARCHIVED_CHILD]).toBe("Archived child");
    // The reviewer's own home still lists it once; the other parent never does.
    const home = await composeStreamFeed(store, ARCHIVED_CHILD, {
      reviewsOnly: true,
    });
    expect(home.entries.map((e) => e.block.id)).toEqual([review.id]);
    const other = await composeStreamFeed(store, OTHER, { reviewsOnly: true });
    expect(other.entries.some((e) => e.block.id === review.id)).toBe(false);
    // The ordinary feed is unchanged: no other stream's blocks.
    const plain = await composeStreamFeed(store, A);
    expect(plain.entries.some((e) => e.block.id === review.id)).toBe(false);
  });
  it("hydrates an archived agent named only by a silent reference", async () => {
    await store.insert({
      streamId: A,
      author: USER,
      toAgentId: A,
      text: "!@Archived child",
      data: { references: [ARCHIVED_CHILD] },
    });
    const feed = await composeStreamFeed(store, A);
    expect(feed.agentNames).toMatchObject({
      [ARCHIVED_CHILD]: "Archived child",
    });
  });

  it("lists the stream's blocks in ascending time order, and nothing else", async () => {
    const { m1, m2, m3 } = await seedAll();
    const feed = await composeStreamFeed(store, A);
    expect(feed.hasMore).toBe(false);
    expect(feed.unreadCount).toBe(2);
    expect(feed.entries.map((e) => e.type)).toEqual([
      "block",
      "block",
      "block",
    ]);
    expect(feed.entries.map((e) => e.at)).toEqual(
      [2, 3, 5].map((s) => at(s).toISOString())
    );
    const [block, second, userBlock] = feed.entries;
    expect(block).toEqual({
      type: "block",
      id: m1.id,
      at: at(2).toISOString(),
      block: {
        ...m1,
        createdAt: at(2).toISOString(),
        replyCount: 0,
        lastReplyAt: null,
        unreadReplies: 0,
        repliers: [],
      },
    });
    expect(second).toMatchObject({ type: "block", id: m3.id });
    expect(userBlock).toMatchObject({
      block: {
        id: m2.id,
        author: { kind: "user" },
        toAgentId: A,
        delivered: true,
      },
    });
  });

  it("pages backwards with cursor/limit and reports hasMore", async () => {
    await seedAll();
    const page1 = await composeStreamFeed(store, A, { limit: 2 });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.entries.map((e) => e.at)).toEqual(
      [3, 5].map((s) => at(s).toISOString())
    );

    const page2 = await composeStreamFeed(store, A, {
      limit: 2,
      cursor: decodeFeedCursor(page1.nextCursor!),
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.entries.map((e) => e.at)).toEqual([at(2).toISOString()]);
  });

  it("never drops or repeats rows that share a timestamp", async () => {
    // Six blocks at the same instant with microsecond-identical
    // created_at, paged two at a time.
    const t = at(10);
    for (let i = 0; i < 3; i++) {
      const extra = await store.insert({
        streamId: A,
        author: agent(A),
        text: `b${i}`,
      });
      await stamp(extra.id, t);
      const b = await store.insert({
        streamId: A,
        author: agent(A),
        text: `c${i}`,
      });
      await stamp(b.id, t);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await composeStreamFeed(store, A, {
        limit: 2,
        cursor: cursor ? decodeFeedCursor(cursor) : null,
      });
      pages += 1;
      seen.push(...page.entries.map((e) => e.id));
      expect(page.entries.length).toBeLessThanOrEqual(2);
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      cursor = page.nextCursor;
      expect(cursor).toBeTruthy();
      expect(pages).toBeLessThan(20);
    }
    expect(new Set(seen).size).toBe(6);
    expect(seen).toHaveLength(6);
    expect(pages).toBe(3);
  });

  it("round-trips cursors and rejects foreign ones", () => {
    const uuid = "6b6a3e1e-7d1f-4f7b-9a5b-1c2d3e4f5a6b";
    const cursor = {
      at: "2026-01-01 00:00:00.000123",
      type: "block" as const,
      id: uuid,
    };
    expect(decodeFeedCursor(encodeFeedCursor(cursor))).toEqual(cursor);
    const forged = (value: unknown) =>
      decodeFeedCursor(
        Buffer.from(JSON.stringify(value)).toString("base64url")
      );
    expect(decodeFeedCursor("not-a-cursor")).toBeNull();
    expect(forged({})).toBeNull();
    expect(forged({ ...cursor, at: "2026-01-01T00:00:00.000Z" })).toBeNull();
    // The retired sources are not cursor types any more.
    expect(forged({ ...cursor, type: "chat" })).toBeNull();
    expect(forged({ ...cursor, type: "file", id: "7" })).toBeNull();
    // Ids must fit the source column (uuid for block), otherwise the SQL
    // cast would 500. The stream is blocks only: the sources that once had
    // cursors of their own are not cursor types any more.
    expect(forged({ ...cursor, id: "x" })).toBeNull();
    expect(forged({ ...cursor, type: "block", id: "12" })).toBeNull();
    expect(forged({ ...cursor, type: "status", id: "12" })).toBeNull();
    expect(forged({ ...cursor, type: "turn", id: "7" })).toBeNull();
    // Shape-valid but impossible instants.
    expect(forged({ ...cursor, at: "2026-02-30 00:00:00.000000" })).toBeNull();
    expect(forged({ ...cursor, at: "2026-01-01 25:00:00.000000" })).toBeNull();
    expect(forged({ ...cursor, at: "2026-13-01 00:00:00.000000" })).toBeNull();
    expect(forged({ ...cursor, at: "2026-01-01 00:60:00.000000" })).toBeNull();
    // Year zero parses in JS but is not a Postgres timestamp.
    expect(forged({ ...cursor, at: "0000-01-01 00:00:00.000000" })).toBeNull();
    expect(
      forged({ ...cursor, at: "0001-01-01 00:00:00.000000" })
    ).toMatchObject({
      at: "0001-01-01 00:00:00.000000",
    });
  });

  it("does not spend quiet or direct-child page budget on other launch threads", async () => {
    const launch = await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: ARCHIVED_CHILD,
      kind: "launch",
      text: "child",
    });
    const sibling = await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: OTHER,
      kind: "launch",
      text: "sibling",
    });
    const root = await store.insert({
      streamId: A,
      author: agent(A),
      text: "root outcome",
    });
    await stamp(root.id, at(1));
    const own = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      threadId: launch.id,
      replyTo: launch.id,
      text: "own progress",
    });
    await stamp(own.id, at(2));
    for (let i = 0; i < 5; i++) {
      const hidden = await store.insert({
        streamId: A,
        author: agent(OTHER),
        threadId: sibling.id,
        replyTo: sibling.id,
        text: "sibling progress",
      });
      await stamp(hidden.id, at(3 + i));
    }
    await stamp(launch.id, at(0));
    await stamp(sibling.id, at(0));
    const quiet = await composeStreamFeed(store, A, { limit: 1 });
    expect(quiet.entries.map((entry) => entry.id)).toEqual([root.id]);
    const child = await composeStreamFeed(store, A, {
      limit: 1,
      includeLaunchReplies: ARCHIVED_CHILD,
    });
    expect(child.entries.map((entry) => entry.id)).toEqual([own.id]);
    expect(child.entries[0]).toMatchObject({
      launchThread: true,
      launchAgentId: ARCHIVED_CHILD,
    });
    const live = await loadBlockEntry(pool, A, own.id);
    expect(live).toMatchObject({
      launchThread: true,
      launchAgentId: ARCHIVED_CHILD,
    });
  });

  it("lists top-level blocks only, with each thread's reply count and last reply time", async () => {
    const root = await store.insert({
      streamId: A,
      author: agent(A),
      text: "root",
    });
    await stamp(root.id, at(1));
    const r1 = await store.insert({
      streamId: A,
      author: USER,
      toAgentId: A,
      threadId: root.id,
      replyTo: root.id,
      text: "r1",
      delivered: true,
    });
    await stamp(r1.id, at(2));
    const r2 = await store.insert({
      streamId: A,
      author: agent(A),
      threadId: root.id,
      replyTo: r1.id,
      text: "r2",
    });
    await stamp(r2.id, at(4));
    const lone = await store.insert({
      streamId: A,
      author: agent(A),
      text: "lone",
    });
    await stamp(lone.id, at(3));

    const feed = await composeStreamFeed(store, A);
    expect(feed.entries.map((e) => e.id)).toEqual([root.id, lone.id]);
    const [rootEntry, loneEntry] = blockEntries(feed);
    expect(rootEntry.block).toMatchObject({
      replyCount: 2,
      lastReplyAt: at(4).toISOString(),
      // The person first, then the agent: order of first appearance. The
      // agent's reply is unread; the person's own never counts.
      repliers: [{ kind: "user" }, { kind: "agent", agentId: A }],
      unreadReplies: 1,
    });
    expect(loneEntry.block).toMatchObject({
      replyCount: 0,
      lastReplyAt: null,
      repliers: [],
      unreadReplies: 0,
    });
    // Replies are not unread rows of their own in the feed, but they do
    // count toward unread: an agent reply for people is still unread.
    expect(feed.unreadCount).toBe(3);
  });

  it("carries a block's reactions, oldest first, and omits the key when there are none", async () => {
    const b = await store.insert({ streamId: A, author: agent(A), text: "x" });
    const plain = await store.insert({
      streamId: A,
      author: agent(A),
      text: "y",
    });
    const first = await store.insertReaction({
      streamId: A,
      blockId: b.id,
      author: USER,
      emoji: "👍",
      delivered: true,
    });
    await pool.query(
      `UPDATE block_reactions SET created_at = $2 WHERE id = $1`,
      [first!.id, at(1)]
    );
    const second = await store.insertReaction({
      streamId: A,
      blockId: b.id,
      author: agent(A),
      emoji: "🎉",
      delivered: null,
    });
    await pool.query(
      `UPDATE block_reactions SET created_at = $2 WHERE id = $1`,
      [second!.id, at(2)]
    );
    const feed = await composeStreamFeed(store, A);
    const entry = blockEntries(feed).find((e) => e.id === b.id)!;
    expect(entry.block.reactions).toEqual([
      {
        id: first!.id,
        author: { kind: "user" },
        emoji: "👍",
        delivered: true,
        createdAt: at(1).toISOString(),
      },
      {
        id: second!.id,
        author: { kind: "agent", agentId: A },
        emoji: "🎉",
        delivered: null,
        createdAt: at(2).toISOString(),
      },
    ]);
    const plainEntry = blockEntries(feed).find((e) => e.id === plain.id)!;
    expect("reactions" in plainEntry.block).toBe(false);
  });

  it("a turn is a block: the feed lists it with its turn attached, after its prompt", async () => {
    const prompt = await store.insert({
      streamId: A,
      author: USER,
      toAgentId: A,
      text: "Fix the bug",
      delivered: true,
    });
    await stamp(prompt.id, at(1));
    const turnRow = await pool.query<{ id: string }>(
      `INSERT INTO agent_stream_events (agent_id, seq, kind, payload, created_at, updated_at)
       VALUES ($1, 1, 'turn', $2::jsonb, $3, $3) RETURNING id`,
      [
        A,
        JSON.stringify({
          state: "settled",
          stopReason: "end_turn",
          prompt: { source: "chat", chatMessageId: prompt.id },
          endedAt: at(3).toISOString(),
        }),
        at(2),
      ]
    );
    const eventId = Number(turnRow.rows[0]!.id);
    await pool.query(
      `INSERT INTO agent_stream_events (agent_id, seq, kind, payload, created_at, updated_at)
       VALUES ($1, 2, 'tool_call', $2::jsonb, $3, $3)`,
      [
        A,
        JSON.stringify({
          toolKind: "edit",
          title: "edit src/example.ts",
          status: "completed",
          diff: {
            path: "src/example.ts",
            oldText: "before",
            newText: "after",
          },
        }),
        at(3),
      ]
    );
    await pool.query(
      `INSERT INTO agent_stream_events (agent_id, seq, kind, payload, created_at, updated_at)
       VALUES ($1, 3, 'assistant', $2::jsonb, $3, $3)`,
      [A, JSON.stringify({ text: "Fixed it.", streaming: false }), at(3)]
    );
    const answer = await store.insert({
      streamId: A,
      author: agent(A),
      origin: "turn",
      data: { turnEventId: eventId },
      text: "Fixed it.",
    });
    await stamp(answer.id, at(2));
    const feed = await composeStreamFeed(store, A);
    // The prompt is a row of its own; the answer follows it as a block.
    expect(feed.entries.map((e) => e.type)).toEqual(["block", "block"]);
    expect(feed.entries.map((e) => e.id)).toEqual([prompt.id, answer.id]);
    expect(feed.entries[1]!.block).toMatchObject({
      origin: "turn",
      text: "Fixed it.",
      turn: {
        type: "turn",
        agentId: A,
        settled: true,
        result: { text: "Fixed it." },
        prompt: {
          source: "chat",
          chatMessageId: prompt.id,
          text: "Fix the bug",
        },
        trace: { finalResult: "ok" },
      },
    });
    const listedTurn = feed.entries[1]!.block.turn!;
    expect(listedTurn.trace.detailsOmitted).toBe(true);
    expect(listedTurn.trace.steps[0]!.detail).toMatchObject({
      locations: [{ path: "src/example.ts" }],
    });
    expect(listedTurn.trace.steps[0]!.detail.diff).toBeUndefined();
    // The detail route still has the whole diff for an opened activity.
    const fullEntry = await loadBlockEntry(pool, A, answer.id);
    expect(fullEntry?.block.turn).toMatchObject({
      settled: true,
      trace: {
        steps: [{ detail: { diff: { oldText: "before", newText: "after" } } }],
      },
    });
    // Live turns retain their current step detail even in a closed fold.
    const runningBlock = structuredClone(fullEntry!.block);
    runningBlock.turn!.settled = false;
    compactFeedTurnDetails([runningBlock]);
    expect(runningBlock.turn!.trace.steps[0]!.detail.diff).toMatchObject({
      oldText: "before",
      newText: "after",
    });
    expect(await loadBlockEntry(pool, A, prompt.id)).not.toBeNull();
    // A block that names no turn row of the agent's has no turn.
    const stray = await store.insert({
      streamId: A,
      author: agent(A),
      origin: "turn",
      data: { turnEventId: 999999 },
      text: "",
    });
    expect(
      (await loadBlockEntry(pool, A, stray.id))?.block.turn
    ).toBeUndefined();
  });

  describe("attachment dimensions", () => {
    // Nothing records a shape when the block is written: a re-upload
    // replaces a file's bytes under an unchanged URL, so anything frozen at
    // write time can end up describing bytes the post no longer serves. The
    // live file row is the only source, read when the page is composed.
    async function postWithAttachment(fileName: string): Promise<number> {
      const inserted = await pool.query<{ id: number }>(
        `INSERT INTO files (agent_id, file_name, source, size_bytes, created_at, metadata, mime_type)
         VALUES ($1, $2, 'screenshot', 9, $3, '{"width":120,"height":90}'::jsonb, 'image/png')
         RETURNING id`,
        [A, fileName, at(60)]
      );
      const fileId = inserted.rows[0]!.id;
      await store.insert({
        streamId: A,
        author: agent(A),
        text: "Here it is.",
        attachments: [{ type: "file", fileId, fileName, sizeBytes: 9 }],
      });
      return fileId;
    }

    const attachmentOf = async () => {
      const feed = await composeStreamFeed(store, A, { limit: 50 });
      const entry = blockEntries(feed).pop()!;
      return entry.block.attachments[0] as Record<string, unknown>;
    };

    it("fills dimensions in from the live file row", async () => {
      await postWithAttachment("posted.png");
      expect(await attachmentOf()).toMatchObject({ width: 120, height: 90 });
    });

    it("follows the row when the file is replaced with another shape", async () => {
      const fileId = await postWithAttachment("replaced.png");
      await pool.query(
        `UPDATE files SET metadata = '{"width":90,"height":120}'::jsonb WHERE id = $1`,
        [fileId]
      );
      expect(await attachmentOf()).toMatchObject({ width: 90, height: 120 });
    });

    it("leaves them off when the row has no dimensions", async () => {
      const fileId = await postWithAttachment("unreadable-now.png");
      await pool.query(
        `UPDATE files SET metadata = '{}'::jsonb WHERE id = $1`,
        [fileId]
      );
      const attachment = await attachmentOf();
      expect(attachment.width).toBeUndefined();
      expect(attachment.height).toBeUndefined();
    });

    it("overrides a stale pair that somehow reached the blob", async () => {
      const inserted = await pool.query<{ id: number }>(
        `INSERT INTO files (agent_id, file_name, source, size_bytes, created_at, metadata, mime_type)
         VALUES ($1, 'stale.png', 'screenshot', 9, $2, '{"width":90,"height":120}'::jsonb, 'image/png')
         RETURNING id`,
        [A, at(60)]
      );
      await store.insert({
        streamId: A,
        author: agent(A),
        text: "Here it is.",
        attachments: [
          {
            type: "file",
            fileId: inserted.rows[0]!.id,
            fileName: "stale.png",
            sizeBytes: 9,
            width: 1280,
            height: 720,
          },
        ],
      });
      expect(await attachmentOf()).toMatchObject({ width: 90, height: 120 });
    });

    it("strips a stale pair when the row has no dimensions", async () => {
      const inserted = await pool.query<{ id: number }>(
        `INSERT INTO files (agent_id, file_name, source, size_bytes, created_at, mime_type)
         VALUES ($1, 'unmeasured.png', 'screenshot', 9, $2, 'image/png') RETURNING id`,
        [A, at(60)]
      );
      await store.insert({
        streamId: A,
        author: agent(A),
        text: "Here it is.",
        attachments: [
          {
            type: "file",
            fileId: inserted.rows[0]!.id,
            fileName: "unmeasured.png",
            sizeBytes: 9,
            width: 1280,
            height: 720,
          },
        ],
      });
      const attachment = await attachmentOf();
      expect(attachment.width).toBeUndefined();
      expect(attachment.height).toBeUndefined();
    });

    it("leaves non-file attachments untouched", async () => {
      await store.insert({
        streamId: A,
        author: agent(A),
        text: "Here it is.",
        attachments: [
          { type: "link", url: "https://example.com", title: "Example" },
          { type: "pin", pinId: "pin_1" },
        ],
      });
      const feed = await composeStreamFeed(store, A, { limit: 50 });
      expect(blockEntries(feed).pop()!.block.attachments).toEqual([
        { type: "link", url: "https://example.com", title: "Example" },
        { type: "pin", pinId: "pin_1" },
      ]);
    });

    it("leaves them off when the file row is gone", async () => {
      const fileId = await postWithAttachment("deleted.png");
      await pool.query(`DELETE FROM files WHERE id = $1`, [fileId]);
      const attachment = await attachmentOf();
      expect(attachment.width).toBeUndefined();
      expect(attachment.height).toBeUndefined();
    });
  });

  it("returns an empty feed for a stream with nothing", async () => {
    expect(await composeStreamFeed(store, "agt_feed_nobody")).toEqual({
      entries: [],
      hasMore: false,
      nextCursor: null,
      unreadCount: 0,
      openInputs: [],
      threadLinks: [],
      checklists: [],
      agentNames: {},
    });
  });

  it("mirrors user asks from threads with stable IDs, pagination and settled state", async () => {
    const root = await store.insert({
      streamId: A,
      author: agent(A),
      text: "Discussion",
    });
    await stamp(root.id, at(1));
    const asks = [];
    for (const kind of ["question", "form"] as const) {
      const ask = await store.insert({
        streamId: A,
        author: agent(ARCHIVED_CHILD),
        kind,
        threadId: root.id,
        replyTo: root.id,
        text: kind,
        data:
          kind === "question"
            ? { options: [{ label: "Yes" }] }
            : { fields: [{ id: "n", label: "N", type: "text" }] },
        state: {},
      });
      await stamp(ask.id, at(asks.length + 2));
      asks.push(ask);
    }
    const privateAsk = await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: OTHER,
      kind: "question",
      threadId: root.id,
      replyTo: root.id,
      text: "For another agent",
      data: { options: [{ label: "Yes" }] },
      state: {},
    });
    const first = await composeStreamFeed(store, A, { limit: 1 });
    expect(first.entries.map((e) => e.id)).toEqual([asks[1]!.id]);
    expect(first.entries[0]!.block.threadId).toBe(root.id);
    const second = await composeStreamFeed(store, A, {
      limit: 1,
      cursor: decodeFeedCursor(first.nextCursor!),
    });
    expect(second.entries.map((e) => e.id)).toEqual([asks[0]!.id]);
    expect(
      (await composeStreamFeed(store, A)).entries.map((e) => e.id)
    ).not.toContain(privateAsk.id);
    await store.mergeState(asks[0]!.id, {
      answer: { value: "Yes", by: USER, at: "t", blockId: root.id },
    });
    await store.mergeState(asks[1]!.id, {
      cancellation: { by: USER, at: "t" },
    });
    const settled = await composeStreamFeed(store, A);
    expect(settled.entries.map((e) => e.id)).toEqual([
      root.id,
      ...asks.map((a) => a.id),
    ]);
    expect(settled.entries[1]!.block.state).toHaveProperty(
      "answer.value",
      "Yes"
    );
    expect(settled.entries[2]!.block.state).toHaveProperty("cancellation");
    expect(settled.openInputs).toEqual([]);
  });

  it("lists every open ask for people on the first page, threads included", async () => {
    const top = await store.insert({
      streamId: A,
      author: agent(A),
      text: "root",
    });
    await stamp(top.id, at(1));
    // Asked top-level, and asked inside a thread the feed does not list.
    const q1 = await store.insert({
      streamId: A,
      author: agent(A),
      kind: "question",
      text: "Which?",
      data: { options: [{ label: "a" }] },
      state: {},
    });
    await stamp(q1.id, at(2));
    const inThread = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      kind: "form",
      threadId: top.id,
      replyTo: top.id,
      text: "Details",
      data: { fields: [{ id: "n", label: "N", type: "text" }] },
      state: {},
    });
    await stamp(inThread.id, at(3));
    // Answered, addressed to an agent, asked by a person, or another
    // stream's: none is open for people here.
    const answered = await store.insert({
      streamId: A,
      author: agent(A),
      kind: "question",
      text: "Done?",
      data: { options: [{ label: "y" }] },
      state: {
        answer: { value: "y", label: "y", by: USER, at: "t", blockId: top.id },
      },
    });
    await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: OTHER,
      kind: "question",
      text: "Agent?",
      data: { options: [{ label: "y" }] },
      state: {},
      delivered: true,
    });
    await store.insert({
      streamId: OTHER,
      author: agent(OTHER),
      kind: "question",
      text: "Elsewhere?",
      data: { options: [{ label: "y" }] },
      state: {},
    });
    const feed = await composeStreamFeed(store, A);
    expect(feed.openInputs?.map((b) => b.id)).toEqual([q1.id, inThread.id]);
    expect(feed.openInputs?.map((b) => b.id)).not.toContain(answered.id);
    // An archived agent named only by an ask in a thread is still named.
    expect(feed.agentNames?.[ARCHIVED_CHILD]).toBe("Archived child");
    // A later page leaves them to the first.
    const first = await composeStreamFeed(store, A, { limit: 1 });
    expect(first.openInputs).toHaveLength(2);
    const paged = await composeStreamFeed(store, A, {
      limit: 1,
      cursor: decodeFeedCursor(first.nextCursor!),
    });
    expect("openInputs" in paged).toBe(false);
  });

  it("collects only this view's newest agent checklists on the first page, including threads and archived names", async () => {
    const host = await store.insert({
      streamId: A,
      author: USER,
      text: "host",
    });
    const insert = (
      streamId: string,
      author: BlockAuthor,
      threadId: string | null = null
    ) =>
      store.insert({
        streamId,
        author,
        kind: "tasks",
        threadId,
        replyTo: threadId,
        text: "Plan",
        data: { items: [{ id: "one", text: "Build" }] },
      });
    const root = await insert(A, agent(A));
    await stamp(root.id, at(1));
    const child = await insert(A, agent(ARCHIVED_CHILD), host.id);
    await stamp(child.id, at(2));
    const surfaced = await insert(A, agent(ARCHIVED_CHILD));
    await stamp(surfaced.id, at(3));
    await insert(OTHER, agent(OTHER));
    await insert("tsk_separate_conversation", agent(A));
    await insert(A, USER);

    const quiet = await composeStreamFeed(store, A, { limit: 1 });
    expect(quiet.checklists?.map((b) => b.id)).toEqual([surfaced.id, root.id]);
    const full = await composeStreamFeed(store, A, {
      limit: 1,
      includeLaunchReplies: true,
    });
    expect(full.checklists?.map((b) => b.id)).toEqual([
      surfaced.id,
      child.id,
      root.id,
    ]);
    expect(full.agentNames?.[ARCHIVED_CHILD]).toBe("Archived child");
    expect(full.hasMore).toBe(true);
    const older = await composeStreamFeed(store, A, {
      cursor: decodeFeedCursor(full.nextCursor!),
    });
    expect(older.checklists).toBeUndefined();
    const direct = await composeStreamFeed(store, A, {
      includeLaunchReplies: ARCHIVED_CHILD,
    });
    expect(direct.checklists?.map((b) => b.id)).toEqual([
      surfaced.id,
      child.id,
    ]);
    expect(await loadBlockEntry(pool, A, child.id)).toMatchObject({
      block: { id: child.id, threadId: host.id },
    });
    await store.mergeState(child.id, { items: { one: "now" } });
    expect(
      (
        await composeStreamFeed(store, A, {
          includeLaunchReplies: ARCHIVED_CHILD,
        })
      ).checklists?.find((b) => b.id === child.id)?.state
    ).toEqual({ items: { one: "now" } });
    await store.mergeState(child.id, { items: { one: "done" } });
    const refreshed = await composeStreamFeed(store, A, {
      includeLaunchReplies: ARCHIVED_CHILD,
    });
    expect(refreshed.checklists?.find((b) => b.id === child.id)?.state).toEqual(
      { items: { one: "done" } }
    );
    // Listing progress does not mark it read or remove all-done history.
    expect(
      refreshed.checklists?.find((b) => b.id === child.id)?.readAt
    ).toBeNull();
  });

  it("filters hidden checklists before applying the shared 12-list history bound", async () => {
    const host = await store.insert({
      streamId: A,
      author: USER,
      text: "host",
    });
    const own = await store.insert({
      streamId: A,
      author: agent(A),
      kind: "tasks",
      data: { items: [] },
    });
    await stamp(own.id, at(0));
    for (let i = 1; i <= 14; i++) {
      const b = await store.insert({
        streamId: A,
        author: agent(ARCHIVED_CHILD),
        kind: "tasks",
        threadId: host.id,
        replyTo: host.id,
        data: { items: [] },
      });
      await stamp(b.id, at(i));
    }
    expect(
      (await composeStreamFeed(store, A)).checklists?.map((b) => b.id)
    ).toEqual([own.id]);
    const full = await composeStreamFeed(store, A, {
      includeLaunchReplies: true,
    });
    expect(full.checklists).toHaveLength(12);
    expect(full.checklists?.map((b) => b.createdAt)).toEqual(
      Array.from({ length: 12 }, (_, i) => at(14 - i).toISOString())
    );
  });

  it("lists resources across direct and thread posts on the first page", async () => {
    const top = await store.insert({ streamId: A, author: USER, text: "Hi" });
    const pr = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      threadId: top.id,
      replyTo: top.id,
      text: "PR up",
      attachments: [{ type: "pr", url: "https://github.com/o/r/pull/1" }],
    });
    await stamp(pr.id, at(1));
    const card = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      kind: "link",
      threadId: top.id,
      replyTo: top.id,
      data: { url: "https://github.com/o/r/pull/2" },
    });
    await stamp(card.id, at(2));
    // No link, or top-level (the feed lists it): not a thread link.
    await store.insert({
      streamId: A,
      author: agent(A),
      threadId: top.id,
      replyTo: top.id,
      text: "Plain",
    });
    await store.insert({
      streamId: A,
      author: agent(A),
      text: "Top",
      attachments: [{ type: "link", url: "https://example.com/top" }],
    });
    const feed = await composeStreamFeed(store, A, {
      includeLaunchReplies: true,
    });
    expect(feed.threadLinks?.map((b) => b.id)).toEqual([card.id, pr.id]);
    expect(feed.agentNames?.[ARCHIVED_CHILD]).toBe("Archived child");
  });

  it("filters direct and threaded resources before limits, preserving stream and child-author scope", async () => {
    const host = await store.insert({
      streamId: A,
      author: USER,
      text: "host",
    });
    const previews = new PreviewStore(pool);
    const open = await previews.upsertOpen({
      agentId: A,
      runnerId: "rnr_local",
      host: "127.0.0.1",
      port: 4321,
      path: "/",
      title: "Web preview",
    });
    const shut = await previews.upsertOpen({
      agentId: A,
      runnerId: "rnr_local",
      host: "127.0.0.1",
      port: 4322,
      path: "/",
      title: "Closed preview",
    });
    await previews.close({ id: shut.record.id });
    const direct = await store.insert({
      streamId: A,
      author: agent(A),
      attachments: [previewSnapshot(open.record)],
    });
    await stamp(direct.id, at(1));
    // Neither a closed preview nor a legacy URL-only row is a resource, so
    // a burst of them can never consume the bound.
    for (let i = 0; i < 25; i++) {
      await store.insert({
        streamId: A,
        author: agent(A),
        attachments: [previewSnapshot(shut.record)],
      });
      await store.insert({
        streamId: A,
        author: agent(A),
        attachments: [
          {
            type: "preview",
            url: `http://192.168.1.2:${6000 + i}`,
            title: "Legacy",
          } as never,
        ],
      });
    }
    const threaded = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      threadId: host.id,
      replyTo: host.id,
      attachments: [{ type: "pr", url: "https://github.com/o/r/pull/1" }],
    });
    await stamp(threaded.id, at(2));
    // Recipient routing within this shared stream never restricted resource visibility.
    const directed = await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: OTHER,
      attachments: [{ type: "pr", url: "https://github.com/o/r/pull/2" }],
    });
    await stamp(directed.id, at(3));
    await store.insert({
      streamId: OTHER,
      author: agent(OTHER),
      attachments: [{ type: "pr", url: "https://github.com/o/r/pull/999" }],
    });
    for (let i = 0; i < 25; i++) {
      for (const threadId of [null, host.id])
        await store.insert({
          streamId: A,
          author: agent(A),
          threadId,
          replyTo: threadId,
          attachments: [
            { type: "link", url: `http://192.168.1.2:${5000 + i}` },
          ],
        });
    }
    const quiet = await composeStreamFeed(store, A, { limit: 1 });
    expect(quiet.entries).toHaveLength(1);
    expect(quiet.threadLinks?.map((b) => b.id)).toEqual([
      directed.id,
      threaded.id,
      direct.id,
    ]);
    const full = await composeStreamFeed(store, A, {
      limit: 1,
      includeLaunchReplies: true,
    });
    expect(full.threadLinks?.map((b) => b.id)).toEqual(
      quiet.threadLinks?.map((b) => b.id)
    );
    const child = await composeStreamFeed(store, A, {
      limit: 1,
      includeLaunchReplies: ARCHIVED_CHILD,
    });
    expect(child.threadLinks?.map((b) => b.id)).toEqual([threaded.id]);
    // Replacement attachments remove the old type in the next first-page snapshot.
    await store.update(direct.id, {
      attachments: [{ type: "link", url: "https://example.com/doc" }],
    });
    expect(
      (await composeStreamFeed(store, A, { limit: 1 })).threadLinks?.map(
        (b) => b.id
      )
    ).toEqual([directed.id, threaded.id]);
    // More recent resources from siblings cannot consume a child's resource bound.
    for (let i = 0; i < 25; i++)
      await store.insert({
        streamId: A,
        author: agent(A),
        attachments: [
          { type: "pr", url: `https://github.com/o/r/pull/${10 + i}` },
        ],
      });
    expect((await composeStreamFeed(store, A)).threadLinks).toHaveLength(20);
    expect(
      (
        await composeStreamFeed(store, A, {
          includeLaunchReplies: ARCHIVED_CHILD,
        })
      ).threadLinks?.map((b) => b.id)
    ).toEqual([threaded.id]);
  });

  it("attaches the blocks a block shows, recursively, and counts none of them as replies", async () => {
    const card = await store.insert({
      streamId: A,
      author: USER,
      toAgentId: ARCHIVED_CHILD,
      kind: "launch",
      text: "Review it",
      state: {},
      delivered: true,
    });
    const review = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      toAgentId: A,
      kind: "review",
      threadId: card.id,
      replyTo: card.id,
      data: { summary: "s" },
      state: { blocks: [] },
      delivered: true,
    });
    await store.appendShown(card.id, review.id);
    const findings = [];
    for (const title of ["one", "two"]) {
      const f = await store.insert({
        streamId: A,
        author: agent(ARCHIVED_CHILD),
        toAgentId: A,
        kind: "finding",
        threadId: review.id,
        replyTo: review.id,
        data: { severity: "minor", title, body: "b" },
        state: { status: "open", by: USER, at: "t" },
        delivered: true,
      });
      await store.appendShown(review.id, f.id);
      findings.push(f);
    }
    // A plain reply on the card, and a comment on the first finding.
    const onCard = await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      threadId: card.id,
      replyTo: card.id,
      text: "Starting.",
    });
    await store.insert({
      streamId: A,
      author: USER,
      toAgentId: ARCHIVED_CHILD,
      threadId: findings[0]!.id,
      replyTo: findings[0]!.id,
      text: "Why?",
      delivered: true,
    });
    const feed = await composeStreamFeed(store, A);
    const listed = blockEntries(feed);
    expect(listed.map((e) => e.id)).toEqual([card.id]);
    const expanded = await composeStreamFeed(store, A, {
      includeLaunchReplies: true,
    });
    expect(blockEntries(expanded).map((e) => e.id)).toContain(onCard.id);
    const read = listed[0]!.block;
    // The card counts its reply, not the review it shows.
    expect(read.replyCount).toBe(1);
    expect(read.lastReplyAt).toBe(onCard.createdAt);
    expect(read.blocks?.map((b) => b.id)).toEqual([review.id]);
    const shownReview = read.blocks![0]!;
    expect(shownReview.replyCount ?? 0).toBe(0);
    expect(shownReview.blocks?.map((b) => b.id)).toEqual(
      findings.map((f) => f.id)
    );
    expect(shownReview.blocks![0]!.replyCount).toBe(1);
    expect(shownReview.blocks![1]!.replyCount ?? 0).toBe(0);
    // A single read by id arrives the same way.
    const single = await loadBlockEntry(pool, A, card.id);
    expect(single?.block.blocks?.[0]?.blocks?.map((b) => b.id)).toEqual(
      findings.map((f) => f.id)
    );
    // A shown block read on its own is published as itself, with its thread.
    expect(await loadBlockEntry(pool, A, findings[0]!.id)).toMatchObject({
      id: findings[0]!.id,
      block: { threadId: review.id, replyCount: 1 },
    });
  });

  it("names every agent on the page, an archived one included", async () => {
    // The archived child posted to its parent, and was sent a post.
    await store.insert({
      streamId: A,
      author: agent(ARCHIVED_CHILD),
      text: "done; archiving myself",
    });
    await store.insert({
      streamId: A,
      author: agent(A),
      toAgentId: ARCHIVED_CHILD,
      text: "thanks",
      delivered: true,
    });
    const feed = await composeStreamFeed(store, A);
    expect(feed.agentNames).toEqual({
      [A]: "Feed A",
      [ARCHIVED_CHILD]: "Archived child",
    });
  });

  it("clamps the limit to the documented range", () => {
    expect(clampFeedLimit(undefined)).toBe(200);
    expect(clampFeedLimit(Number.NaN)).toBe(200);
    expect(clampFeedLimit(0)).toBe(1);
    expect(clampFeedLimit(9999)).toBe(500);
    expect(clampFeedLimit(42.7)).toBe(42);
  });
});

describe("feed entries as events carry them", () => {
  it("reads one block back exactly as the feed lists it", async () => {
    const { m1, m2 } = await seedAll();
    const feed = await composeStreamFeed(store, A);
    const listed = (id: string) =>
      feed.entries.find((entry) => entry.type === "block" && entry.id === id);
    expect(await loadBlockEntry(pool, A, m1.id)).toEqual(listed(m1.id));
    expect(await loadBlockEntry(pool, A, m2.id)).toEqual(listed(m2.id));
    // Another stream does not hold it; nor does a stream hold nothing.
    expect(await loadBlockEntry(pool, OTHER, m1.id)).toBeNull();
    expect(
      await loadBlockEntry(pool, A, "00000000-0000-4000-8000-000000000000")
    ).toBeNull();
  });

  it("loads a reply as itself, and its root with the count the reply changed", async () => {
    const root = await store.insert({
      streamId: A,
      author: agent(A),
      text: "root",
    });
    const reply = await store.insert({
      streamId: A,
      author: USER,
      toAgentId: A,
      threadId: root.id,
      replyTo: root.id,
      text: "reply",
    });
    // A reply loads as itself (the client files it into its thread); the
    // root, loaded on its own, carries the count the reply changed.
    const entry = await loadBlockEntry(pool, A, reply.id);
    expect(entry).toMatchObject({
      type: "block",
      id: reply.id,
      block: { id: reply.id, threadId: root.id, replyTo: root.id },
    });
    expect(await loadBlockEntry(pool, A, root.id)).toMatchObject({
      id: root.id,
      block: { id: root.id, replyCount: 1, lastReplyAt: reply.createdAt },
    });
    // A reply on another stream resolves to nothing here.
    expect(await loadBlockEntry(pool, OTHER, reply.id)).toBeNull();
  });
});
