import { defaultRunnerId } from "../../../packages/runner-host/src/runners/placement.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useInjectApp } from "./helpers/inject-app.js";

vi.mock(
  "../../../packages/runner/src/workload/shared/lib/run-command.js",
  () => import("../src/shared/lib/run-command.js")
);
vi.mock("../src/shared/lib/run-command.js", () => ({
  runCommand: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));

const ctx = useInjectApp();
let sessionCookie: string;
let authToken: string;

beforeEach(async () => {
  if (!authToken) {
    const tokenResult = await ctx.pool.query<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'auth_token'"
    );
    authToken = tokenResult.rows[0]!.value;
  }
  await ctx.pool.query("DELETE FROM job_runs");
  await ctx.pool.query("DELETE FROM jobs");
  await ctx.pool.query("DELETE FROM templates");
  await ctx.pool.query("DELETE FROM agent_token_usage");
  await ctx.pool.query("DELETE FROM files_seen");
  await ctx.pool.query("DELETE FROM files");
  await ctx.pool.query("DELETE FROM agents");
  await ctx.pool.query("DELETE FROM sessions");
  sessionCookie = await ctx.sessionCookie();
});

async function mcpToolsList(url: string, token: string) {
  return ctx.app.inject({
    method: "POST",
    url,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
}

async function mcpToolCall(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/mcp/${agentId}`,
    headers: {
      authorization: `Bearer ${ctx.auth.createAgentMcpToken(authToken, agentId)}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    },
  });
}

async function mcpJobToolCall(
  runId: string,
  agentId: string,
  toolName: string,
  args: Record<string, unknown>
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/mcp/jobs/${runId}/${agentId}`,
    headers: {
      authorization: `Bearer ${ctx.auth.createJobMcpToken(authToken, runId, agentId)}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    },
  });
}

function parseToolText(body: string): string {
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      const json = JSON.parse(line.slice(6));
      const text = json.result?.content?.[0]?.text;
      if (text) return text;
    } catch {}
  }
  throw new Error("No tool result text found in response body");
}

const CRUD_TOOL_NAMES = [
  "list_jobs",
  "get_job",
  "create_job",
  "update_job",
  "delete_job",
  "run_job",
  "list_templates",
  "get_template",
  "create_template",
  "update_template",
  "delete_template",
];

async function fixtureJobId(name: string): Promise<string> {
  const result = await ctx.pool.query(
    "SELECT id FROM jobs WHERE name = $1 AND directory = '/tmp'",
    [name]
  );
  return result.rows[0]?.id ?? "missing-job";
}

