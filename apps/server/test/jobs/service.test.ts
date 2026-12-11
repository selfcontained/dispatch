import path from "node:path";
import os from "node:os";
import { loadRunnerDirectory } from "../helpers/runner-host-public.js";

import { testCheckoutRunners } from "../helpers/public-checkout-runner.js";
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
  vi,
} from "vitest";
import type { Pool } from "pg";
import { placementForRunner } from "../helpers/runner-host-public.js";

import { setupTestDb, teardownTestDb, runTestMigrations } from "../db/setup.js";
import { JobService, WebhookNotFoundError } from "../../src/jobs/service.js";
import { JobStore } from "../../src/jobs/store.js";
import type { AgentManager } from "../helpers/agent-manager.js";
import {
  forgetLearnedAgentModels,
  setAgentModelAvailability,
} from "../../src/shared/agent-models.js";

let pool: Pool;

const mockLog = {
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  child: vi.fn(() => mockLog),
  silent: vi.fn(),
  level: "debug",
} as unknown as import("fastify").FastifyBaseLogger;

const mockAgentManager = {
  checkoutReadRunners: () => testCheckoutRunners(),
  getLastEngineActivity: vi.fn(),
  hasOpenTurn: vi.fn(() => true),
  stopAgent: vi.fn(),
  getCommands: vi.fn(() => []),
  createAgent: vi.fn(),
  getAgent: vi.fn(),
  listAgents: vi.fn(() => Promise.resolve([])),
} as unknown as AgentManager;

const mockConfig = {
  agentRuntime: "inert" as const,
  host: "127.0.0.1",
  port: 6767,
} as import("../../src/config.js").AppConfig;

function makeJob(
  store: JobStore,
  overrides: {
    name: string;
    directory: string;
    prompt?: string | null;
    schedule?: string | null;
  }
) {
  return store.createJob({
    name: overrides.name,
    directory: overrides.directory,
    prompt: overrides.prompt !== undefined ? overrides.prompt : "Test prompt",
    schedule: overrides.schedule ?? null,
    timeoutMs: 30_000,
    needsInputTimeoutMs: 30_000,
    fullAccess: false,
    agentType: "claude",
    useWorktree: false,
    baseBranch: null,
    branchName: null,
    autoArchive: true,
    callable: false,
    singleton: true,
    webhookEnabled: false,
    webhookSecret: null,
    enabled: false,
  });
}

function makeRunConfig(name: string) {
  return {
    directory: "/tmp/test",
    name,
    schedule: null,
    timeoutMs: 30_000,
    needsInputTimeoutMs: 30_000,
    notify: { onComplete: [], onError: [], onNeedsInput: [] },
  };
}

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await pool.query("DELETE FROM job_runs");
  await pool.query("DELETE FROM jobs");
  await pool.query(
    "DELETE FROM agents WHERE id LIKE 'agt_cb_%' OR id LIKE 'agt_job_%' OR id LIKE 'agt_wh_%'"
  );
  vi.mocked(mockLog.warn).mockClear();
  vi.mocked(mockAgentManager.createAgent).mockReset();
  vi.mocked(mockAgentManager.getAgent).mockResolvedValue({
    id: "mock",
    status: "running",
  } as Awaited<ReturnType<AgentManager["getAgent"]>>);
});

