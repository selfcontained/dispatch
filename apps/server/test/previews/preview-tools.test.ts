import "../setup-runner-identity.js";
import type { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BlockStore } from "../../src/chat/store.js";
import { PreviewService } from "../../src/previews/service.js";
import { PreviewStore } from "../../src/previews/store.js";
import { registerPreviewTools } from "../../src/shared/mcp/preview-tools.js";
import { COMPACT_TOOL_DESCRIPTIONS } from "../../src/shared/mcp/compact-tools.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "../db/setup.js";

let pool: Pool;
const A = "agt_tools_a";
const B = "agt_tools_b";

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
});
afterAll(async () => {
  await teardownTestDb();
});
beforeEach(async () => {
  await pool.query("DELETE FROM previews");
  await pool.query("DELETE FROM blocks");
});

type Tool = {
  name: string;
  config: {
    description: string;
    inputSchema: { safeParse(v: unknown): { success: boolean } };
  };
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ text: string }>;
  }>;
};

function harness() {
  const store = new PreviewStore(pool);
  const blocks = new BlockStore(pool);
  const events: unknown[] = [];
  const posts: Array<{ agentId: string; previewId: string }> = [];
  let failNextPost = false;
  const republished: string[] = [];
  const service = new PreviewService({
    store,
    proxy: null,
    getAgent: async (id) => ({ id, status: "running" }),
    runnerIdFor: async () => "rnr_local",
    publishUiEvent: (event) => events.push(event),
  });
  service.attachStreams({
    // Stores a real block so snapshots can be refreshed in place.
    post: async (agentId, input) => {
      const previewId = input.attachments[0]!.previewId;
      const attachment = await service.resolveAttachment(agentId, previewId);
      const block = await blocks.insert({
        streamId: agentId,
        author: { kind: "agent", agentId },
        attachments: [attachment],
      });
      posts.push({ agentId, previewId });
      if (failNextPost) {
        failNextPost = false;
        await pool.query("DELETE FROM blocks WHERE id = $1", [block.id]);
        throw new Error("post failed");
      }
      return block;
    },
    republishBlocks: async (touched) => {
      republished.push(...touched.map((b) => b.id));
    },
  });
  const tools = new Map<string, Tool>();
  const server = {
    registerTool: (
      name: string,
      config: Tool["config"],
      handler: Tool["handler"]
    ) => tools.set(name, { name, config, handler }),
  };
  const register = (agentId: string) => {
    tools.clear();
    registerPreviewTools(
      server as never,
      new Set(["open_preview", "close_preview"]),
      { agentId, previews: service }
    );
    return tools;
  };
  return {
    service,
    store,
    blocks,
    events,
    posts,
    republished,
    register,
    failNextPost: () => {
      failNextPost = true;
    },
  };
}

