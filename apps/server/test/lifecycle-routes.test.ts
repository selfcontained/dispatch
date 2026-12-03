import { beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCK_TEXT_MAX_CHARS } from "@dispatch/shared";
import { AgentManager } from "./helpers/agent-manager.js";
import { StreamService } from "../src/chat/service.js";
import { WorkspaceError } from "../../../packages/runner/src/workload/files/workspace-view.js";

import { useInjectApp } from "./helpers/inject-app.js";

const ctx = useInjectApp();

async function authedInject(
  method: string,
  url: string,
  payload?: unknown
): Promise<ReturnType<typeof ctx.app.inject>> {
  const cookie = await ctx.sessionCookie();
  const headers: Record<string, string> = { cookie };
  if (payload !== undefined) {
    headers["content-type"] = "application/json";
  }
  return ctx.app.inject({
    method: method as "GET" | "POST" | "PATCH" | "DELETE",
    url,
    headers,
    ...(payload !== undefined ? { payload } : {}),
  });
}

async function createAgent(
  overrides: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const res = await authedInject("POST", "/api/v1/agents", {
    cwd: "/tmp",
    useWorktree: false,
    ...overrides,
  });
  expect(res.statusCode).toBe(201);
  const agent = res.json().agent;
  await ctx.awaitLaunched(agent.id);
  return agent;
}

beforeEach(async () => {
  await ctx.pool.query("DELETE FROM agents");
});