describe("MCP CRUD tools", () => {
  // ── Tool gating ─────────────────────────────────────────────────
  describe("tool gating", () => {
    it("exposes CRUD tools for regular agents", async () => {
      await ctx.pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, full_access)
         VALUES ('agt_crud_agent', 'crud-agent', 'claude', 'running', '/tmp', false)`
      );

      const response = await mcpToolsList(
        "/api/mcp/agt_crud_agent",
        ctx.auth.createAgentMcpToken(authToken, "agt_crud_agent")
      );

      expect(response.statusCode).toBe(200);
      for (const tool of CRUD_TOOL_NAMES) {
        expect(response.body).toContain(tool);
      }
    });

    it("exposes CRUD tools for job agents", async () => {
      await ctx.pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, full_access)
         VALUES ('agt_crud_job', 'crud-job', 'claude', 'running', '/tmp', false)`
      );
      await ctx.pool.query(
        `INSERT INTO jobs (id, directory, name, enabled, agent_type, use_worktree, full_access, schedule, timeout_ms, needs_input_timeout_ms, auto_archive)
         VALUES ('job_crud', '/tmp', 'CRUD Job', false, 'claude', false, false, null, 1800000, 1800000, true)`
      );
      await ctx.pool.query(
        `INSERT INTO job_runs (id, job_id, status, started_at, status_updated_at, agent_id)
         VALUES ('run_crud', 'job_crud', 'running', NOW(), NOW(), 'agt_crud_job')`
      );

      const response = await mcpToolsList(
        "/api/mcp/jobs/run_crud/agt_crud_job",
        ctx.auth.createJobMcpToken(authToken, "run_crud", "agt_crud_job")
      );

      expect(response.statusCode).toBe(200);
      for (const tool of CRUD_TOOL_NAMES) {
        expect(response.body).toContain(tool);
      }
    });
  });

  // ── Job-scoped route CRUD ────────────────────────────────────────
  describe("job-scoped route CRUD", () => {
    const agentId = "agt_jobscope_crud";
    const runId = "run_jobscope";

    beforeEach(async () => {
      await ctx.pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, full_access)
         VALUES ($1, 'jobscope-crud', 'claude', 'running', '/tmp', false)`,
        [agentId]
      );
      await ctx.pool.query(
        `INSERT INTO jobs (id, directory, name, enabled, agent_type, use_worktree, full_access, schedule, timeout_ms, needs_input_timeout_ms, auto_archive)
         VALUES ('job_scope', '/tmp', 'Scope Job', false, 'claude', false, false, null, 1800000, 1800000, true)`
      );
      await ctx.pool.query(
        `INSERT INTO job_runs (id, job_id, status, started_at, status_updated_at, agent_id)
         VALUES ($1, 'job_scope', 'running', NOW(), NOW(), $2)`,
        [runId, agentId]
      );
    });

    it("creates and gets a job via the job-scoped route", async () => {
      const createRes = await mcpJobToolCall(runId, agentId, "create_job", {
        name: "job-route-test",
        directory: "/tmp",
        prompt: "Created via job route",
      });
      expect(createRes.statusCode).toBe(200);
      const created = JSON.parse(parseToolText(createRes.body));
      expect(created.name).toBe("job-route-test");
      expect(created.id).toBeTruthy();

      const getRes = await mcpJobToolCall(runId, agentId, "get_job", {
        jobId: created.id,
      });
      expect(getRes.statusCode).toBe(200);
      const got = JSON.parse(parseToolText(getRes.body));
      expect(got.name).toBe("job-route-test");

      const deleteRes = await mcpJobToolCall(runId, agentId, "delete_job", {
        jobId: created.id,
      });
      expect(deleteRes.statusCode).toBe(200);
      const deleted = JSON.parse(parseToolText(deleteRes.body));
      expect(deleted.id).toBe(created.id);
    });

    it("rejects job-scoped CRUD calls with an invalid token", async () => {
      const res = await ctx.app.inject({
        method: "POST",
        url: `/api/mcp/jobs/${runId}/${agentId}`,
        headers: {
          authorization: `Bearer bad-token`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_jobs", arguments: {} },
        },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  // ── Job CRUD ────────────────────────────────────────────────────
  describe("job CRUD", () => {
    const agentId = "agt_job_crud";

    beforeEach(async () => {
      await ctx.pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, full_access)
         VALUES ($1, 'job-crud-test', 'claude', 'running', '/tmp', false)`,
        [agentId]
      );
    });

    it.each(["create_job", "create_template"])(
      "%s keeps an explicit repository-only project pathless instead of using the caller folder",
      async (tool) => {
        const id = `mcp-repository-${tool}`;
        await ctx.pool.query(
          "INSERT INTO projects(id,name,repo_root,repository) VALUES($1,'MCP repository',NULL,$2)",
          [id, `https://github.com/mcp-fixture/${tool}`]
        );
        const response = await mcpToolCall(agentId, tool, {
          name: `repository-${tool}`,
          projectId: id,
          prompt: "Repository work",
        });
        expect(response.statusCode).toBe(200);
        const result = JSON.parse(parseToolText(response.body));
        expect(result.id).toBeTruthy();
        const table = tool === "create_job" ? "jobs" : "templates";
        const stored = (
          await ctx.pool.query(
            `SELECT directory,location FROM ${table} WHERE id=$1`,
            [result.id]
          )
        ).rows[0];
        expect(stored).toEqual({
          directory: "",
          location: { runner: defaultRunnerId(), projectId: id },
        });
      }
    );

    it.each(["job", "template"])(
      "uses a repository-only Local project's identity for implicit %s defaults and name lookups",
      async (kind) => {
        const projectId = `implicit-${kind}`;
        const otherId = `other-${kind}`;
        await ctx.pool.query(
          "INSERT INTO projects(id,name,repository) VALUES($1,'Own',$2),($3,'Other',$4)",
          [
            projectId,
            `https://github.com/mcp-fixture/${projectId}`,
            otherId,
            `https://github.com/mcp-fixture/${otherId}`,
          ]
        );
        await ctx.pool.query(
          "UPDATE agents SET project_id=$2,cwd='/managed/cache/checkout' WHERE id=$1",
          [agentId, projectId]
        );
        const create = async (name: string, extra = {}) =>
          JSON.parse(
            parseToolText(
              (
                await mcpToolCall(agentId, `create_${kind}`, {
                  name,
                  prompt: "Work",
                  ...extra,
                })
              ).body
            )
          );
        const own = await create("own");
        expect(own.id).toBeTruthy();
        const table = kind === "job" ? "jobs" : "templates";
        expect(
          (
            await ctx.pool.query(
              `SELECT directory,location FROM ${table} WHERE id=$1`,
              [own.id]
            )
          ).rows[0]
        ).toEqual({
          directory: "",
          location: { runner: defaultRunnerId(), projectId },
        });
        const other = await create("other", { projectId: otherId });
        expect(other.id).toBeTruthy();
        const listed = JSON.parse(
          parseToolText((await mcpToolCall(agentId, `list_${kind}s`, {})).body)
        );
        expect(listed.map((entry: { id: string }) => entry.id)).toContain(
          own.id
        );
        expect(listed.map((entry: { id: string }) => entry.id)).not.toContain(
          other.id
        );
        expect(
          JSON.parse(
            parseToolText(
              (await mcpToolCall(agentId, `get_${kind}`, { name: "own" })).body
            )
          ).id
        ).toBe(own.id);
        expect(
          parseToolText(
            (await mcpToolCall(agentId, `get_${kind}`, { name: "other" })).body
          )
        ).toContain("not found");
        const folder = await create("folder", { directory: "/tmp" });
        expect(folder.id).toBeTruthy();
        expect(
          (
            await ctx.pool.query(
              `SELECT directory,location FROM ${table} WHERE id=$1`,
              [folder.id]
            )
          ).rows[0]
        ).toEqual({
          directory: "/tmp",
          location: { runner: defaultRunnerId(), path: "/tmp" },
        });
      }
    );

    async function privilegedJob() {
      await ctx.pool.query(
        "UPDATE agents SET full_access = true WHERE id = $1",
        [agentId]
      );
      const response = await mcpToolCall(agentId, "create_job", {
        name: "privileged",
        directory: "/tmp",
        prompt: "Original prompt",
        fullAccess: true,
      });
      const job = JSON.parse(parseToolText(response.body));
      expect(job.id).toBeTruthy();
      await ctx.pool.query(
        "UPDATE agents SET full_access = false WHERE id = $1",
        [agentId]
      );
      return job;
    }

    it.each(["create_job", "create_template"])(
      "rejects restricted %s with full access",
      async (tool) => {
        const response = await mcpToolCall(agentId, tool, {
          name: "escape",
          directory: "/tmp",
          prompt: "Run privileged",
          fullAccess: true,
          enabled: true,
          schedule: "0 0 * * *",
        });
        expect(parseToolText(response.body)).toContain("Permission denied");
        expect(
          (await ctx.pool.query("SELECT id FROM templates")).rows
        ).toHaveLength(0);
        expect((await ctx.pool.query("SELECT id FROM jobs")).rows).toHaveLength(
          0
        );
      }
    );

    it.each(["backing template", "legacy job"])(
      "rejects a privileged run using the %s flag before creating a run",
      async (source) => {
        const job = await privilegedJob();
        if (source === "backing template") {
          await ctx.pool.query(
            "UPDATE jobs SET full_access = false WHERE id = $1",
            [job.id]
          );
        } else {
          await ctx.pool.query(
            "UPDATE jobs SET template_id = NULL WHERE id = $1",
            [job.id]
          );
        }
        const response = await mcpToolCall(agentId, "run_job", {
          jobId: await fixtureJobId("privileged"),
        });
        expect(parseToolText(response.body)).toContain("Permission denied");
        expect(
          (await ctx.pool.query("SELECT id FROM job_runs")).rows
        ).toHaveLength(0);
      }
    );

    it("blocks scheduled-job and backing-template mutation bypasses", async () => {
      const job = await privilegedJob();
      for (const change of [
        { enabled: true, schedule: "0 0 * * *" },
        { prompt: "Replacement prompt" },
        { fullAccess: false, prompt: "Replacement prompt" },
      ]) {
        const response = await mcpToolCall(agentId, "update_job", {
          jobId: await fixtureJobId("privileged"),
          ...change,
        });
        expect(parseToolText(response.body)).toContain("Permission denied");
      }
      const response = await mcpToolCall(agentId, "update_template", {
        templateId: job.templateId,
        prompt: "Replacement prompt",
      });
      expect(parseToolText(response.body)).toContain("Permission denied");
      const saved = await ctx.pool.query(
        "SELECT prompt, enabled FROM jobs WHERE id = $1",
        [job.id]
      );
      expect(saved.rows[0]).toMatchObject({
        prompt: "Original prompt",
        enabled: false,
      });
      const template = await ctx.pool.query(
        "SELECT prompt FROM templates WHERE id = $1",
        [job.templateId]
      );
      expect(template.rows[0].prompt).toBe("Original prompt");
    });

    it("blocks upgrading restricted jobs and templates to full access", async () => {
      const response = await mcpToolCall(agentId, "create_job", {
        name: "restricted",
        directory: "/tmp",
        prompt: "Original prompt",
      });
      const job = JSON.parse(parseToolText(response.body));
      for (const [tool, args] of [
        ["update_job", { jobId: job.id, fullAccess: true }],
        ["update_template", { templateId: job.templateId, fullAccess: true }],
      ] as const) {
        const result = await mcpToolCall(agentId, tool, args);
        expect(parseToolText(result.body)).toContain("Permission denied");
      }
    });

    it("does not disclose webhook credentials through job lookups", async () => {
      const job = await privilegedJob();
      await ctx.pool.query(
        "UPDATE jobs SET webhook_enabled = true, webhook_secret = 'test-private-credential' WHERE id = $1",
        [job.id]
      );
      for (const args of [
        { jobId: job.id },
        { name: "privileged", directory: "/tmp" },
      ]) {
        const response = await mcpToolCall(agentId, "get_job", args);
        const result = JSON.parse(parseToolText(response.body));
        expect(result.id).toBe(job.id);
        expect(result).not.toHaveProperty("webhookSecret");
        expect(response.body).not.toContain("test-private-credential");
      }
    });

    it("creates, lists, gets, updates, and deletes a job", async () => {
      // create_job
      const createRes = await mcpToolCall(agentId, "create_job", {
        name: "test-job",
        directory: "/tmp",
        prompt: "Do a thing",
      });
      expect(createRes.statusCode).toBe(200);
      const createText = parseToolText(createRes.body);
      const created = JSON.parse(createText);
      expect(created.name).toBe("test-job");
      expect(created.id).toBeTruthy();
      // A create acknowledges ids and name; get_job has the rest.
      expect(created.prompt).toBeUndefined();

      // list_jobs — scoped to /tmp
      const listRes = await mcpToolCall(agentId, "list_jobs", {
        directory: "/tmp",
      });
      expect(listRes.statusCode).toBe(200);
      const listText = parseToolText(listRes.body);
      const jobs = JSON.parse(listText);
      expect(Array.isArray(jobs)).toBe(true);
      expect(jobs.some((j: { name: string }) => j.name === "test-job")).toBe(
        true
      );

      // A job listing carries neither the prompt body nor the webhook secret;
      // get_job is the full record.
      const listedJob = jobs.find(
        (j: { name: string }) => j.name === "test-job"
      );
      expect(listedJob.prompt).toBeUndefined();
      expect(listedJob.promptChars).toBe("Do a thing".length);
      expect("webhookSecret" in listedJob).toBe(false);

      // list_jobs — different directory returns empty
      const listOtherRes = await mcpToolCall(agentId, "list_jobs", {
        directory: "/nonexistent",
      });
      expect(listOtherRes.statusCode).toBe(200);
      const otherJobs = JSON.parse(parseToolText(listOtherRes.body));
      expect(otherJobs).toHaveLength(0);

      // get_job by name
      const getByNameRes = await mcpToolCall(agentId, "get_job", {
        name: "test-job",
        directory: "/tmp",
      });
      expect(getByNameRes.statusCode).toBe(200);
      const gotByName = JSON.parse(parseToolText(getByNameRes.body));
      expect(gotByName.id).toBe(created.id);

      // get_job by ID
      const getByIdRes = await mcpToolCall(agentId, "get_job", {
        jobId: created.id,
      });
      expect(getByIdRes.statusCode).toBe(200);
      const gotById = JSON.parse(parseToolText(getByIdRes.body));
      expect(gotById.name).toBe("test-job");

      // update_job
      const updateRes = await mcpToolCall(agentId, "update_job", {
        jobId: created.id,
        name: "renamed-job",
        directory: "/tmp/mcp-moved",
        prompt: "Do a different thing",
      });
      expect(updateRes.statusCode).toBe(200);
      const updated = JSON.parse(parseToolText(updateRes.body));
      expect(updated.name).toBe("renamed-job");
      const promptOnly = await mcpToolCall(agentId, "update_job", {
        jobId: created.id,
        prompt: "Update after moving out of the caller directory",
      });
      expect(promptOnly.body).not.toContain('"isError":true');
      const relocated = await mcpToolCall(agentId, "get_job", {
        jobId: created.id,
      });
      expect(JSON.parse(parseToolText(relocated.body))).toMatchObject({
        id: created.id,
        name: "renamed-job",
        directory: "/tmp/mcp-moved",
        prompt: "Update after moving out of the caller directory",
      });
      const backingTemplate = await ctx.pool.query(
        "SELECT directory, name FROM templates WHERE id = $1",
        [created.templateId]
      );
      expect(backingTemplate.rows[0]).toEqual({
        directory: "/tmp/mcp-moved",
        name: "renamed-job",
      });

      // delete_job
      const deleteRes = await mcpToolCall(agentId, "delete_job", {
        jobId: created.id,
      });
      expect(deleteRes.statusCode).toBe(200);
      const deleted = JSON.parse(parseToolText(deleteRes.body));
      expect(deleted.id).toBe(created.id);

      // verify it's gone
      const getDeletedRes = await mcpToolCall(agentId, "get_job", {
        jobId: created.id,
      });
      expect(getDeletedRes.statusCode).toBe(200);
      expect(getDeletedRes.body).toContain("not found");
    });

    it("returns error when get_job has neither jobId nor name", async () => {
      const res = await mcpToolCall(agentId, "get_job", {});
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("Provide either jobId or name");
    });

    it("returns error when get_job references nonexistent job", async () => {
      const res = await mcpToolCall(agentId, "get_job", {
        name: "does-not-exist",
        directory: "/tmp",
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("not found");
    });
  });

  // ── Template CRUD ───────────────────────────────────────────────
  describe("template CRUD", () => {
    const agentId = "agt_tmpl_crud";

    beforeEach(async () => {
      await ctx.pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, full_access)
         VALUES ($1, 'tmpl-crud-test', 'claude', 'running', '/tmp', false)`,
        [agentId]
      );
    });

    it("creates, lists, gets, updates, and deletes a template", async () => {
      // create_template
      const createRes = await mcpToolCall(agentId, "create_template", {
        name: "test-template",
        directory: "/tmp",
        prompt: "Hello {{name}}",
        description: "A test template",
      });
      expect(createRes.statusCode).toBe(200);
      const createText = parseToolText(createRes.body);
      const created = JSON.parse(createText);
      expect(created.name).toBe("test-template");
      expect(created.id).toBeTruthy();
      expect(created.prompt).toBeUndefined();

      // Server-applied defaults are one get_template away.
      const afterCreate = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "get_template", {
              templateId: created.id,
            })
          ).body
        )
      );
      expect(afterCreate.callable).toBe(true);
      expect(afterCreate.allowFiles).toBe(true);

      // list_templates — scoped to /tmp
      const listRes = await mcpToolCall(agentId, "list_templates", {
        directory: "/tmp",
      });
      expect(listRes.statusCode).toBe(200);
      const templates = JSON.parse(parseToolText(listRes.body));
      expect(Array.isArray(templates)).toBe(true);
      expect(
        templates.some((t: { name: string }) => t.name === "test-template")
      ).toBe(true);

      // list_templates — different directory returns empty
      const listOtherRes = await mcpToolCall(agentId, "list_templates", {
        directory: "/nonexistent",
      });
      expect(listOtherRes.statusCode).toBe(200);
      const otherTemplates = JSON.parse(parseToolText(listOtherRes.body));
      expect(otherTemplates).toHaveLength(0);

      // get_template by name
      const getByNameRes = await mcpToolCall(agentId, "get_template", {
        name: "test-template",
        directory: "/tmp",
      });
      expect(getByNameRes.statusCode).toBe(200);
      const gotByName = JSON.parse(parseToolText(getByNameRes.body));
      expect(gotByName.id).toBe(created.id);

      // get_template by ID
      const getByIdRes = await mcpToolCall(agentId, "get_template", {
        templateId: created.id,
      });
      expect(getByIdRes.statusCode).toBe(200);
      const gotById = JSON.parse(parseToolText(getByIdRes.body));
      expect(gotById.name).toBe("test-template");

      // update_template
      const updateRes = await mcpToolCall(agentId, "update_template", {
        templateId: created.id,
        description: "Updated description",
        callable: false,
      });
      expect(updateRes.statusCode).toBe(200);
      const updated = JSON.parse(parseToolText(updateRes.body));
      expect(updated.id).toBe(created.id);
      expect(updated.prompt).toBeUndefined();

      const afterUpdate = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "get_template", {
              templateId: created.id,
            })
          ).body
        )
      );
      expect(afterUpdate.description).toBe("Updated description");
      expect(afterUpdate.callable).toBe(false);
      // prompt should be unchanged
      expect(afterUpdate.prompt).toBe("Hello {{name}}");

      // delete_template
      const deleteRes = await mcpToolCall(agentId, "delete_template", {
        templateId: created.id,
      });
      expect(deleteRes.statusCode).toBe(200);
      const deleted = JSON.parse(parseToolText(deleteRes.body));
      expect(deleted.id).toBe(created.id);

      // verify it's gone
      const getDeletedRes = await mcpToolCall(agentId, "get_template", {
        templateId: created.id,
      });
      expect(getDeletedRes.statusCode).toBe(200);
      expect(getDeletedRes.body).toContain("not found");
    });

    it("reports a template's prompt args so callers know what templateArgs to pass", async () => {
      const created = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "create_template", {
              name: "args-template",
              directory: "/tmp",
              prompt: "Review {{D:Target}} for {{D:Concern|required}}.",
            })
          ).body
        )
      );

      const gotById = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "get_template", {
              templateId: created.id,
            })
          ).body
        )
      );
      expect(gotById.promptArgs).toEqual([
        expect.objectContaining({ name: "Target", required: false }),
        expect.objectContaining({ name: "Concern", required: true }),
      ]);

      const listed = JSON.parse(
        parseToolText(
          (await mcpToolCall(agentId, "list_templates", { directory: "/tmp" }))
            .body
        )
      ) as Array<{ name: string; promptArgs?: Array<{ name: string }> }>;
      const fromList = listed.find((t) => t.name === "args-template");
      expect(fromList?.promptArgs?.map((a) => a.name)).toEqual([
        "Target",
        "Concern",
      ]);
    });

    it("omits prompt bodies from list_templates, reporting their size instead", async () => {
      const prompt = "P".repeat(4000);
      await mcpToolCall(agentId, "create_template", {
        name: "bulky-template",
        directory: "/tmp",
        prompt,
      });

      const listed = JSON.parse(
        parseToolText(
          (await mcpToolCall(agentId, "list_templates", { directory: "/tmp" }))
            .body
        )
      ) as Array<{ name: string; prompt?: string; promptChars?: number }>;
      const fromList = listed.find((t) => t.name === "bulky-template");
      expect(fromList).toBeTruthy();
      expect(fromList!.prompt).toBeUndefined();
      expect(fromList!.promptChars).toBe(4000);

      // ...and the full prompt is still one get_template away.
      const got = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "get_template", {
              name: "bulky-template",
              directory: "/tmp",
            })
          ).body
        )
      );
      expect(got.prompt).toBe(prompt);
    });

    it("omits prompt args for a template with no prompt", async () => {
      const created = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "create_template", {
              name: "promptless-template",
              directory: "/tmp",
            })
          ).body
        )
      );

      const got = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "get_template", {
              templateId: created.id,
            })
          ).body
        )
      );
      expect(got.prompt).toBeNull();
      expect(got.promptArgs).toBeUndefined();
    });

    it("returns error when get_template has neither templateId nor name", async () => {
      const res = await mcpToolCall(agentId, "get_template", {});
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("Provide either templateId or name");
    });

    it("returns error when deleting a template referenced by a job", async () => {
      // Create a job (which auto-creates a backing template)
      const createJobRes = await mcpToolCall(agentId, "create_job", {
        name: "job-with-template",
        directory: "/tmp",
        prompt: "test",
      });
      const job = JSON.parse(parseToolText(createJobRes.body));
      expect(job.templateId).toBeTruthy();

      // Try to delete the backing template
      const deleteRes = await mcpToolCall(agentId, "delete_template", {
        templateId: job.templateId,
      });
      expect(deleteRes.statusCode).toBe(200);
      expect(deleteRes.body).toContain("referenced by one or more jobs");
    });

    it("defaults directory to agent cwd when omitted", async () => {
      const createRes = await mcpToolCall(agentId, "create_template", {
        name: "cwd-default-template",
        prompt: "test",
      });
      expect(createRes.statusCode).toBe(200);
      const created = JSON.parse(parseToolText(createRes.body));
      const got = JSON.parse(
        parseToolText(
          (
            await mcpToolCall(agentId, "get_template", {
              templateId: created.id,
            })
          ).body
        )
      );
      expect(got.directory).toBe("/tmp");
    });
  });
});