describe("JobService", () => {
  describe("onRunStateChange callbacks", () => {
    it("fires callbacks and handles errors in individual callbacks", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const events: string[] = [];
      service.onRunStateChange((run) => {
        events.push(`first:${run.status}`);
      });
      service.onRunStateChange(() => {
        throw new Error("callback boom");
      });
      service.onRunStateChange((run) => {
        events.push(`third:${run.status}`);
      });

      const store = new JobStore(pool);
      const job = await makeJob(store, {
        name: "cb-test",
        directory: "/tmp/test-cb",
      });

      // Create a real agent record to satisfy FK constraint
      const agentId = `agt_cb_${Date.now()}`;
      await pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, agent_args, full_access)
         VALUES ($1, 'cb-test-agent', 'claude', 'running', '/tmp', '[]'::jsonb, false)`,
        [agentId]
      );

      const run = await store.createRun(job.id, makeRunConfig("cb-test"));
      await store.attachAgent(run.id, agentId);

      // completeRunForAgent triggers emitRunStateChange
      await service.completeRunForAgent(agentId, {
        status: "completed",
        summary: "All good",
        tasks: [],
      });

      // First and third callbacks should fire even though second threw
      expect(events).toEqual(["first:completed", "third:completed"]);
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        "onRunStateChange callback error"
      );

      await service.shutdown();
    });
  });

  describe("scheduler lifecycle", () => {
    it("starts and stops schedulers for enabled jobs", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "sched-test",
        directory: "/tmp/test-sched",
        schedule: "0 */6 * * *",
      });
      await store.updateJobConfig(job.id, { enabled: true });

      // startSchedulers should pick it up
      await service.startSchedulers();

      // stopAllSchedulers should clean up without error
      await service.shutdown();
    });

    it("startSchedulers is safe to call with no jobs", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      await service.startSchedulers();
      await service.shutdown();
    });
  });

  describe("reconcileActiveRuns", () => {
    it("starts monitors for active runs without crashing", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      await service.reconcileActiveRuns();
      await service.shutdown();
    });
  });

  describe("listJobs with nextRun", () => {
    it("includes nextRun for enabled jobs with schedule", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "next-run-test",
        directory: "/tmp/test-nextrun",
        schedule: "0 12 * * *",
      });
      await store.updateJobConfig(job.id, { enabled: true });

      const jobs = await service.listJobs();
      const found = jobs.find((j) => j.name === "next-run-test");
      expect(found).toBeDefined();
      expect(found!.nextRun).toBeTruthy();
      expect(new Date(found!.nextRun!).getTime()).toBeGreaterThan(Date.now());

      await service.shutdown();
    });

    it("nextRun is null for disabled jobs", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "disabled-test",
        directory: "/tmp/test-disabled",
        schedule: "0 12 * * *",
      });
      await store.updateJobConfig(job.id, { enabled: false });

      const jobs = await service.listJobs();
      const found = jobs.find((j) => j.name === "disabled-test");
      expect(found).toBeDefined();
      expect(found!.nextRun).toBeNull();

      await service.shutdown();
    });
  });

  describe("error paths", () => {
    it.each([
      { callerFullAccess: undefined, fullAccess: false },
      { callerFullAccess: false, fullAccess: false },
      { callerFullAccess: true, fullAccess: false },
      { callerFullAccess: true, fullAccess: true },
    ])(
      "runJob launches an allowed job ($callerFullAccess -> $fullAccess)",
      async ({ callerFullAccess, fullAccess }) => {
        const service = new JobService(
          pool,
          mockAgentManager,
          mockLog,
          mockConfig
        );
        const store = new JobStore(pool);

        const job = await makeJob(store, {
          name: "Rename Test",
          directory: "/tmp/test-rename",
        });

        await store.updateJobConfig(job.id, { fullAccess });
        vi.mocked(mockAgentManager.createAgent).mockImplementation(
          async (_input, options) => {
            const createdAt = new Date().toISOString();
            await pool.query(
              `INSERT INTO agents (id, name, type, status, cwd, agent_args, full_access)
           VALUES ('agt_job_rename', 'job-Rename_Test-placeholder', 'claude', 'running', '/tmp/test-rename', '[]'::jsonb, false)`
            );
            await options?.beforeLaunch?.("agt_job_rename");
            return {
              id: "agt_job_rename",
              name: "job-Rename_Test-placeholder",
              type: "claude",
              status: "running",
              cwd: "/tmp/test-rename",
              createdAt,
              updatedAt: createdAt,
              metadata: null,
              codexArgs: [],
              claudeArgs: [],
              opencodeArgs: [],

              fullAccess: false,
              useWorktree: false,
              worktreePath: null,
              worktreeBranch: null,
              setupPhase: null,
              parentAgentId: null,
              persona: null,
              baseBranch: null,
            } as Awaited<ReturnType<AgentManager["createAgent"]>>;
          }
        );

        const result = await service.runJob({
          jobId:
            (await service.getJobByName("/tmp/test-rename", "Rename Test"))
              ?.id ?? "missing-job",
          wait: false,
          callerFullAccess,
        });

        expect(result.status).toBe("running");
        expect(mockAgentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            jobRunId: result.runId,
            fullAccess,
            name: `job-Rename_Test-${result.runId.slice(0, 8)}`,
            // The Chat launch post gets only the user-authored job prompt.
            launchContext: {
              prompt: "Test prompt",
            },
          }),
          expect.objectContaining({ beforeLaunch: expect.any(Function) })
        );

        await service.completeRunForAgent("agt_job_rename", {
          status: "completed",
          summary: "done",
          tasks: [],
        });
        await service.shutdown();
      }
    );

    it.each([
      [{}, "main staging"],
      [{ branch: "topic", env: "production" }, "topic production"],
      [{ branch: "", env: "" }, " "],
    ])(
      "resolves inline job defaults with overrides %j",
      async (defaultArgs, expected) => {
        const service = new JobService(
          pool,
          mockAgentManager,
          mockLog,
          mockConfig
        );
        try {
          const job = await service.addJob({
            name: `inline-defaults-${crypto.randomUUID()}`,
            directory: "/tmp/inline-defaults",
            prompt:
              "{{D:Branch|default=main}} {{D:Env|default=staging|options=staging,production}}",
          });
          await new JobStore(pool).updateJobConfig(job.id, { defaultArgs });
          // Stop at the agent boundary: verify the prompt without starting a runtime.
          vi.mocked(mockAgentManager.createAgent).mockRejectedValue(
            new Error("test launch boundary")
          );
          await expect(
            service.runJob({ jobId: job.id, wait: false })
          ).rejects.toThrow("test launch boundary");
          expect(mockAgentManager.createAgent).toHaveBeenCalledWith(
            expect.objectContaining({ launchContext: { prompt: expected } }),
            expect.anything()
          );
        } finally {
          await service.shutdown();
        }
      }
    );

    it.each([
      ["{{D:Env|options=dev,prod}}", { env: "other" }, "choose one of"],
      ["{{D:Env|required|default=dev}}", { env: " " }, "Missing required"],
      ["{{D:Env|default=other|options=dev,prod}}", {}, "Invalid default"],
    ])(
      "rejects invalid job arguments before launching: %s",
      async (prompt, defaultArgs, error) => {
        const service = new JobService(
          pool,
          mockAgentManager,
          mockLog,
          mockConfig
        );
        try {
          const job = await service.addJob({
            name: `invalid-inline-${crypto.randomUUID()}`,
            directory: "/tmp/invalid-inline",
            prompt,
          });
          await new JobStore(pool).updateJobConfig(job.id, { defaultArgs });
          await expect(
            service.runJob({ jobId: job.id, wait: false })
          ).rejects.toThrow(error);
          expect(mockAgentManager.createAgent).not.toHaveBeenCalled();
        } finally {
          await service.shutdown();
        }
      }
    );

    it("runJob throws when job has no prompt", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "no-prompt",
        directory: "/tmp/test-noprompt",
        prompt: null,
      });

      await expect(
        service.runJob({
          jobId:
            (await service.getJobByName("/tmp/test-noprompt", "no-prompt"))
              ?.id ?? "missing-job",
        })
      ).rejects.toThrow("no prompt configured");

      await service.shutdown();
    });

    it("removeJob throws when job has active run", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "active-run-test",
        directory: "/tmp/test-activerun",
      });

      await store.createRun(job.id, makeRunConfig("active-run-test"));

      await expect(
        service.removeJob({
          jobId:
            (
              await service.getJobByName(
                "/tmp/test-activerun",
                "active-run-test"
              )
            )?.id ?? "missing-job",
        })
      ).rejects.toThrow("has active run");

      await service.shutdown();
    });
  });

  describe("webhook triggers", () => {
    it("addJob with webhookEnabled generates a secret", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "wh-create-test",
        directory: "/tmp/test-wh-create",
        prompt: "Test prompt",
        webhookEnabled: true,
      });

      expect(job.webhookEnabled).toBe(true);
      expect(job.webhookSecret).toBeTruthy();
      expect(typeof job.webhookSecret).toBe("string");
      expect(job.webhookSecret!.length).toBeGreaterThan(10);

      await service.shutdown();
    });

    it("addJob without webhookEnabled has no secret", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "wh-no-enable",
        directory: "/tmp/test-wh-no-enable",
        prompt: "Test prompt",
      });

      expect(job.webhookEnabled).toBe(false);
      expect(job.webhookSecret).toBeNull();

      await service.shutdown();
    });

    it("updateJob enabling webhook generates a new secret", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "wh-update-test",
        directory: "/tmp/test-wh-update",
        prompt: "Test prompt",
        webhookEnabled: false,
      });

      const updated = await service.updateJob({
        jobId:
          (await service.getJobByName("/tmp/test-wh-update", "wh-update-test"))
            ?.id ?? "missing-job",
        webhookEnabled: true,
      });

      expect(updated.webhookEnabled).toBe(true);
      expect(updated.webhookSecret).toBeTruthy();

      await service.shutdown();
    });

    it("updateJob disabling webhook clears the secret", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "wh-disable-test",
        directory: "/tmp/test-wh-disable",
        prompt: "Test prompt",
        webhookEnabled: true,
      });

      const updated = await service.updateJob({
        jobId:
          (
            await service.getJobByName(
              "/tmp/test-wh-disable",
              "wh-disable-test"
            )
          )?.id ?? "missing-job",
        webhookEnabled: false,
      });

      expect(updated.webhookEnabled).toBe(false);
      expect(updated.webhookSecret).toBeNull();

      await service.shutdown();
    });

    it("updateJob re-enabling webhook does not change existing secret", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const created = await service.addJob({
        name: "wh-reenable-test",
        directory: "/tmp/test-wh-reenable",
        prompt: "Test prompt",
        webhookEnabled: true,
      });
      const originalSecret = created.webhookSecret;

      const updated = await service.updateJob({
        jobId:
          (
            await service.getJobByName(
              "/tmp/test-wh-reenable",
              "wh-reenable-test"
            )
          )?.id ?? "missing-job",
        webhookEnabled: true,
      });

      expect(updated.webhookSecret).toBe(originalSecret);

      await service.shutdown();
    });

    it("runJobByWebhook runs the matching job", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "wh-run-test",
        directory: "/tmp/test-wh-run",
        prompt: "Webhook prompt",
        webhookEnabled: true,
      });

      const agentId = `agt_wh_${Date.now()}`;
      vi.mocked(mockAgentManager.createAgent).mockImplementation(
        async (_input, options) => {
          const createdAt = new Date().toISOString();
          await pool.query(
            `INSERT INTO agents (id, name, type, status, cwd, agent_args, full_access)
           VALUES ($1, 'wh-test-agent', 'claude', 'running', '/tmp/test-wh-run', '[]'::jsonb, false)`,
            [agentId]
          );
          await options?.beforeLaunch?.(agentId);
          return {
            id: agentId,
            name: "wh-test-agent",
            type: "claude",
            status: "running",
            cwd: "/tmp/test-wh-run",
            createdAt,
            updatedAt: createdAt,
            metadata: null,
            codexArgs: [],
            claudeArgs: [],
            opencodeArgs: [],

            fullAccess: false,
            useWorktree: false,
            worktreePath: null,
            worktreeBranch: null,
            setupPhase: null,
            parentAgentId: null,
            persona: null,
            baseBranch: null,
          } as Awaited<ReturnType<AgentManager["createAgent"]>>;
        }
      );

      const result = await service.runJobByWebhook(job.webhookSecret!);

      expect(result.jobId).toBe(job.id);
      expect(result.status).toBe("running");

      const store = new JobStore(pool);
      const run = await store.getRun(result.runId);
      expect(run?.config.triggerSource).toBe("webhook");

      await service.completeRunForAgent(agentId, {
        status: "completed",
        summary: "done",
        tasks: [],
      });
      await service.shutdown();
    });

    it("runJobByWebhook throws WebhookNotFoundError for unknown secret", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await expect(
        service.runJobByWebhook("nonexistent-secret")
      ).rejects.toThrow(WebhookNotFoundError);

      await service.shutdown();
    });

    it("runJobByWebhook throws for disabled webhook", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "wh-disabled-run",
        directory: "/tmp/test-wh-disabled-run",
        prompt: "Test prompt",
        webhookEnabled: true,
      });
      const secret = job.webhookSecret!;

      await service.updateJob({
        jobId:
          (
            await service.getJobByName(
              "/tmp/test-wh-disabled-run",
              "wh-disabled-run"
            )
          )?.id ?? "missing-job",
        webhookEnabled: false,
      });

      await expect(service.runJobByWebhook(secret)).rejects.toThrow(
        WebhookNotFoundError
      );

      await service.shutdown();
    });
  });

  it.each(["local", "runner-jobs"])(
    "creates, edits and runs a repository-only project job on %s",
    async (runner) => {
      const id = `job-repository-${runner}`;
      await pool.query(
        "INSERT INTO projects(id,name,repo_root,repository) VALUES($1,'Repository job',NULL,$2) ON CONFLICT(id) DO NOTHING",
        [id, `https://github.com/job-fixture/${runner}`]
      );
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      try {
        const job = await service.addJob({
          name: `repository-${runner}`,
          directory: "",
          projectId: id,
          runner,
          prompt: "Repository work",
          useWorktree: true,
          baseBranch: "main",
          branchName: "feature/job",
        });
        expect(job.directory).toBe("");
        expect(
          (
            await pool.query("SELECT project_id FROM templates WHERE id = $1", [
              job.templateId,
            ])
          ).rows[0].project_id
        ).toBe(id);
        const edited = await service.updateJob({
          jobId: job.id,
          directory: "",
          name: `repository-${runner}-edited`,
        });
        expect(edited.directory).toBe("");
        expect((await service.getJobByName("", edited.name, runner))?.id).toBe(
          job.id
        );
        vi.mocked(mockAgentManager.createAgent).mockResolvedValue({
          id: "agt_job_repository",
          status: "running",
          cwd: "/managed/checkout",
        } as never);
        await service.runJob({ jobId: job.id, wait: false });
        expect(mockAgentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: "",
            projectId: id,
            placement: placementForRunner(runner),
            useWorktree: true,
            worktreeBranch: "feature/job",
          }),
          expect.anything()
        );
      } finally {
        await service.shutdown();
      }
    }
  );

  it.each([
    [null, false],
    ["another-runner", false],
    [null, true],
    ["another-runner", true],
  ] as const)(
    "preserves the saved folder runner on settings save with default %s and project %s",
    async (nextDefault, hasProject) => {
      const { rows: original } = await pool.query(
        "SELECT id,name,built_in,revoked_at FROM runner_registrations"
      );
      const builtin = original.find((row) => row.built_in)!.id;
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      try {
        if (hasProject)
          await pool.query(
            "INSERT INTO projects(id,name,repo_root) VALUES('saved-folder-project','Saved folder project','/tmp/saved-folder-default') ON CONFLICT(id) DO NOTHING"
          );
        const job = await service.addJob({
          name: `saved-folder-${nextDefault ?? "none"}-${hasProject}`,
          ...(hasProject && { projectId: "saved-folder-project" }),
          directory: "/tmp/saved-folder-default",
          runner: builtin,
          prompt: "Keep the saved placement",
        });
        await loadRunnerDirectory({
          query: async () => ({
            rows: original.map((row) => ({
              ...row,
              default_runner_id: nextDefault,
            })),
          }),
        } as never);
        const saved = await service.updateJob({
          jobId: job.id,
          directory: job.directory,
          schedule: "0 9 * * *",
        });
        expect(saved.directory).toBe(job.directory);
        for (const [table, id] of [
          ["jobs", job.id],
          ["templates", job.templateId],
        ]) {
          const { rows } = await pool.query(
            "SELECT location FROM " + table + " WHERE id=$1",
            [id]
          );
          expect(rows[0].location).toEqual({
            runner: builtin,
            path: job.directory,
          });
        }
      } finally {
        await loadRunnerDirectory(pool);
        await service.shutdown();
      }
    }
  );

  describe("addJob validation", () => {
    it("rejects invalid cron expression", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await expect(
        service.addJob({
          name: "bad-cron",
          directory: "/tmp/test-bad-cron",
          prompt: "Test",
          schedule: "invalid cron",
        })
      ).rejects.toThrow(
        'Job "bad-cron" has an invalid cron expression: "invalid cron"'
      );

      await service.shutdown();
    });

    it("rejects enabled without schedule", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await expect(
        service.addJob({
          name: "no-sched-enabled",
          directory: "/tmp/test-no-sched",
          prompt: "Test",
          enabled: true,
        })
      ).rejects.toThrow("needs a schedule");

      await service.shutdown();
    });

    it("treats empty string schedule as null", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "empty-sched",
        directory: "/tmp/test-empty-sched",
        prompt: "Test",
        schedule: "",
      });

      expect(job.schedule).toBeNull();
      await service.shutdown();
    });

    it("creates a backing template for the job", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "template-test",
        directory: "/tmp/test-template",
        prompt: "My prompt",
        agentType: "codex",
        useWorktree: true,
      });

      expect(job.templateId).toBeTruthy();

      const { rows } = await pool.query(
        "SELECT * FROM templates WHERE id = $1",
        [job.templateId]
      );
      expect(rows.length).toBe(1);
      expect(rows[0].prompt).toBe("My prompt");
      expect(rows[0].agent_type).toBe("codex");
      expect(rows[0].use_worktree).toBe(true);

      await service.shutdown();
    });

    it.each([
      " ~ ",
      " ~/saved/../space name/ ",
      " relative/../folder ",
      "/tmp/a//b/../c/",
      "/",
      "/tmp/backslash\\",
    ])("stores job path bytes exactly as main for %j", async (directory) => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      try {
        const job = await service.addJob({
          name: "directory-parity",
          directory,
          prompt: "p",
        });
        const trimmed = directory.trim();
        const expanded =
          trimmed === "~"
            ? os.homedir()
            : trimmed.startsWith("~/")
              ? path.join(os.homedir(), trimmed.slice(2))
              : trimmed;
        const resolved = path.resolve(expanded);
        const mainStored = resolved.replace(/[\\/]+$/, "") || resolved;
        expect(Buffer.from(job.directory)).toEqual(Buffer.from(mainStored));
      } finally {
        await service.shutdown();
      }
    });

    it("uses provided defaults for optional fields", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "defaults-test",
        directory: "/tmp/test-defaults",
        prompt: "p",
        timeoutMs: 60_000,
        needsInputTimeoutMs: 120_000,
        autoArchive: false,
        singleton: false,
        callable: true,
      });

      expect(job.timeoutMs).toBe(60_000);
      expect(job.needsInputTimeoutMs).toBe(120_000);
      expect(job.autoArchive).toBe(false);
      expect(job.singleton).toBe(false);
      expect(job.callable).toBe(true);

      await service.shutdown();
    });
  });

  describe("updateJob validation and logic", () => {
    it("rolls back job settings and retains the scheduler when a template move conflicts", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      try {
        await pool.query(
          "INSERT INTO projects (id, name, repo_root) VALUES ('atomic-project', 'Atomic', '/tmp/atomic-target')"
        );
        await service.addJob({
          name: "atomic",
          directory: "/tmp/atomic-target",
          prompt: "Other",
        });
        const original = await service.addJob({
          name: "atomic",
          directory: "/tmp/atomic-source",
          prompt: "Original",
          schedule: "*/30 * * * *",
          enabled: true,
        });
        expect(service.getRuntimeMetrics().scheduledJobs).toBe(1);
        await expect(
          service.updateJob({
            jobId: original.id,
            projectId: "atomic-project",
            schedule: "*/15 * * * *",
            enabled: false,
          })
        ).rejects.toThrow(/already exists/);
        const saved = await new JobStore(pool).getJob(original.id);
        expect(saved).toMatchObject({
          schedule: original.schedule,
          enabled: true,
        });
        expect(service.getRuntimeMetrics().scheduledJobs).toBe(1);
        const template = await pool.query(
          "SELECT directory, project_id FROM templates WHERE id=$1",
          [original.templateId]
        );
        expect(template.rows[0]).toEqual({
          directory: original.directory,
          project_id: null,
        });
      } finally {
        await service.shutdown();
      }
    });

    it("rejects invalid cron on update", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "upd-bad-cron",
        directory: "/tmp/test-upd-cron",
        prompt: "Test",
      });

      await expect(
        service.updateJob({
          jobId:
            (await service.getJobByName("/tmp/test-upd-cron", "upd-bad-cron"))
              ?.id ?? "missing-job",
          schedule: "not a cron",
        })
      ).rejects.toThrow(
        'Job "upd-bad-cron" has an invalid cron expression: "not a cron"'
      );

      await service.shutdown();
    });

    it("rejects enabling without schedule on update", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "upd-no-sched",
        directory: "/tmp/test-upd-no-sched",
        prompt: "Test",
      });

      await expect(
        service.updateJob({
          jobId:
            (
              await service.getJobByName(
                "/tmp/test-upd-no-sched",
                "upd-no-sched"
              )
            )?.id ?? "missing-job",
          enabled: true,
        })
      ).rejects.toThrow("needs a schedule");

      await service.shutdown();
    });

    it("rejects duplicate name on rename", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "original-a",
        directory: "/tmp/test-rename-dup",
        prompt: "A",
      });
      await service.addJob({
        name: "original-b",
        directory: "/tmp/test-rename-dup",
        prompt: "B",
      });

      await expect(
        service.updateJob({
          jobId:
            (await service.getJobByName("/tmp/test-rename-dup", "original-a"))
              ?.id ?? "missing-job",
          name: "original-b",
        })
      ).rejects.toThrow("already exists");

      await service.shutdown();
    });

    it.each([
      ["opencode", undefined],
      ["claude", undefined],
      ["codex", true],
    ] as const)(
      "updates the job and its backing template with the saved access setting from %s to Antigravity (%s)",
      async (agentType, fullAccess) => {
        const service = new JobService(
          pool,
          mockAgentManager,
          mockLog,
          mockConfig
        );
        try {
          const job = await service.addJob({
            name: `switch-${agentType}`,
            directory: "/tmp/test-job-access",
            prompt: "Task",
            agentType,
            fullAccess: true,
          });
          const updated = await service.updateJob({
            jobId: job.id,
            agentType: "antigravity",
            fullAccess,
          });
          expect(updated).toMatchObject({
            agentType: "antigravity",
            fullAccess: fullAccess ?? true,
          });
          const { rows } = await pool.query(
            "SELECT agent_type, full_access FROM templates WHERE id=$1",
            [job.templateId]
          );
          expect(rows[0]).toEqual({
            agent_type: "antigravity",
            full_access: fullAccess ?? true,
          });
        } finally {
          await service.shutdown();
        }
      }
    );

    it("propagates config changes to backing template", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "prop-test",
        directory: "/tmp/test-prop",
        prompt: "Original",
        agentType: "claude",
      });

      await service.updateJob({
        jobId:
          (await service.getJobByName("/tmp/test-prop", "prop-test"))?.id ??
          "missing-job",
        prompt: "Updated prompt",
        agentType: "codex",
        fullAccess: true,
      });

      const { rows } = await pool.query(
        "SELECT * FROM templates WHERE id = $1",
        [job.templateId]
      );
      expect(rows[0].prompt).toBe("Updated prompt");
      expect(rows[0].agent_type).toBe("codex");
      expect(rows[0].full_access).toBe(true);

      await service.shutdown();
    });

    it("stops scheduler when disabling via updateJob", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "sched-disable",
        directory: "/tmp/test-sched-dis",
        prompt: "Test",
        schedule: "0 */6 * * *",
        enabled: true,
      });

      const updated = await service.updateJob({
        jobId:
          (await service.getJobByName("/tmp/test-sched-dis", "sched-disable"))
            ?.id ?? "missing-job",
        enabled: false,
      });

      expect(updated.enabled).toBe(false);
      await service.shutdown();
    });
  });

  describe("enableJob / disableJob", () => {
    it("enableJob throws when job has no schedule", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await service.addJob({
        name: "enable-no-sched",
        directory: "/tmp/test-enable-nosched",
        prompt: "Test",
      });

      await expect(
        service.enableJob({
          jobId:
            (
              await service.getJobByName(
                "/tmp/test-enable-nosched",
                "enable-no-sched"
              )
            )?.id ?? "missing-job",
        })
      ).rejects.toThrow("no schedule configured");

      await service.shutdown();
    });

    it("enableJob rejects too-frequent schedule", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "enable-freq",
        directory: "/tmp/test-enable-freq",
        schedule: "* * * * *",
      });

      await expect(
        service.enableJob({
          jobId:
            (await service.getJobByName("/tmp/test-enable-freq", "enable-freq"))
              ?.id ?? "missing-job",
        })
      ).rejects.toThrow();

      await service.shutdown();
    });

    it("enableJob succeeds with valid schedule", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      await makeJob(store, {
        name: "enable-valid",
        directory: "/tmp/test-enable-valid",
        schedule: "0 */6 * * *",
      });

      const updated = await service.enableJob({
        jobId:
          (await service.getJobByName("/tmp/test-enable-valid", "enable-valid"))
            ?.id ?? "missing-job",
      });

      expect(updated.enabled).toBe(true);
      await service.shutdown();
    });

    it("disableJob stops scheduler and marks disabled", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "disable-test",
        directory: "/tmp/test-disable",
        schedule: "0 */6 * * *",
      });
      await store.updateJobConfig(job.id, { enabled: true });

      const updated = await service.disableJob({
        jobId:
          (await service.getJobByName("/tmp/test-disable", "disable-test"))
            ?.id ?? "missing-job",
      });

      expect(updated.enabled).toBe(false);
      await service.shutdown();
    });
  });

  describe("removeJob", () => {
    it("removes job and cleans up backing template", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const job = await service.addJob({
        name: "remove-clean",
        directory: "/tmp/test-remove-clean",
        prompt: "Test",
      });
      const templateId = job.templateId!;

      const removed = await service.removeJob({
        jobId:
          (await service.getJobByName("/tmp/test-remove-clean", "remove-clean"))
            ?.id ?? "missing-job",
      });

      expect(removed.id).toBe(job.id);

      const { rows } = await pool.query(
        "SELECT * FROM templates WHERE id = $1",
        [templateId]
      );
      expect(rows.length).toBe(0);

      await service.shutdown();
    });

    it("throws for non-existent job", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await expect(
        service.removeJob({
          jobId:
            (await service.getJobByName("/tmp/test-ghost", "ghost"))?.id ??
            "missing-job",
        })
      ).rejects.toThrow("not found");

      await service.shutdown();
    });
  });

  describe("runJob singleton enforcement", () => {
    it("throws when singleton job already has active run", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "singleton-test",
        directory: "/tmp/test-singleton",
      });

      await store.createRun(job.id, {
        ...makeRunConfig("singleton-test"),
        triggerSource: "manual",
        autoArchive: true,
      });

      await expect(
        service.runJob({
          jobId:
            (
              await service.getJobByName(
                "/tmp/test-singleton",
                "singleton-test"
              )
            )?.id ?? "missing-job",
        })
      ).rejects.toThrow("already has active run");

      await service.shutdown();
    });
  });

  describe("runJob crash on agent spawn", () => {
    it("marks run as crashed when agent creation fails", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      await makeJob(store, {
        name: "crash-spawn",
        directory: "/tmp/test-crash",
      });

      vi.mocked(mockAgentManager.createAgent).mockRejectedValue(
        new Error("tmux exploded")
      );

      await expect(
        service.runJob({
          jobId:
            (await service.getJobByName("/tmp/test-crash", "crash-spawn"))
              ?.id ?? "missing-job",
        })
      ).rejects.toThrow("failed to start: tmux exploded");

      const runs = await store.listRunsForJob(
        (await store.getJobByDirectoryAndName(
          "/tmp/test-crash",
          "crash-spawn"
        ))!.id
      );
      expect(runs[0].status).toBe("crashed");

      await service.shutdown();
    });
  });

  describe("listRunsForJob", () => {
    it("returns job and runs", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const store = new JobStore(pool);

      const job = await makeJob(store, {
        name: "list-runs",
        directory: "/tmp/test-list-runs",
      });
      await store.createRun(job.id, {
        ...makeRunConfig("list-runs"),
        triggerSource: "manual",
        autoArchive: true,
      });

      const result = await service.listRunsForJob({
        jobId:
          (await service.getJobByName("/tmp/test-list-runs", "list-runs"))
            ?.id ?? "missing-job",
      });

      expect(result.job.id).toBe(job.id);
      expect(result.runs.length).toBe(1);

      await service.shutdown();
    });

    it("throws for non-existent job", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      await expect(
        service.listRunsForJob({
          jobId:
            (await service.getJobByName("/tmp/nope", "nope"))?.id ??
            "missing-job",
        })
      ).rejects.toThrow("not found");

      await service.shutdown();
    });
  });

  describe("getStats", () => {
    it("returns stats and recent runs", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );

      const result = await service.getStats();

      expect(result).toHaveProperty("stats");
      expect(result).toHaveProperty("recentRuns");
      expect(result.stats).toHaveProperty("totalRuns");
      expect(result.stats).toHaveProperty("successCount");
      expect(result.stats).toHaveProperty("failureCount");
      expect(result.stats).toHaveProperty("daily");
      expect(Array.isArray(result.recentRuns)).toBe(true);

      await service.shutdown();
    });
  });

  describe("a model turned off in settings", () => {
    afterEach(() => forgetLearnedAgentModels());

    it("keeps running and saving an existing job, but can't be newly set", async () => {
      const service = new JobService(
        pool,
        mockAgentManager,
        mockLog,
        mockConfig
      );
      const base = { directory: "/tmp/test-model-filter", prompt: "Go" };
      const saved = await service.addJob({
        ...base,
        name: "saved",
        model: "haiku",
      });
      const other = await service.addJob({ ...base, name: "other" });
      setAgentModelAvailability("claude", {
        autoEnable: true,
        disabled: ["haiku"],
        unseen: [],
        known: null,
      });

      const edited = await service.updateJob({
        jobId: saved.id,
        model: "haiku",
        timeoutMs: 90_000,
      });
      expect(edited.model).toBe("haiku");
      await expect(
        service.updateJob({ jobId: other.id, model: "haiku" })
      ).rejects.toThrow("turned off");
      await expect(
        service.addJob({ ...base, name: "new", model: "haiku" })
      ).rejects.toThrow("turned off");

      // Stop at the launch: what it was asked to launch is what matters.
      vi.mocked(mockAgentManager.createAgent).mockRejectedValue(
        new Error("not launching in a test")
      );
      await service.runJob({ jobId: saved.id }).catch(() => {});
      expect(mockAgentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ model: "haiku" }),
        expect.anything()
      );
      await service.shutdown();
    });
  });
});