it.each([
  ["diff-stats?includeUncommitted=false", "Failed to compute diff."],
  ["diff", "Failed to compute diff."],
  ["diff/file?path=changed.txt", "Failed to compute file diff."],
  ["diff/image?path=changed.png", "Failed to read image."],
])("returns the pinned main error from %s", async (route, error) => {
  const agent = await createAgent();
  const read = vi
    .spyOn(AgentManager.prototype, "viewCheckout")
    .mockRejectedValueOnce(new Error("fixture failure"));
  try {
    const response = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/${route}`
    );
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error });
  } finally {
    read.mockRestore();
  }
});

it.each([404, 413])(
  "preserves a typed %s from a diff image read",
  async (status) => {
    const agent = await createAgent();
    const error = "Image not available.";
    const read = vi
      .spyOn(AgentManager.prototype, "viewCheckout")
      .mockRejectedValueOnce(new WorkspaceError(error, status));
    try {
      const response = await authedInject(
        "GET",
        `/api/v1/agents/${agent.id}/diff/image?path=changed.png`
      );
      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({ error });
    } finally {
      read.mockRestore();
    }
  }
);

describe("GET /api/v1/agents/:id/identity", () => {
  it("roots a surviving tree at its first ancestor whose parent was purged, and leaves cycles unseated", async () => {
    await ctx.pool
      .query(`INSERT INTO agents (id, name, cwd, status, parent_agent_id, created_at) VALUES
      ('orphan', 'Orphan', '/tmp', 'stopped', 'purged', '2026-01-02'),
      ('survivor', 'Survivor', '/tmp', 'stopped', 'orphan', '2026-01-01'),
      ('cycle-a', 'A', '/tmp', 'stopped', 'cycle-b', '2026-01-01'),
      ('cycle-b', 'B', '/tmp', 'stopped', 'cycle-a', '2026-01-02')`);
    expect(
      (await authedInject("GET", "/api/v1/agents/orphan/identity")).json().agent
    ).toMatchObject({ rootId: "orphan", seat: 1 });
    expect(
      (await authedInject("GET", "/api/v1/agents/survivor/identity")).json()
        .agent
    ).toMatchObject({ rootId: "orphan", seat: 2 });
    expect(
      (await authedInject("GET", "/api/v1/agents/cycle-a/identity")).json()
        .agent
    ).toMatchObject({ rootId: null, seat: null });
  });
  it("returns only the requested archived identity with its original lineage seat", async () => {
    await ctx.pool
      .query(`INSERT INTO agents (id, name, cwd, status, parent_agent_id, deleted_at, model, persona, created_at)
      VALUES ('identity-root', 'Root', '/tmp', 'stopped', NULL, NULL, NULL, NULL, '2026-01-01'),
      ('identity-archived', 'Archived reviewer', '/tmp', 'stopped', 'identity-root', NOW(), 'test-model', 'reviewer', '2026-01-02'),
      ('identity-live', 'Later child', '/tmp', 'stopped', 'identity-root', NULL, NULL, NULL, '2026-01-03'),
      ('identity-unrelated', 'Unrelated archive', '/tmp', 'stopped', NULL, NOW(), NULL, NULL, '2026-01-01')`);
    const res = await authedInject(
      "GET",
      "/api/v1/agents/identity-archived/identity"
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      agent: {
        id: "identity-archived",
        name: "Archived reviewer",
        type: "codex",
        model: "test-model",
        persona: "reviewer",
        parentAgentId: "identity-root",
        createdAt: "2026-01-02T00:00:00.000Z",
        seat: 2,
        rootId: "identity-root",
        projectId: null,
        archived: true,
      },
    });
    const later = await authedInject(
      "GET",
      "/api/v1/agents/identity-live/identity"
    );
    expect(later.json().agent).toMatchObject({
      seat: 3,
      projectId: null,
      archived: false,
    });
    expect(
      (await authedInject("GET", "/api/v1/agents/missing/identity")).statusCode
    ).toBe(404);
  });
  it("returns authoritative project membership for archived agents and project moves to All projects", async () => {
    await ctx.pool.query(
      `INSERT INTO projects (id, name, repo_root) VALUES ('identity-project', 'Identity project', '/identity-project') ON CONFLICT (id) DO NOTHING`
    );
    await ctx.pool
      .query(`INSERT INTO agents (id, name, cwd, status, project_id, deleted_at) VALUES
      ('identity-project-archive', 'Archived member', '/tmp', 'stopped', 'identity-project', NOW()),
      ('identity-project-live', 'Live member', '/tmp', 'stopped', 'identity-project', NULL)`);
    const archived = await authedInject(
      "GET",
      "/api/v1/agents/identity-project-archive/identity"
    );
    expect(archived.json().agent).toMatchObject({
      projectId: "identity-project",
      archived: true,
    });
    const live = await authedInject(
      "GET",
      "/api/v1/agents/identity-project-live/identity"
    );
    expect(live.json().agent).toMatchObject({
      projectId: "identity-project",
      archived: false,
    });
    const moved = await authedInject(
      "PATCH",
      "/api/v1/agents/identity-project-live/project",
      { projectId: null }
    );
    expect(moved.statusCode).toBe(200);
    const projectless = await authedInject(
      "GET",
      "/api/v1/agents/identity-project-live/identity"
    );
    expect(projectless.json().agent).toMatchObject({
      projectId: null,
      archived: false,
    });
    const liveList = (await authedInject("GET", "/api/v1/agents")).json()
      .agents;
    expect(
      liveList.some(
        (agent: { id: string }) => agent.id === "identity-project-archive"
      )
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/diff-stats
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id/diff-stats", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "GET",
      "/api/v1/agents/nonexistent/diff-stats"
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/i);
  });

  it("returns diffStats for a valid agent", async () => {
    const agent = await createAgent({ name: "diff-stats-test" });
    const res = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/diff-stats`
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty("diffStats");
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/diff
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id/diff", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject("GET", "/api/v1/agents/nonexistent/diff");
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/i);
  });

  it("returns empty files when agent has no git-backed worktree", async () => {
    const agent = await createAgent({ name: "no-worktree" });
    const res = await authedInject("GET", `/api/v1/agents/${agent.id}/diff`);
    expect(res.statusCode).toBe(200);
    expect(res.json().files).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/diff/file
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id/diff/file", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "GET",
      "/api/v1/agents/nonexistent/diff/file?path=foo.ts"
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/i);
  });

  it("returns 400 when path query param is missing", async () => {
    const agent = await createAgent({ name: "missing-path" });
    const res = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/diff/file`
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/path query parameter required/i);
  });

  it("rejects path traversal with 400", async () => {
    const agent = await createAgent({ name: "traversal-test" });
    const res = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/diff/file?path=../../etc/passwd`
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/invalid file path/i);
  });

  it("returns 404 when file not found in diff", async () => {
    const agent = await createAgent({ name: "no-wt-file" });
    const res = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/diff/file?path=src/foo.ts`
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/file not found in diff/i);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/diff/comment
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/diff/comment", () => {
  it.each([
    { startLine: 1, endLine: 1, code: "const first = 1;", label: "Line 1" },
    {
      startLine: 1,
      endLine: 3,
      code: "const first = 1;\n\nconst last = 3;",
      label: "Lines 1-3",
    },
    { startLine: 8, endLine: 8, code: null, label: "Line 8" },
    { startLine: 2, endLine: 2, code: null, label: "Blank line 2" },
    {
      startLine: 1,
      endLine: 1,
      source: "x".repeat(BLOCK_TEXT_MAX_CHARS),
      code: "x".repeat(BLOCK_TEXT_MAX_CHARS),
      label: "Line 1 at the size limit",
    },
    {
      startLine: 1,
      endLine: 1,
      source: "x".repeat(BLOCK_TEXT_MAX_CHARS + 1),
      code:
        "x".repeat(BLOCK_TEXT_MAX_CHARS - "\n… (truncated)".length) +
        "\n… (truncated)",
      label: "Line 1 over the size limit",
    },
  ])("posts selected code as an attachment ($label)", async (selection) => {
    const agent = await createAgent({ name: "snippet-comment" });
    // The file diff is read where the session's checkout is bound (the local
    // runner child), so the read is stubbed at the manager, not in Git.
    const diff = vi
      .spyOn(AgentManager.prototype, "viewCheckout")
      .mockResolvedValue({
        path: "example.ts",
        status: "modified",
        added: 2,
        deleted: 1,
        diff: [
          "diff --git a/example.ts b/example.ts",
          "--- a/example.ts",
          "+++ b/example.ts",
          "@@ -1,3 +1,3 @@",
          "-const first = 0;",
          `+${selection.source ?? "const first = 1;"}`,
          " ",
          " const last = 3;",
        ].join("\n"),
      });
    // Persist normally while using the isolated test runtime's inert agent.
    const sendUserPost = StreamService.prototype.sendUserPost;
    const send = vi
      .spyOn(StreamService.prototype, "sendUserPost")
      .mockImplementation(function (streamId, input) {
        return sendUserPost.call(this, streamId, {
          ...input,
          allowInert: true,
        });
      });
    try {
      const res = await authedInject(
        "POST",
        `/api/v1/agents/${agent.id}/diff/comment`,
        {
          filePath: "example.ts",
          startLine: selection.startLine,
          endLine: selection.endLine,
          comment: "  Please explain this.  ",
        }
      );
      expect(res.statusCode).toBe(200);
      const location = `example.ts · ${selection.startLine === selection.endLine ? `Line ${selection.startLine}` : `Lines ${selection.startLine}-${selection.endLine}`}`;
      expect(res.json().block.text).toBe(
        selection.code === null
          ? `${location}\n\nPlease explain this.`
          : "Please explain this."
      );
      expect(res.json().block.attachments).toEqual(
        selection.code === null
          ? []
          : [
              {
                type: "code",
                path: location,
                code: selection.code,
              },
            ]
      );
      expect(send).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ to: agent.id, allowInert: false })
      );
    } finally {
      diff.mockRestore();
      send.mockRestore();
    }
  });

  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "POST",
      "/api/v1/agents/nonexistent/diff/comment",
      { filePath: "foo.ts", startLine: 1, endLine: 5, comment: "looks good" }
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/i);
  });

  it("returns 400 when body is empty", async () => {
    const agent = await createAgent({ name: "empty-body" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      {}
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/filePath.*startLine.*endLine.*comment/i);
  });

  it("returns 400 when filePath is missing", async () => {
    const agent = await createAgent({ name: "no-filepath" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { startLine: 1, endLine: 5, comment: "hello" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/filePath.*startLine.*endLine.*comment/i);
  });

  it("returns 400 when startLine is not a number", async () => {
    const agent = await createAgent({ name: "bad-start" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: "abc", endLine: 5, comment: "hello" }
    );
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 when comment is empty/whitespace", async () => {
    const agent = await createAgent({ name: "empty-comment" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: 1, endLine: 5, comment: "   " }
    );
    expect(res.statusCode).toBe(400);
  });

  it("rejects path traversal in filePath", async () => {
    const agent = await createAgent({ name: "traversal-comment" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      {
        filePath: "../../etc/passwd",
        startLine: 1,
        endLine: 1,
        comment: "bad",
      }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/invalid file path/i);
  });

  it("rejects startLine < 1", async () => {
    const agent = await createAgent({ name: "bad-start-line" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: 0, endLine: 5, comment: "hello" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/invalid line range/i);
  });

  it("rejects endLine < startLine", async () => {
    const agent = await createAgent({ name: "reversed-range" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: 10, endLine: 5, comment: "hello" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/invalid line range/i);
  });

  it("rejects non-integer line numbers", async () => {
    const agent = await createAgent({ name: "float-lines" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: 1.5, endLine: 5, comment: "hello" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/invalid line range/i);
  });

  it("rejects line range > 500", async () => {
    const agent = await createAgent({ name: "huge-range" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: 1, endLine: 502, comment: "hello" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/line range too large/i);
  });

  it("rejects comment > 10000 chars", async () => {
    const agent = await createAgent({ name: "long-comment" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      {
        filePath: "foo.ts",
        startLine: 1,
        endLine: 1,
        comment: "x".repeat(10_001),
      }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/comment too long/i);
  });

  it("returns 404 when diff unavailable for agent", async () => {
    const agent = await createAgent({ name: "no-wt-comment" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/diff/comment`,
      { filePath: "foo.ts", startLine: 1, endLine: 1, comment: "hello" }
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/file not found in diff/i);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/agents/:id/name
// ---------------------------------------------------------------------------
describe("PATCH /api/v1/agents/:id/name", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject("PATCH", "/api/v1/agents/nonexistent/name", {
      name: "new-name",
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 400 when name is missing", async () => {
    const agent = await createAgent({ name: "rename-test" });
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/name`,
      {}
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/name must be a non-empty string/i);
  });

  it("returns 400 when name is whitespace-only", async () => {
    const agent = await createAgent({ name: "rename-test" });
    const res = await authedInject("PATCH", `/api/v1/agents/${agent.id}/name`, {
      name: "   ",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/name must be a non-empty string/i);
  });

  it("returns 400 when name exceeds 120 characters", async () => {
    const agent = await createAgent({ name: "rename-test" });
    const res = await authedInject("PATCH", `/api/v1/agents/${agent.id}/name`, {
      name: "a".repeat(121),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/120 characters or fewer/i);
  });

  it("renames the agent and returns updated record", async () => {
    const agent = await createAgent({ name: "old-name" });
    const res = await authedInject("PATCH", `/api/v1/agents/${agent.id}/name`, {
      name: "shiny-new-name",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agent.name).toBe("shiny-new-name");
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/prompt-rename
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/prompt-rename", () => {
  it("returns a visible queued post before the busy agent accepts it", async () => {
    const agent = await createAgent();
    let rejectDelivery!: (error: Error) => void;
    const accepted = new Promise<void>((_resolve, reject) => {
      rejectDelivery = reject;
    });
    const access = vi
      .spyOn(AgentManager.prototype, "getTerminalAccess")
      .mockResolvedValue({ mode: "live" });
    const prompt = vi
      .spyOn(AgentManager.prototype, "promptAgent")
      .mockReturnValue({ accepted, settled: Promise.resolve() });
    const held = vi
      .spyOn(AgentManager.prototype, "isPromptHeld")
      .mockReturnValue(true);
    try {
      const res = await authedInject(
        "POST",
        `/api/v1/agents/${agent.id}/prompt-rename`
      );
      expect(res.statusCode).toBe(202);
      const posted = res.json();
      expect(posted.held).toBe(true);
      expect(posted.block.text).toContain("rename_session");
      expect(prompt).toHaveBeenCalledWith(
        agent.id,
        expect.stringContaining("rename_session"),
        expect.objectContaining({
          source: "chat",
          chatMessageId: posted.block.id,
        }),
        { delivery: "auto" }
      );
      // A later failure remains visible on the persisted request for retry.
      rejectDelivery(new Error("host exited"));
      await vi.waitFor(async () => {
        const row = await ctx.pool.query(
          "SELECT delivered FROM blocks WHERE id = $1",
          [posted.block.id]
        );
        expect(row.rows[0].delivered).toBe(false);
      });
    } finally {
      access.mockRestore();
      prompt.mockRestore();
      held.mockRestore();
    }
  });

  it("rejects an unavailable engine instead of reporting success", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/prompt-rename`
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/inert/i);
  });

  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "POST",
      "/api/v1/agents/nonexistent/prompt-rename"
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/i);
  });

  it("returns 409 when agent already has a custom name", async () => {
    const agent = await createAgent({ name: "my-custom-name" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/prompt-rename`
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/already has a custom session name/i);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/agents/:id/review-agent-type
// ---------------------------------------------------------------------------
describe("PATCH /api/v1/agents/:id/review-agent-type", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "PATCH",
      "/api/v1/agents/nonexistent/review-agent-type",
      { reviewAgentType: "claude" }
    );
    expect(res.statusCode).toBe(404);
  });

  it("clears review agent type with null", async () => {
    const agent = await createAgent({ name: "clear-rat" });
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: null }
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty("agent");
  });

  it("rejects invalid review agent type", async () => {
    const agent = await createAgent({ name: "bad-rat" });
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: "invalid-runtime" }
    );
    expect(res.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/setup/phase
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/setup/phase", () => {
  it("returns 400 for invalid phase", async () => {
    const agent = await createAgent({ name: "bad-phase" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/setup/phase`,
      { phase: "invalid" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/phase must be one of/i);
  });

  it("returns 400 when phase is missing", async () => {
    const agent = await createAgent({ name: "no-phase" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/setup/phase`,
      {}
    );
    expect(res.statusCode).toBe(400);
  });

  it("accepts valid phase values", async () => {
    const agent = await createAgent({ name: "valid-phase" });
    for (const phase of ["worktree", "env", "deps", "session"]) {
      const res = await authedInject(
        "POST",
        `/api/v1/agents/${agent.id}/setup/phase`,
        { phase }
      );
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    }
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/start
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/start", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "POST",
      "/api/v1/agents/nonexistent/start",
      {}
    );
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/worktree-status
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id/worktree-status", () => {
  it("returns 404 for unknown agent", async () => {
    const res = await authedInject(
      "GET",
      "/api/v1/agents/nonexistent/worktree-status"
    );
    expect(res.statusCode).toBe(404);
  });

  it("returns worktree status for a valid agent", async () => {
    const agent = await createAgent({ name: "wt-status" });
    const res = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/worktree-status`
    );
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveProperty("hasWorktree");
    expect(body).toHaveProperty("hasUnmergedCommits");
    expect(body).toHaveProperty("worktreePath");
    expect(body).toHaveProperty("branchName");
    expect(body).toHaveProperty("changedFiles");
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/stop
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/stop", () => {
  it("returns 400 when force is not a boolean", async () => {
    const agent = await createAgent({ name: "bad-force" });
    const res = await authedInject("POST", `/api/v1/agents/${agent.id}/stop`, {
      force: "yes",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/force must be a boolean/i);
  });

  it("returns 404 for unknown agent", async () => {
    const res = await authedInject("POST", "/api/v1/agents/nonexistent/stop", {
      force: false,
    });
    expect(res.statusCode).toBe(404);
  });

  it("accepts stop with force=true", async () => {
    const agent = await createAgent({ name: "force-stop" });
    const res = await authedInject("POST", `/api/v1/agents/${agent.id}/stop`, {
      force: true,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().agent).toBeDefined();
  });

  it("accepts stop without force field", async () => {
    const agent = await createAgent({ name: "no-force" });
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/stop`,
      {}
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().agent).toBeDefined();
  });
});