describe("open_preview / close_preview", () => {
  it("opens, posts once per requestId and returns the Dispatch open URL", async () => {
    const h = harness();
    const tools = h.register(A);
    const open = tools.get("open_preview")!;
    const first = await open.handler({
      port: 5173,
      title: " Docs ",
      path: "/guide",
    });
    expect(first.isError).toBeUndefined();
    const result = first.structuredContent!;
    expect(result).toMatchObject({
      title: "Docs",
      port: 5173,
      path: "/guide",
      openUrl: `/api/v1/previews/${result.previewId}/open`,
      posted: true,
    });
    expect(String(result.openUrl)).not.toContain("localhost");
    expect(h.posts).toHaveLength(1);
    // Same target, default request: no second post, same id.
    const again = await open.handler({ port: 5173, title: "Docs v2" });
    expect(again.structuredContent!.previewId).toBe(result.previewId);
    expect(again.structuredContent!.postId).toBe(result.postId);
    // The reuse is visible to the agent: no new card appeared.
    expect(again.structuredContent!.posted).toBe(false);
    expect(h.posts).toHaveLength(1);
    // A new requestId posts a fresh card.
    const fresh = await open.handler({
      port: 5173,
      title: "Docs v2",
      requestId: "r2",
    });
    expect(fresh.structuredContent!.posted).toBe(true);
    expect(h.posts).toHaveLength(2);
    // Retrying r2 never posts again.
    const retry = await open.handler({
      port: 5173,
      title: "Docs v2",
      requestId: "r2",
    });
    expect(retry.structuredContent!.posted).toBe(false);
    expect(h.posts).toHaveLength(2);
    expect(h.events.at(-1)).toMatchObject({
      type: "preview.updated",
      preview: { id: result.previewId, title: "Docs v2" },
    });
  });

  it("retries after a failed auto-post without duplicating", async () => {
    const h = harness();
    const open = h.register(A).get("open_preview")!;
    h.failNextPost();
    const failed = await open.handler({
      port: 3000,
      title: "App",
      requestId: "k",
    });
    expect(failed.isError).toBe(true);
    const retried = await open.handler({
      port: 3000,
      title: "App",
      requestId: "k",
    });
    expect(retried.isError).toBeUndefined();
    await open.handler({ port: 3000, title: "App", requestId: "k" });
    const { rows } = await pool.query("SELECT id FROM blocks");
    expect(rows).toHaveLength(1);
  });

  it("updates title/path in place with postToStream: false", async () => {
    const h = harness();
    const open = h.register(A).get("open_preview")!;
    const first = (await open.handler({ port: 8080, title: "Old", path: "/" }))
      .structuredContent!;
    const draft = await open.handler({
      port: 8080,
      title: "New",
      path: "/new",
      postToStream: false,
    });
    expect(draft.structuredContent!.previewId).toBe(first.previewId);
    expect(draft.structuredContent!.postId).toBeUndefined();
    expect(h.posts).toHaveLength(1);
    const card = await h.blocks.getById(String(first.postId));
    expect(card?.attachments[0]).toMatchObject({
      previewId: first.previewId,
      title: "New",
      path: "/new",
    });
    expect(h.republished).toContain(first.postId);
    // A draft never counts as the agent's current preview.
    const unposted = (
      await open.handler({ port: 9090, title: "Draft", postToStream: false })
    ).structuredContent!;
    expect((await h.service.currentForAgent(A))?.id).toBe(first.previewId);
    expect(unposted.previewId).not.toBe(first.previewId);
  });

  it("validates inputs and accepts any host the runner can reach", async () => {
    const open = harness().register(A).get("open_preview")!;
    for (const host of ["192.168.1.2", "0.0.0.0", "dev.internal"])
      expect(
        (await open.handler({ port: 5173, title: host, host })).isError,
        host
      ).toBeFalsy();
    for (const bad of [
      { port: 5173, title: "x", host: "http://dev.internal" },
      { port: 5173, title: "x", host: "dev.internal:5173" },
      { port: 5173, title: "x", path: "//evil.test" },
      { port: 5173, title: "   " },
    ])
      expect((await open.handler(bad)).isError, JSON.stringify(bad)).toBe(true);
    expect(
      open.config.inputSchema.safeParse({ port: 0, title: "x" }).success
    ).toBe(false);
    expect(
      open.config.inputSchema.safeParse({ port: 1, title: "x", url: "y" })
        .success
    ).toBe(false);
  });

  it("closes only the caller's own preview and reopens with a fresh id", async () => {
    const h = harness();
    const mine = h.register(A);
    const opened = (
      await mine.get("open_preview")!.handler({ port: 4000, title: "A" })
    ).structuredContent!;
    const theirs = h.register(B);
    const denied = await theirs.get("close_preview")!.handler({
      previewId: opened.previewId,
    });
    expect(denied.isError).toBe(true);
    const ownTools = h.register(A);
    const closed = await ownTools.get("close_preview")!.handler({
      previewId: opened.previewId,
    });
    expect(closed.structuredContent).toEqual({
      previewId: opened.previewId,
      status: "closed",
    });
    expect(h.events).toContainEqual({
      type: "preview.closed",
      previewId: opened.previewId,
      agentId: A,
    });
    // Its card now reads closed.
    const card = await h.blocks.getById(String(opened.postId));
    expect(card?.attachments[0]).toMatchObject({ status: "closed" });
    const reopened = (
      await ownTools.get("open_preview")!.handler({ port: 4000, title: "A" })
    ).structuredContent!;
    expect(reopened.previewId).not.toBe(opened.previewId);
  });

  it("has compact descriptions", () => {
    expect(COMPACT_TOOL_DESCRIPTIONS.open_preview).toBeTruthy();
    expect(COMPACT_TOOL_DESCRIPTIONS.close_preview).toBeTruthy();
    vi.fn();
  });
});
