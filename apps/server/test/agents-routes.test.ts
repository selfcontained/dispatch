import { teachKnownSeedCatalogs } from "./helpers/model-catalog-validation.js";
import { beforeEach as beforeKnownCatalog } from "vitest";
beforeKnownCatalog(teachKnownSeedCatalogs);
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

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
  // The launch post is written once the workspace is ready, in the
  // background launch; wait for it before reading the stream.
  await ctx.awaitLaunched(agent.id);
  return agent;
}

it("keeps complete persona launch metadata in storage but out of create, list, detail and lifecycle responses", async () => {
  const context =
    "Private persona instructions\n".repeat(4000) + "FINAL_CONTEXT_SENTINEL";
  const args = [
    "--dispatch-persona-context",
    context,
    "--dangerously-bypass-approvals-and-sandbox",
  ];
  const created = await createAgent({ agentArgs: args });
  const id = created.id;
  const detail = await authedInject("GET", `/api/v1/agents/${id}`);
  const list = await authedInject("GET", "/api/v1/agents");
  const stopped = await authedInject("POST", `/api/v1/agents/${id}/stop`);
  const started = await authedInject("POST", `/api/v1/agents/${id}/start`);
  expect(stopped.statusCode).toBe(200);
  expect(started.statusCode).toBe(200);
  for (const agent of [
    stopped.json().agent,
    started.json().agent,
    created,
    detail.json().agent,
    list.json().agents.find((agent: { id: string }) => agent.id === id),
  ]) {
    expect(agent.agentArgs).toEqual([
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(JSON.stringify(agent)).not.toContain("FINAL_CONTEXT_SENTINEL");
  }
  const stored = await ctx.pool.query(
    "SELECT agent_args FROM agents WHERE id = $1",
    [id]
  );
  expect(stored.rows[0].agent_args).toEqual(args);
});

beforeEach(async () => {
  await ctx.pool.query("DELETE FROM job_runs");
  await ctx.pool.query("DELETE FROM jobs");
  await ctx.pool.query("DELETE FROM agents");
  await ctx.pool.query("DELETE FROM templates");
  await ctx.pool.query(
    "DELETE FROM settings WHERE key = 'enabled_agent_types'"
  );
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents (list)", () => {
  it("returns empty list when no agents exist", async () => {
    const res = await authedInject("GET", "/api/v1/agents");
    expect(res.statusCode).toBe(200);
    expect(res.json().agents).toEqual([]);
  });

  it("returns created agents", async () => {
    await createAgent({ name: "alpha" });
    await createAgent({ name: "bravo" });
    const res = await authedInject("GET", "/api/v1/agents");
    expect(res.statusCode).toBe(200);
    const { agents } = res.json();
    expect(agents).toHaveLength(2);
    const names = agents.map((a: { name: string }) => a.name);
    expect(names).toContain("alpha");
    expect(names).toContain("bravo");
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id (get)", () => {
  it("returns an agent by id", async () => {
    const agent = await createAgent({ name: "lookup-test" });
    const res = await authedInject("GET", `/api/v1/agents/${agent.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().agent.name).toBe("lookup-test");
  });

  it("returns 404 for non-existent agent", async () => {
    const res = await authedInject("GET", "/api/v1/agents/agt_nonexistent");
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("not found");
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents (create)
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents (create)", () => {
  it("creates an agent with minimal fields", async () => {
    const agent = await createAgent();
    expect(agent.id).toBeTruthy();
    expect(agent.cwd).toBe("/tmp");
    expect(agent.type).toBe("claude");
  });

  it("creates an agent with a name and type", async () => {
    const agent = await createAgent({ name: "my-agent", type: "claude" });
    expect(agent.name).toBe("my-agent");
    expect(agent.type).toBe("claude");
  });

  it("normalizes configured model IDs and rejects unsupported ones", async () => {
    const agent = await createAgent({
      type: "codex",
      model: " gpt-5.6-terra ",
    });
    expect(agent.model).toBe("gpt-5.6-terra");

    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      useWorktree: false,
      type: "claude",
      model: "not-a-real-model",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("not supported for claude");
  });

  it("rejects missing cwd", async () => {
    const res = await authedInject("POST", "/api/v1/agents", {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("cwd");
  });

  it("rejects invalid agent type", async () => {
    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      type: "nonexistent",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("type must be");
  });

  it("rejects initial prompt exceeding max length", async () => {
    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      initialPrompt: "x".repeat(16_001),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("initialPrompt");
  });

  it("rejects non-string initialPrompt", async () => {
    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      initialPrompt: 42,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("initialPrompt");
  });

  it("rejects non-string worktreeBranch", async () => {
    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      worktreeBranch: 123,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("worktreeBranch");
  });

  it("rejects non-string baseBranch", async () => {
    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      baseBranch: false,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("baseBranch");
  });

  it("applies fullAccess arg for claude type", async () => {
    const agent = await createAgent({
      type: "claude",
      fullAccess: true,
    });
    expect(agent.fullAccess).toBe(true);
  });

  it("rejects disabled agent type", async () => {
    await ctx.pool.query(
      `INSERT INTO settings (key, value) VALUES ('enabled_agent_types', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(["claude"])]
    );
    const res = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      type: "codex",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("disabled");
  });

  it("defaults type to claude when omitted", async () => {
    const agent = await createAgent({});
    expect(agent.type).toBe("claude");
  });

  it("applies fullAccess arg for codex type", async () => {
    const agent = await createAgent({
      type: "codex",
      fullAccess: true,
    });
    expect(agent.fullAccess).toBe(true);
  });

  it("does not attribute the launch post to a body-supplied parentAgentId", async () => {
    const parent = await createAgent({ name: "parent" });
    const child = await createAgent({
      name: "child",
      parentAgentId: parent.id,
      initialPrompt: "Look like the parent wrote this",
    });
    expect(child.parentAgentId).toBe(parent.id);
    // The launch post is written once the workspace is ready, in the
    // background launch the create route detaches.
    await ctx.awaitLaunched(child.id);
    const posts = await ctx.pool.query(
      `SELECT author_kind, text, kind, launched_by_agent_id
         FROM blocks WHERE to_agent_id = $1 AND kind = 'launch'`,
      [child.id]
    );
    // The card is the user's own; only the agent-authenticated launch paths
    // (which set launchedByAgentId) may attribute it to an agent.
    expect(posts.rows).toEqual([
      {
        author_kind: "user",
        text: "Look like the parent wrote this",
        kind: "launch",
        launched_by_agent_id: null,
      },
    ]);
  });

  it("trims whitespace-only initialPrompt to undefined", async () => {
    const agent = await createAgent({
      initialPrompt: "   ",
    });
    expect(agent.initialPrompt).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/repo-icon
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id/repo-icon", () => {
  it("returns 404 for non-existent agent", async () => {
    const res = await authedInject(
      "GET",
      "/api/v1/agents/agt_nonexistent/repo-icon"
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("Agent not found");
  });

  it("returns 404 when agent has no repo icon", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "GET",
      `/api/v1/agents/${agent.id}/repo-icon`
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("No repo icon");
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/focus
// ---------------------------------------------------------------------------
describe("POST /api/v1/focus", () => {
  it("sets focus to an agent", async () => {
    const agent = await createAgent();
    const res = await authedInject("POST", "/api/v1/focus", {
      agentId: agent.id,
    });
    expect(res.statusCode).toBe(204);
  });

  it("clears focus with null agentId", async () => {
    const res = await authedInject("POST", "/api/v1/focus", {
      agentId: null,
    });
    expect(res.statusCode).toBe(204);
  });

  it("clears focus when agentId is omitted", async () => {
    const res = await authedInject("POST", "/api/v1/focus", {});
    expect(res.statusCode).toBe(204);
  });

  it("rejects empty string agentId", async () => {
    const res = await authedInject("POST", "/api/v1/focus", {
      agentId: "   ",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("agentId");
  });

  it("rejects non-string agentId", async () => {
    const res = await authedInject("POST", "/api/v1/focus", {
      agentId: 123,
    });
    expect(res.statusCode).toBe(400);
  });

  it("accepts presence on the same heartbeat", async () => {
    const res = await authedInject("POST", "/api/v1/focus", {
      agentId: null,
      sessionId: "ses_route-test-1",
      visible: true,
      focused: true,
      viewingAgentId: null,
    });
    expect(res.statusCode).toBe(204);
  });

  it("rejects malformed presence fields", async () => {
    const res = await authedInject("POST", "/api/v1/focus", {
      agentId: null,
      sessionId: "ses_route-test-1",
      visible: "yes",
    });
    expect(res.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/notifications/ack
// ---------------------------------------------------------------------------
describe("POST /api/v1/notifications/ack", () => {
  it("acks a notification", async () => {
    const res = await authedInject("POST", "/api/v1/notifications/ack", {
      notificationId: "notif-123",
    });
    expect(res.statusCode).toBe(204);
  });

  it("rejects missing notificationId", async () => {
    const res = await authedInject("POST", "/api/v1/notifications/ack", {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("notificationId");
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/setup/phase
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/setup/phase", () => {
  it("updates setup phase to a valid phase", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/setup/phase`,
      { phase: "deps" }
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  });

  it("rejects invalid phase", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/setup/phase`,
      { phase: "magic" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("phase");
  });

  it("rejects missing phase", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/setup/phase`,
      {}
    );
    expect(res.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/agents/:id/workspace
// ---------------------------------------------------------------------------
describe("PATCH /api/v1/agents/:id/workspace", () => {
  it("moves the workspace to another directory and back", async () => {
    const agent = await createAgent();
    const other = await mkdtemp(path.join(os.tmpdir(), "dispatch-ws-route-"));
    try {
      const moved = await authedInject(
        "PATCH",
        `/api/v1/agents/${agent.id}/workspace`,
        { path: other }
      );
      expect(moved.statusCode).toBe(200);
      expect(moved.json().agent.workspacePath).toBe(await realpath(other));
      expect(moved.json().agent.cwd).toBe("/tmp");

      const back = await authedInject(
        "PATCH",
        `/api/v1/agents/${agent.id}/workspace`,
        { path: null }
      );
      expect(back.statusCode).toBe(200);
      expect(back.json().agent.workspacePath).toBeNull();
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("rejects relative and missing paths and non-string bodies", async () => {
    const agent = await createAgent();
    for (const body of [
      { path: "relative" },
      { path: "/definitely/not/here" },
      { path: 42 },
      { path: "/tmp", baseBranch: ["main"] },
    ]) {
      const res = await authedInject(
        "PATCH",
        `/api/v1/agents/${agent.id}/workspace`,
        body
      );
      expect(res.statusCode).toBe(400);
    }
  });

  it("404s for an unknown agent", async () => {
    const res = await authedInject(
      "PATCH",
      "/api/v1/agents/agt_missing/workspace",
      { path: "/tmp" }
    );
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/agents/:id/review-agent-type
// ---------------------------------------------------------------------------
describe("PATCH /api/v1/agents/:id/review-agent-type", () => {
  it("sets review agent type", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: "claude" }
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().agent.reviewAgentType).toBe("claude");
  });

  it("clears review agent type with null", async () => {
    const agent = await createAgent();
    await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: "claude" }
    );
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: null }
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().agent.reviewAgentType).toBeNull();
  });

  it("rejects invalid review agent type", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: "gpt4" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("reviewAgentType");
  });

  it("rejects terminal as review agent type", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: "terminal" }
    );
    expect(res.statusCode).toBe(400);
  });

  it("rejects disabled agent type for review", async () => {
    await ctx.pool.query(
      `INSERT INTO settings (key, value) VALUES ('enabled_agent_types', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(["claude"])]
    );
    const agent = await createAgent({ type: "claude" });
    const res = await authedInject(
      "PATCH",
      `/api/v1/agents/${agent.id}/review-agent-type`,
      { reviewAgentType: "codex" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("disabled");
  });

  it("returns 404 for non-existent agent", async () => {
    const res = await authedInject(
      "PATCH",
      "/api/v1/agents/agt_nonexistent/review-agent-type",
      { reviewAgentType: "claude" }
    );
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/stop
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/stop", () => {
  it("rejects non-boolean force field", async () => {
    const agent = await createAgent();
    const res = await authedInject("POST", `/api/v1/agents/${agent.id}/stop`, {
      force: "yes",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("force");
  });

  it("returns error for non-existent agent", async () => {
    const res = await authedInject(
      "POST",
      "/api/v1/agents/agt_nonexistent/stop",
      {}
    );
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/stream (validation)
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/stream", () => {
  it("rejects invalid stream type", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/stream`,
      { type: "rtmp" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("type must be");
  });

  it("rejects playwright stream without port", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/stream`,
      { type: "playwright" }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("port");
  });

  it("rejects playwright stream with invalid port", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/stream`,
      { type: "playwright", port: -1 }
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("port");
  });

  it("returns 404 for non-existent agent", async () => {
    const res = await authedInject(
      "POST",
      "/api/v1/agents/agt_nonexistent/stream",
      { type: "stop" }
    );
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/stream (viewer)
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/:id/stream", () => {
  it("returns 404 for non-existent agent", async () => {
    const res = await authedInject(
      "GET",
      "/api/v1/agents/agt_nonexistent/stream"
    );
    expect(res.statusCode).toBe(404);
  });

  it("returns 404 when no active stream", async () => {
    const agent = await createAgent();
    const res = await authedInject("GET", `/api/v1/agents/${agent.id}/stream`);
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("No active stream");
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/agents/:id
// ---------------------------------------------------------------------------
describe("DELETE /api/v1/agents/:id", () => {
  it("begins archiving an agent", async () => {
    const agent = await createAgent();
    const res = await authedInject("DELETE", `/api/v1/agents/${agent.id}`);
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe("archiving");
  });

  it("accepts cleanupWorktree query parameter", async () => {
    const agent = await createAgent();
    const res = await authedInject(
      "DELETE",
      `/api/v1/agents/${agent.id}?cleanupWorktree=keep`
    );
    expect(res.statusCode).toBe(202);
  });

  it("returns error for non-existent agent", async () => {
    const res = await authedInject("DELETE", "/api/v1/agents/agt_nonexistent");
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/git-context
// ---------------------------------------------------------------------------
describe("GET /api/v1/agents/git-context", () => {
  it("returns contexts for all agents when no ids given", async () => {
    await createAgent({ name: "ctx-a" });
    await createAgent({ name: "ctx-b" });
    const res = await authedInject("GET", "/api/v1/agents/git-context");
    expect(res.statusCode).toBe(200);
    expect(res.json().contexts).toHaveLength(2);
  });

  it("filters by comma-separated ids", async () => {
    const a = await createAgent({ name: "ctx-filter" });
    await createAgent({ name: "ctx-other" });
    const res = await authedInject(
      "GET",
      `/api/v1/agents/git-context?ids=${a.id}`
    );
    expect(res.statusCode).toBe(200);
    const { contexts } = res.json();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].id).toBe(a.id);
  });

  it("returns empty contexts when no agents match ids", async () => {
    await createAgent();
    const res = await authedInject(
      "GET",
      "/api/v1/agents/git-context?ids=agt_nonexistent"
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().contexts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/prompt-rename
// ---------------------------------------------------------------------------
describe("POST /api/v1/agents/:id/prompt-rename", () => {
  it("returns 404 for non-existent agent", async () => {
    const res = await authedInject(
      "POST",
      "/api/v1/agents/agt_nonexistent/prompt-rename",
      {}
    );
    expect(res.statusCode).toBe(404);
  });

  it("rejects rename for agent not running", async () => {
    const agent = await createAgent();
    // Inert runtime sets agents to running; stop it for this test
    await ctx.pool.query(`UPDATE agents SET status = 'stopped' WHERE id = $1`, [
      agent.id,
    ]);
    const res = await authedInject(
      "POST",
      `/api/v1/agents/${agent.id}/prompt-rename`,
      {}
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("running");
  });
});

describe("agent permissions API", () => {
  it("reports an unattached engine and rejects stale decisions", async () => {
    const agent = await createAgent({ fullAccess: false });
    const url = `/api/v1/agents/${agent.id}/permissions`;
    const res = await authedInject("GET", url);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ connected: false, requests: [] });
    for (const body of [{}, { optionId: true }, { optionId: "" }]) {
      expect(
        (await authedInject("POST", `${url}/request`, body)).statusCode
      ).toBe(400);
    }
    expect(
      (await authedInject("POST", `${url}/request`, { optionId: "allow" }))
        .statusCode
    ).toBe(409);
    expect(
      (await authedInject("GET", "/api/v1/agents/missing/permissions"))
        .statusCode
    ).toBe(404);
  });

  it("requires user authentication; an agent cannot approve itself with its MCP token", async () => {
    const agent = await createAgent({ fullAccess: false });
    const url = `/api/v1/agents/${agent.id}/permissions/request`;
    const token = ctx.auth.createAgentMcpToken(
      await ctx.auth.getOrCreateAuthToken(ctx.pool),
      String(agent.id)
    );
    for (const headers of [{}, { authorization: `Bearer ${token}` }]) {
      const res = await ctx.app.inject({
        method: "POST",
        url,
        headers,
        payload: { optionId: "allow" },
      });
      expect(res.statusCode).toBe(401);
    }
  });
});

it("provides a credential-free project repository origin and null for a plain folder", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "dispatch-project-origin-")
  );
  try {
    const { ProjectStore } = await import("../src/projects/store.js");
    const projects = new ProjectStore(ctx.pool);
    const plain = path.join(root, "plain");
    const repo = path.join(root, "repo");
    await mkdir(plain);
    execFileSync("git", ["init", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "remote",
      "add",
      "origin",
      "https://fixture:secret@example.test/repo.git",
    ]);
    for (const [repoRoot, url] of [
      [plain, null],
      // The recorded identity: no credentials, no ".git".
      [repo, "https://example.test/repo"],
    ] as const) {
      // Created as the app does: the repository is recorded on create.
      const created = await authedInject("POST", "/api/v1/projects", {
        name: "Origin",
        repoRoot,
        color: "#123456",
      });
      expect(created.statusCode).toBe(200);
      const project = created.json() as { id: string };
      const response = await authedInject(
        "GET",
        `/api/v1/projects/${project.id}/repository`
      );
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ url });
      await projects.delete(project.id);
    }
    expect(
      (await authedInject("GET", "/api/v1/projects/missing/repository"))
        .statusCode
    ).toBe(404);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("uses a task's default project and accepts explicit project choices on a runner", async () => {
  const { ProjectStore } = await import("../src/projects/store.js");
  const projects = new ProjectStore(ctx.pool);
  const project = await projects.create({
    name: "Task launch",
    repoRoot: "/tmp",
    color: "#123456",
  });
  const other = await projects.create({
    name: "Explicit launch project",
    repoRoot: "/var/tmp",
    color: "#123456",
  });
  try {
    const created = await authedInject("POST", "/api/v1/tasks", {
      projectId: project.id,
      title: "Try runner",
    });
    expect(created.statusCode).toBe(200);
    const base = {
      taskId: created.json().id,
      cwd: "",
      runner: "offline",
    };
    for (const projectId of [undefined, project.id, other.id]) {
      const response = await authedInject("POST", "/api/v1/agents", {
        ...base,
        projectId,
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain(
        "runner workspace is unavailable"
      );
    }
  } finally {
    await projects.delete(other.id);
    await projects.delete(project.id);
  }
});

describe("task agent names", () => {
  it("refuses New agent for a task with a working assignee before creating an agent", async () => {
    const { ProjectStore } = await import("../src/projects/store.js");
    const project = await new ProjectStore(ctx.pool).create({
      name: "Protected task",
      repoRoot: "/tmp",
      color: "#123456",
    });
    const created = await authedInject("POST", "/api/v1/tasks", {
      projectId: project.id,
      title: "One builder",
    });
    const task = created.json();
    const first = await createAgent({ taskId: task.id });
    await ctx.pool.query("UPDATE agents SET status = 'running' WHERE id = $1", [
      first.id,
    ]);
    const before = (await ctx.pool.query("SELECT id FROM agents ORDER BY id"))
      .rows;
    const refused = await authedInject("POST", "/api/v1/agents", {
      taskId: task.id,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "agent_working" });
    expect(
      (await ctx.pool.query("SELECT id FROM agents ORDER BY id")).rows
    ).toEqual(before);
    expect(
      (await authedInject("GET", `/api/v1/tasks/${task.id}`)).json()
        .assignedAgentId
    ).toBe(first.id);
    await ctx.pool.query("DELETE FROM projects WHERE id = $1", [project.id]);
  });

  it.each([undefined, "", "  ", "My chosen name"])(
    "uses the task title unless name %j is explicit",
    async (name) => {
      const { ProjectStore } = await import("../src/projects/store.js");
      const project = await new ProjectStore(ctx.pool).create({
        name: "Naming",
        repoRoot: "/tmp",
        color: "#123456",
      });
      const created = await authedInject("POST", "/api/v1/tasks", {
        projectId: project.id,
        title: "Implement task agent names across launch paths",
      });
      expect(created.statusCode).toBe(200);
      const task = created.json();
      const agent = await createAgent({
        taskId: task.id,
        ...(name === undefined ? {} : { name }),
      });
      expect(agent.name).toBe(
        name?.trim() || "Implement task agent names across launch…"
      );
      // Task membership resolves through the existing agent lookup, so renames
      // appear immediately without copying a stale name into task storage.
      const renamed = await authedInject(
        "PATCH",
        `/api/v1/agents/${agent.id}/name`,
        { name: "Clear session topic" }
      );
      expect(renamed.statusCode).toBe(200);
      const detail = await authedInject("GET", `/api/v1/tasks/${task.id}`);
      expect(detail.json().agents).toEqual(
        expect.arrayContaining([expect.objectContaining({ agentId: agent.id })])
      );
      const lookup = await authedInject("GET", `/api/v1/agents/${agent.id}`);
      expect(lookup.json().agent.name).toBe("Clear session topic");
      await ctx.pool.query("DELETE FROM projects WHERE id = $1", [project.id]);
    }
  );
});

describe("automatic launch project membership", () => {
  it("links folders, prompts on ambiguity, and honors explicit selection", async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-link-"))
    );
    const ids: string[] = [];
    try {
      const { ProjectStore } = await import("../src/projects/store.js");
      const store = new ProjectStore(ctx.pool);
      const add = async (name: string, repoRoot = directory) => {
        const p = await store.create({
          name,
          repoRoot,
          color: "#123456",
          iconOverride: null,
        });
        ids.push(p.id);
        return p;
      };
      expect((await createAgent({ cwd: directory })).projectId).toBeNull();
      const first = await add("First");
      const linked = await createAgent({ cwd: directory });
      expect(linked.projectId).toBe(first.id);
      expect(linked.cwd).toBe(directory);
      const nested = path.join(directory, "nested");
      await mkdir(nested);
      const second = await add("Second", nested);
      const ambiguous = await authedInject("POST", "/api/v1/agents", {
        cwd: nested,
        useWorktree: false,
      });
      expect(ambiguous.statusCode).toBe(409);
      expect(ambiguous.json().error).toContain("Choose a project:");
      expect(ambiguous.json().error).toContain(first.id);
      expect(ambiguous.json().error).toContain(second.id);
      expect(
        (await createAgent({ cwd: undefined, projectId: second.id })).projectId
      ).toBe(second.id);
    } finally {
      await ctx.pool.query("DELETE FROM projects WHERE id = ANY($1)", [ids]);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("validates launch effort against the selected model instead of the learned default", async () => {
  const { setLearnedAgentModels, forgetLearnedAgentModels } =
    await import("../src/shared/agent-models.js");
  setLearnedAgentModels(
    "codex",
    [
      { id: "a", label: "A", effort: [{ value: "low", name: "Low" }] },
      { id: "b", label: "B", effort: [{ value: "max", name: "Max" }] },
    ],
    "a"
  );
  try {
    const agent = await createAgent({
      type: "codex",
      model: "b",
      effort: "max",
    });
    expect(agent.effort).toBe("max");
    const rejected = await authedInject("POST", "/api/v1/agents", {
      cwd: "/tmp",
      type: "codex",
      model: "b",
      effort: "low",
    });
    expect(rejected.statusCode).toBe(400);
  } finally {
    forgetLearnedAgentModels();
  }
});

it("normalizes OpenCode restricted API requests and persisted sessions to full access", async () => {
  const created = await createAgent({ type: "opencode", fullAccess: false });
  expect(created.fullAccess).toBe(true);
  await authedInject("POST", `/api/v1/agents/${created.id}/stop`);
  await ctx.pool.query("UPDATE agents SET full_access = FALSE WHERE id = $1", [
    created.id,
  ]);
  const restarted = await authedInject(
    "POST",
    `/api/v1/agents/${created.id}/start`
  );
  expect(restarted.statusCode).toBe(200);
  expect(restarted.json().agent.fullAccess).toBe(true);
  const detail = await authedInject("GET", `/api/v1/agents/${created.id}`);
  expect(detail.json().agent.fullAccess).toBe(true);
});
