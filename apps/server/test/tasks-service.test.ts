import { defaultRunnerId } from "./helpers/runner-host-public.js";
import { resolveSavedTarget } from "./helpers/runner-host-public.js";
import { placementForRunner } from "./helpers/runner-host-public.js";
import { readRepositoryRoot } from "./helpers/task-scope.js";
import { teachKnownSeedCatalogs } from "./helpers/model-catalog-validation.js";
import { beforeEach as beforeKnownCatalog } from "vitest";
beforeKnownCatalog(teachKnownSeedCatalogs);
import { launchPersonaScope } from "../src/personas/persona-scope.js";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import { registerTaskRoutes } from "../src/routes/tasks.js";
import { registerProjectRoutes } from "../src/routes/projects.js";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  stat,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startupFileUpload } from "../src/routes/agent-startup.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Pool } from "pg";
import { TaskStore } from "../src/tasks/store.js";

import {
  buildTaskBriefing,
  mergeLinks,
  TaskError,
  TaskService,
  type TaskAgentInfo,
  type TaskLaunchRequest,
} from "../src/tasks/service.js";
import type { TemplateRecord } from "../src/templates/store.js";
import * as personaResolution from "../src/personas/resolve.js";
import { TemplateService } from "../src/templates/service.js";
import type { AgentRecord } from "../src/agents/types.js";
import { registerTaskTools } from "../src/shared/mcp/task-tools.js";
import {
  forgetLearnedAgentModels,
  setAgentModelAvailability,
} from "../src/shared/agent-models.js";
import { agentTaskProject, taskScopeInput } from "./helpers/task-scope.js";
import { chatUrlSchema } from "../src/chat/validation.js";
const resolveRepoRoot = async (cwd: string) => {
  const { inspectAgentCheckout } =
    await import("./helpers/public-checkout-runner.js");
  const { testCheckoutRunners } =
    await import("./helpers/public-checkout-runner.js");
  const { defaultRunnerPlacement } =
    await import("./helpers/runner-host-public.js");
  const agent = {
    id: "repository-key",
    cwd,
    worktreePath: null,
    workspacePath: null,
    placement: defaultRunnerPlacement(),
  };
  const result = await inspectAgentCheckout(
    agent,
    { kind: "roots" },
    testCheckoutRunners(agent)
  );
  if (result.kind !== "roots" || !result.repositoryRoot)
    throw new Error("Not a repository");
  return result.repositoryRoot;
};
import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";

let pool: Pool;
let filesRoot: string;

const REPO = "/repo/tasks";
const TEMPLATE_ID = "tpl_tasks";
const OTHER_TEMPLATE_ID = "tpl_elsewhere";
const FULL_TEMPLATE_ID = "tpl_full";

let projectId: string;
let otherProjectId: string;
let agents: Map<string, TaskAgentInfo>;
let launches: TaskLaunchRequest[];
let launchFails: string | null;
/** When set, launches wait for it before creating their agent. */
let launchGate: Promise<void> | null;
let launchEntered: (() => void) | null;
let posts: Array<{ streamId: string; input: Record<string, unknown> }>;
let agentPosts: Array<{
  agentId: string;
  input: Record<string, unknown>;
  opts: Record<string, unknown>;
}>;
let postFails: boolean;
let withdrawals: Array<{ streamId: string; agentId: string }>;
let withdrawFails: boolean;
let published: Array<{ type: string; projectId: string; taskId?: string }>;
let service: TaskService;
let agentSeq = 0;

function template(
  overrides: Partial<TemplateRecord> & { id: string }
): TemplateRecord {
  return {
    name: "Builder",
    projectId,
    directory: REPO,
    agentType: "claude",
    model: null,
    prompt: "Build {{D:Task ID}}",
    ...overrides,
  } as TemplateRecord;
}

async function insertAgent(
  id: string,
  status = "running",
  name = "Agent " + id
): Promise<void> {
  await pool.query(
    `INSERT INTO agents (id, name, cwd, status) VALUES ($1, $2, '/tmp', $3)`,
    [id, name, status]
  );
  agents.set(id, { id, name, status, projectId });
}

function build(
  storageRoot = filesRoot,
  overrides: Partial<ConstructorParameters<typeof TaskService>[0]> = {}
): TaskService {
  return new TaskService({
    readRepositoryRoot,
    pool,
    filesRoot: storageRoot,
    getAgent: async (id) => agents.get(id) ?? null,
    getTemplate: async (id) =>
      id === TEMPLATE_ID
        ? template({ id })
        : id === OTHER_TEMPLATE_ID
          ? template({ id, projectId: otherProjectId })
          : id === FULL_TEMPLATE_ID
            ? template({ id, fullAccess: true })
            : null,
    launchTemplate: async (input) => {
      launches.push(input);
      launchEntered?.();
      if (launchGate) await launchGate;
      if (launchFails) throw new Error(launchFails);
      const id = `agt_launch_${++agentSeq}`;
      await insertAgent(id, "running", "Builder");
      return { id } as AgentRecord;
    },
    chat: {
      closeStream: async () => {},
      releaseStream: () => {},
      withdrawDeliveries: async (streamId: string, agentId: string) => {
        withdrawals.push({ streamId, agentId });
        if (withdrawFails) throw new Error("in flight");
        return () => {};
      },
      sendUserPost: (async (
        streamId: string,
        input: Record<string, unknown>
      ) => {
        if (postFails) throw new Error("inert");
        posts.push({ streamId, input });
        return {
          block: {
            id: `00000000-0000-4000-8000-${String(posts.length).padStart(12, "0")}`,
          },
          delivered: null,
          held: false,
        };
      }) as never,
      post: (async (
        agentId: string,
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => {
        agentPosts.push({ agentId, input, opts });
        return { id: "reply-block" };
      }) as never,
    },
    publishUiEvent: (event) => published.push(event),
    log: { warn: vi.fn(), info: vi.fn() },
    personaScope: (target) =>
      launchPersonaScope({ checkoutReadRunners: () => ({}) } as never, target),
    ...overrides,
  });
}

beforeAll(async () => {
  filesRoot = await mkdtemp(path.join(tmpdir(), "task-attachments-test-"));
  pool = await setupTestDb();
  await runTestMigrations();
});

afterAll(async () => {
  await teardownTestDb();
  await rm(filesRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await pool.query("DELETE FROM tasks");
  await pool.query("DELETE FROM task_columns");
  await pool.query("DELETE FROM agents");
  await pool.query("DELETE FROM projects");
  projectId = (
    await pool.query(
      `INSERT INTO projects (id, name, repo_root, color) VALUES (gen_random_uuid(), 'Tasks', $1, '#336699') RETURNING id`,
      [REPO]
    )
  ).rows[0].id;
  otherProjectId = (
    await pool.query(
      `INSERT INTO projects (id, name, repo_root, color) VALUES (gen_random_uuid(), 'Other', '/repo/other', '#336699') RETURNING id`
    )
  ).rows[0].id;
  agents = new Map();
  launches = [];
  launchFails = null;
  launchGate = null;
  launchEntered = null;
  posts = [];
  agentPosts = [];
  postFails = false;
  withdrawals = [];
  withdrawFails = false;
  published = [];
  service = build();
});

async function columnId(key: string): Promise<string> {
  const board = await service.getBoard(projectId);
  return board.columns.find((c) => c.key === key)!.id;
}

async function withTrigger(
  key: string,
  trigger: Record<string, unknown> = {}
): Promise<string> {
  const id = await columnId(key);
  await service.updateColumn(id, {
    trigger: { templateId: TEMPLATE_ID, ...trigger },
  });
  return id;
}

const USER = { kind: "user" } as const;

describe("relative task ordering", () => {
  it("serializes numeric rank writes with a relative reorder paused after reading siblings", async () => {
    const tasks = [];
    for (const [position, title] of ["a", "b", "c", "d"].entries())
      tasks.push(
        await service.createTask({ projectId, title, position }, USER)
      );
    let reached!: () => void;
    let release!: () => void;
    const selected = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalReorder = TaskStore.prototype.reorderTask;
    const originalLock = TaskStore.prototype.lockColumn;
    let watchingNumeric = false;
    let numericLockRequested = false;
    const lockSpy = vi
      .spyOn(TaskStore.prototype, "lockColumn")
      .mockImplementation(function (this: TaskStore, ...args) {
        if (watchingNumeric) numericLockRequested = true;
        return originalLock.apply(this, args);
      });
    const reorderSpy = vi
      .spyOn(TaskStore.prototype, "reorderTask")
      .mockImplementation(function (
        this: TaskStore,
        id,
        columnId,
        beforeId,
        db
      ) {
        const gatedDb = new Proxy(db, {
          get(target, key) {
            if (key === "query")
              return async (...args: unknown[]) => {
                const result = await Reflect.apply(target.query, target, args);
                if (
                  typeof args[0] === "string" &&
                  args[0].includes("SELECT id FROM tasks WHERE column_id")
                ) {
                  reached();
                  await gate;
                }
                return result;
              };
            return Reflect.get(target, key);
          },
        });
        return originalReorder.call(this, id, columnId, beforeId, gatedDb);
      });
    let numericDone = false;
    const relative = build().updateTask(
      tasks[3]!.id,
      { beforeId: tasks[2]!.id },
      USER
    );
    let numeric: ReturnType<TaskService["updateTask"]> | undefined;
    try {
      await selected;
      watchingNumeric = true;
      numeric = build()
        .updateTask(tasks[0]!.id, { position: 10 }, USER)
        .then((task) => {
          numericDone = true;
          return task;
        });
      await vi.waitFor(() =>
        expect(numericDone || numericLockRequested).toBe(true)
      );
      expect(numericDone).toBe(false);
      release();
      await Promise.all([relative, numeric]);
      expect(
        (await service.getBoard(projectId)).tasks.map((task) => task.id)
      ).toEqual([tasks[1]!.id, tasks[3]!.id, tasks[2]!.id, tasks[0]!.id]);
      expect((await service.requireTask(tasks[0]!.id)).position).toBe(10);
    } finally {
      release();
      await Promise.allSettled([relative, ...(numeric ? [numeric] : [])]);
      reorderSpy.mockRestore();
      lockSpy.mockRestore();
    }
  });

  it("rejects self/foreign anchors atomically and gives relative order precedence over numeric positions", async () => {
    const a = await service.createTask(
      { projectId, title: "a", position: 0 },
      USER
    );
    const b = await service.createTask(
      { projectId, title: "b", position: 1 },
      USER
    );
    const foreign = await service.createTask(
      { projectId, title: "foreign", columnId: await columnId("ready") },
      USER
    );
    for (const beforeId of [a.id, foreign.id, "missing"]) {
      await expect(
        service.updateTask(
          a.id,
          { beforeId, title: "changed", position: -99 },
          USER
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(await service.requireTask(a.id)).toMatchObject({
        title: "a",
        position: 0,
      });
    }
    await service.updateTask(
      a.id,
      { beforeId: null, title: "changed", position: -99 },
      USER
    );
    expect(
      (await service.getBoard(projectId)).tasks
        .filter((task) => task.columnId === a.columnId)
        .map((task) => task.id)
    ).toEqual([b.id, a.id]);
    expect(await service.requireTask(a.id)).toMatchObject({
      title: "changed",
      position: 1,
    });
  });

  it("serializes opposing relative moves and sibling reorders without deadlocking", async () => {
    const backlog = await columnId("backlog");
    const ready = await columnId("ready");
    const a = await service.createTask(
      { projectId, title: "a", columnId: backlog },
      USER
    );
    const b = await service.createTask(
      { projectId, title: "b", columnId: ready },
      USER
    );
    const sibling = await service.createTask(
      { projectId, title: "sibling", columnId: backlog },
      USER
    );
    await Promise.all([
      build().updateTask(a.id, { columnId: ready, beforeId: null }, USER),
      build().updateTask(b.id, { columnId: backlog, beforeId: null }, USER),
      build().updateTask(
        sibling.id,
        { columnId: backlog, beforeId: null },
        USER
      ),
    ]);
    expect(await service.requireTask(a.id)).toMatchObject({ columnId: ready });
    expect(await service.requireTask(b.id)).toMatchObject({
      columnId: backlog,
    });
    const tasks = (await service.getBoard(projectId)).tasks.filter(
      (task) => task.columnId === backlog
    );
    expect(new Set(tasks.map((task) => task.position)).size).toBe(tasks.length);
  });

  it("persists insertions across tied and exhausted positions without launching on same-column reorder", async () => {
    const ready = await withTrigger("ready");
    const tasks = [];
    for (const title of ["a", "b", "c", "d"])
      tasks.push(
        await service.createTask(
          { projectId, title, columnId: ready, position: 1 },
          USER
        )
      );
    const original = (await service.getBoard(projectId)).tasks.map(
      (task) => task.id
    );
    const moving = original[3]!;
    await pool.query("UPDATE tasks SET position = $2 WHERE id = $1", [
      moving,
      1 + Number.EPSILON,
    ]);
    for (let n = 0; n < 60; n++) {
      await service.updateTask(
        moving,
        { columnId: ready, beforeId: original[1]! },
        USER
      );
      expect(
        (await service.getBoard(projectId)).tasks.map((task) => task.id)
      ).toEqual([original[0], moving, original[1], original[2]]);
      await service.updateTask(
        moving,
        { columnId: ready, beforeId: null },
        USER
      );
      expect(
        (await service.getBoard(projectId)).tasks.map((task) => task.id)
      ).toEqual(original);
    }
    expect(launches).toHaveLength(0);
    const before = (await service.getBoard(projectId)).tasks;
    await expect(
      service.updateTask(moving, { beforeId: "missing" }, USER)
    ).rejects.toMatchObject({ status: 400 });
    expect((await service.getBoard(projectId)).tasks).toEqual(before);
  });
});

describe("column capacity", () => {
  it("defaults to unlimited, validates limits, and allows lowering/removing them", async () => {
    const id = await columnId("ready");
    expect(
      (await service.getBoard(projectId)).columns.find((c) => c.id === id)
    ).toMatchObject({ capacity: null, activeTaskCount: 0 });
    for (const capacity of [0, -1, 1.5, NaN, Infinity, 2147483648]) {
      await expect(
        service.updateColumn(id, { capacity })
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        service.createColumn(projectId, { name: "Invalid", capacity })
      ).rejects.toMatchObject({ status: 400 });
    }
    const custom = await service.createColumn(projectId, {
      name: "Limited",
      capacity: 2147483647,
    });
    expect(custom).toMatchObject({ capacity: 2147483647, activeTaskCount: 0 });
    await service.createTask({ projectId, title: "one", columnId: id }, USER);
    await service.createTask({ projectId, title: "two", columnId: id }, USER);
    expect(await service.updateColumn(id, { capacity: 1 })).toMatchObject({
      capacity: 1,
      activeTaskCount: 2,
    });
    await expect(
      service.createTask({ projectId, title: "three", columnId: id }, USER)
    ).rejects.toMatchObject({
      code: "column_capacity_exceeded",
      extra: { count: 2, limit: 1 },
    });
    expect(await service.updateColumn(id, { capacity: null })).toMatchObject({
      capacity: null,
      activeTaskCount: 2,
    });
    await service.createTask({ projectId, title: "three", columnId: id }, USER);
  });

  it.each(["create", "move", "restore"] as const)(
    "serializes the last slot for %s across separate service instances",
    async (entry) => {
      const id = await columnId("ready");
      const tasks =
        entry === "create"
          ? []
          : await Promise.all(
              Array.from({ length: 8 }, (_, i) =>
                service.createTask(
                  {
                    projectId,
                    title: `task ${i}`,
                    ...(entry === "restore" ? { columnId: id } : {}),
                  },
                  USER
                )
              )
            );
      if (entry === "restore")
        for (const task of tasks) await service.archiveTask(task.id, USER);
      await service.updateColumn(id, { capacity: 1 });
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => {
          const instance = build();
          return entry === "create"
            ? instance.createTask(
                { projectId, title: `task ${i}`, columnId: id },
                USER
              )
            : entry === "move"
              ? instance.updateTask(tasks[i]!.id, { columnId: id }, USER)
              : instance.restoreTask(tasks[i]!.id, USER);
        })
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failures = results.filter((r) => r.status === "rejected");
      expect(failures).toHaveLength(7);
      for (const result of failures)
        if (result.status === "rejected")
          expect(result.reason).toMatchObject({
            status: 409,
            code: "column_capacity_exceeded",
            extra: {
              column: { id, key: "ready", name: "Ready" },
              count: 1,
              limit: 1,
            },
          });
      expect(
        (await service.getBoard(projectId)).columns.find((c) => c.id === id)
          ?.activeTaskCount
      ).toBe(1);
    }
  );

  it.each([1, null] as const)(
    "serializes a queued limit change to %s before admission",
    async (capacity) => {
      const id = await columnId("ready");
      await service.createTask(
        { projectId, title: "occupied", columnId: id },
        USER
      );
      await service.updateColumn(id, {
        capacity: capacity === null ? 1 : null,
      });
      const blocker = await pool.connect();
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT id FROM task_columns WHERE id = $1 FOR NO KEY UPDATE",
        [id]
      );
      const waitForBlocked = async (count: number) => {
        await vi.waitFor(async () => {
          const result = await pool.query(
            "SELECT count(*)::integer AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%task_columns%'"
          );
          expect(result.rows[0].n).toBeGreaterThanOrEqual(count);
        });
      };
      let updated: Promise<unknown> | undefined;
      let entrant: Promise<unknown> | undefined;
      try {
        updated = build().updateColumn(id, { capacity });
        await waitForBlocked(1);
        entrant = build()
          .createTask({ projectId, title: "entrant", columnId: id }, USER)
          .catch((error) => error);
        await waitForBlocked(2);
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      await updated;
      const result = await entrant;
      if (capacity === 1)
        expect(result).toMatchObject({
          code: "column_capacity_exceeded",
          extra: { count: 1, limit: 1 },
        });
      else expect(result).toMatchObject({ title: "entrant", columnId: id });
      expect(
        (await service.getBoard(projectId)).columns.find((c) => c.id === id)
      ).toMatchObject({ capacity, activeTaskCount: capacity === 1 ? 1 : 2 });
    }
  );

  it("HTTP validates capacities and returns the stable conflict payload", async () => {
    const app = Fastify();
    await app.register(fastifyMultipart);
    await registerTaskRoutes(app, {
      taskService: service,
      projectAgentForClient: (agent) => ({ ...agent }),
    });
    try {
      for (const capacity of [0, -1, 1.5, "1", 2147483648, true]) {
        const result = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${projectId}/task-columns`,
          payload: { name: "Invalid", capacity },
        });
        expect(result.statusCode).toBe(400);
      }
      const created = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projectId}/task-columns`,
        payload: { name: "HTTP limited", capacity: 1 },
      });
      expect(created.statusCode).toBe(200);
      const column = created.json();
      expect(column).toMatchObject({ capacity: 1, activeTaskCount: 0 });
      const first = await app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        payload: { projectId, title: "first", columnId: column.id },
      });
      expect(first.statusCode).toBe(200);
      const rejected = await app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        payload: { projectId, title: "second", columnId: column.id },
      });
      expect(rejected.statusCode).toBe(409);
      expect(rejected.json()).toMatchObject({
        code: "column_capacity_exceeded",
        column: { id: column.id, key: column.key, name: column.name },
        count: 1,
        limit: 1,
      });
      const invalidUpdate = await app.inject({
        method: "PATCH",
        url: `/api/v1/task-columns/${column.id}`,
        payload: { capacity: 0 },
      });
      expect(invalidUpdate.statusCode).toBe(400);
      const removed = await app.inject({
        method: "PATCH",
        url: `/api/v1/task-columns/${column.id}`,
        payload: { capacity: null },
      });
      expect(removed.json()).toMatchObject({
        capacity: null,
        activeTaskCount: 1,
      });
    } finally {
      await app.close();
    }
  });

  it("MCP exposes unfiltered counts and preserves conflict details", async () => {
    await insertAgent("agt_capacity_tool", "idle");
    const call = tools("agt_capacity_tool", projectId);
    const id = await columnId("ready");
    await service.updateColumn(id, { capacity: 1 });
    await service.createTask(
      { projectId, title: "occupied", columnId: id },
      USER
    );
    const listed = await call("task_list", { assignedToMe: true });
    expect(listed.structuredContent).toMatchObject({
      tasks: [],
      columnCapacity: expect.arrayContaining([
        expect.objectContaining({ id, capacity: 1, activeTaskCount: 1 }),
      ]),
    });
    const rejected = await call("task_create", {
      title: "refused",
      column: "ready",
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: "column_capacity_exceeded",
        column: { id, key: "ready", name: "Ready" },
        count: 1,
        limit: 1,
      },
    });
  });

  it("counts active tasks regardless of archived view and isolates columns/projects", async () => {
    const id = await columnId("ready");
    const archived = await service.createTask(
      { projectId, title: "archived", columnId: id },
      USER
    );
    await service.archiveTask(archived.id, USER);
    await service.updateColumn(id, { capacity: 1 });
    await service.createTask(
      { projectId, title: "active", columnId: id },
      USER
    );
    expect(
      (await service.getBoard(projectId, { archived: true })).columns.find(
        (c) => c.id === id
      )
    ).toMatchObject({ activeTaskCount: 1, capacity: 1 });
    await service.createTask({ projectId, title: "another column" }, USER);
    const other = await service.resolveColumnKey(otherProjectId, "ready");
    await service.updateColumn(other.id, { capacity: 1 });
    await service.createTask(
      {
        projectId: otherProjectId,
        title: "another project",
        columnId: other.id,
      },
      USER
    );
  });

  it("permits edits, reorders, exits, archive, and repeated restore while full", async () => {
    const id = await columnId("ready");
    const task = await service.createTask(
      { projectId, title: "one", columnId: id },
      USER
    );
    await service.updateColumn(id, { capacity: 1 });
    expect(
      await service.updateTask(
        task.id,
        { title: "edited", columnId: id, position: -10 },
        USER
      )
    ).toMatchObject({ title: "edited", position: -10 });
    await service.restoreTask(task.id, USER);
    await service.archiveTask(task.id, USER);
    await service.restoreTask(task.id, USER);
    await service.updateTask(
      task.id,
      { columnId: await columnId("backlog") },
      USER
    );
    expect(
      (await service.getBoard(projectId)).columns.find((c) => c.id === id)
        ?.activeTaskCount
    ).toBe(0);
  });

  it("rejects before edits, assignment, events, files or triggers; admitted Ready to In progress fires once", async () => {
    const ready = await columnId("ready");
    const progress = await withTrigger("in_progress", { fireOnCreate: true });
    const occupant = await service.createTask(
      { projectId, title: "occupied", columnId: progress },
      USER
    );
    const task = await service.createTask(
      { projectId, title: "queued", columnId: ready },
      USER
    );
    await service.updateColumn(progress, { capacity: 1 });
    await insertAgent("agt_capacity", "idle");
    const before = await service.getTaskDetail(task.id);
    const launchesBefore = launches.length;
    const postsBefore = posts.length;
    const publishedBefore = published.length;
    const refusal = { status: 409, code: "column_capacity_exceeded" };
    await expect(
      service.updateTask(
        task.id,
        {
          columnId: progress,
          title: "mutated",
          assignedAgentId: "agt_capacity",
          links: [{ kind: "url", url: "https://example.com", label: "link" }],
        },
        USER
      )
    ).rejects.toMatchObject(refusal);
    await expect(
      service.createTask(
        { projectId, title: "rejected", columnId: progress },
        USER,
        {
          startupFiles: [
            startupFileUpload(
              "capacity.txt",
              "capacity.txt",
              Buffer.from("file")
            ),
          ],
        }
      )
    ).rejects.toMatchObject(refusal);
    expect(await service.getTaskDetail(task.id)).toEqual(before);
    expect(launches).toHaveLength(launchesBefore);
    expect(posts).toHaveLength(postsBefore);
    expect(published).toHaveLength(publishedBefore);
    expect(
      await readdir(path.join(filesRoot, "tasks")).catch(() => [])
    ).toEqual([]);
    await service.archiveTask(occupant.id, USER);
    await Promise.all([
      build().updateTask(task.id, { columnId: progress }, USER),
      build().updateTask(task.id, { columnId: progress }, USER),
    ]);
    expect(launches).toHaveLength(launchesBefore + 1);
    expect(
      (await service.getTaskDetail(task.id)).events.filter(
        (e) => e.kind === "moved"
      )
    ).toHaveLength(1);
    expect((await service.requireTask(task.id)).assignedAgentId).toBeTruthy();
  });

  it("concurrent restores of one task consume one slot and emit one event", async () => {
    const id = await columnId("ready");
    const task = await service.createTask(
      { projectId, title: "archived", columnId: id },
      USER
    );
    await service.archiveTask(task.id, USER);
    await service.updateColumn(id, { capacity: 1 });
    await Promise.all(
      Array.from({ length: 8 }, () => build().restoreTask(task.id, USER))
    );
    expect(
      (await service.getTaskDetail(task.id)).events.filter(
        (e) => e.kind === "restored"
      )
    ).toHaveLength(1);
    expect(
      (await service.getBoard(projectId)).columns.find((c) => c.id === id)
        ?.activeTaskCount
    ).toBe(1);
  });

  it("rechecks a restore whose task was concurrently restored and moved elsewhere", async () => {
    const source = await columnId("ready");
    const destination = await columnId("in_progress");
    const task = await service.createTask(
      { projectId, title: "restore race", columnId: source },
      USER
    );
    await service.archiveTask(task.id, USER);
    await service.updateColumn(destination, { capacity: 1 });
    let entered!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = TaskStore.prototype.lockColumn;
    // Pause one instance after its initial task read. All reads, locks and
    // mutations still run on real PostgreSQL; another instance wins the race.
    const spy = vi
      .spyOn(TaskStore.prototype, "lockColumn")
      .mockImplementationOnce(async function (this: TaskStore, id, db) {
        entered();
        await gate;
        return original.call(this, id, db);
      });
    const restoring = build().restoreTask(task.id, USER);
    try {
      await paused;
      await build().restoreTask(task.id, USER);
      await build().updateTask(task.id, { columnId: destination }, USER);
    } finally {
      release();
      spy.mockRestore();
    }
    expect(await restoring).toMatchObject({
      columnId: destination,
      archivedAt: null,
    });
    expect(
      (await service.getTaskDetail(task.id)).events.filter(
        (e) => e.kind === "restored"
      )
    ).toHaveLength(1);
    expect(
      (await service.getBoard(projectId)).columns.find(
        (c) => c.id === destination
      )?.activeTaskCount
    ).toBe(1);
  });

  it.each([false, true])(
    "guards a trigger installed during paused admission (assignee changed: %s)",
    async (assignDuringAdmission) => {
      const source = await columnId("ready");
      const destination = await columnId("in_progress");
      await service.updateColumn(destination, { capacity: 1 });
      const task = await service.createTask(
        { projectId, title: "protected", columnId: source },
        USER
      );
      await insertAgent("agt_working_capacity", "running", "Working builder");
      if (!assignDuringAdmission)
        await service.updateTask(
          task.id,
          { assignedAgentId: "agt_working_capacity" },
          USER
        );
      let entered!: () => void;
      let release!: () => void;
      const paused = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const original = TaskStore.prototype.lockColumn;
      const spy = vi
        .spyOn(TaskStore.prototype, "lockColumn")
        .mockImplementationOnce(async function (this: TaskStore, id, db) {
          entered();
          await gate;
          return original.call(this, id, db);
        });
      const moving = build()
        .updateTask(
          task.id,
          { columnId: destination, title: "refused edit" },
          USER
        )
        .catch((error) => error);
      try {
        await paused;
        await build().updateColumn(destination, {
          trigger: { templateId: TEMPLATE_ID },
        });
        if (assignDuringAdmission)
          await build().updateTask(
            task.id,
            { assignedAgentId: "agt_working_capacity" },
            USER
          );
        const before = await service.getTaskDetail(task.id);
        const publishedBefore = published.length;
        const postsBefore = posts.length;
        release();
        expect(await moving).toMatchObject({
          status: 409,
          code: "agent_working",
          extra: {
            agent: { id: "agt_working_capacity", name: "Working builder" },
          },
        });
        expect(await service.getTaskDetail(task.id)).toEqual(before);
        expect(launches).toHaveLength(0);
        expect(published).toHaveLength(publishedBefore);
        expect(posts).toHaveLength(postsBefore);
        agents.set("agt_working_capacity", {
          ...agents.get("agt_working_capacity")!,
          status: "stopped",
        });
        expect(
          await build().updateTask(
            task.id,
            { columnId: destination, confirmRelaunch: true },
            USER
          )
        ).toMatchObject({ columnId: destination });
        expect(launches).toHaveLength(1);
        expect(
          (await service.getTaskDetail(task.id)).events.filter(
            (event) => event.kind === "moved"
          )
        ).toHaveLength(1);
      } finally {
        release();
        spy.mockRestore();
      }
    }
  );

  it("opposing moves and completion-column updates use compatible lock order", async () => {
    const a = await columnId("ready");
    const b = await columnId("in_progress");
    await service.updateColumn(a, { capacity: 2 });
    await service.updateColumn(b, { capacity: 2 });
    const first = await service.createTask(
      { projectId, title: "a", columnId: a },
      USER
    );
    const second = await service.createTask(
      { projectId, title: "b", columnId: b },
      USER
    );
    await Promise.all([
      build().updateTask(first.id, { columnId: b }, USER),
      build().updateTask(second.id, { columnId: a }, USER),
      build().updateColumn(a, { isDone: true }),
      build().updateColumn(b, { isDone: true }),
    ]);
    const board = await service.getBoard(projectId);
    expect(board.columns.filter((c) => c.isDone)).toHaveLength(1);
    expect(board.columns.find((c) => c.id === a)?.activeTaskCount).toBe(1);
    expect(board.columns.find((c) => c.id === b)?.activeTaskCount).toBe(1);
  });

  it("completion bulk archive frees capacity and preserves completion timestamps", async () => {
    const id = await columnId("done");
    await service.updateColumn(id, { capacity: 1 });
    const task = await service.createTask(
      { projectId, title: "done", columnId: id },
      USER
    );
    expect(task.completedAt).toBeTruthy();
    await service.archiveColumn(projectId, id, USER);
    const next = await service.createTask(
      { projectId, title: "next", columnId: id },
      USER
    );
    await expect(service.restoreTask(task.id, USER)).rejects.toMatchObject({
      code: "column_capacity_exceeded",
    });
    expect((await service.requireTask(task.id)).completedAt).toBe(
      task.completedAt
    );
    await service.archiveTask(next.id, USER);
    expect((await service.restoreTask(task.id, USER)).completedAt).toBe(
      task.completedAt
    );
  });
});

describe("columns", () => {
  it("seeds the default columns once", async () => {
    const first = await service.getBoard(projectId);
    expect(first.columns.map((c) => [c.key, c.isDone])).toEqual([
      ["backlog", false],
      ["ready", false],
      ["in_progress", false],
      ["in_review", false],
      ["done", true],
    ]);
    await Promise.all([
      service.getBoard(projectId),
      service.getBoard(projectId),
    ]);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM task_columns WHERE project_id = $1",
      [projectId]
    );
    expect(rows[0].n).toBe(5);
  });

  it("404s an unknown project", async () => {
    await expect(service.getBoard("nope")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("derives a unique key from the name", async () => {
    await service.getBoard(projectId);
    const a = await service.createColumn(projectId, { name: "QA Check" });
    const b = await service.createColumn(projectId, { name: "QA check!" });
    expect(a.key).toBe("qa_check");
    expect(b.key).toBe("qa_check_2");
    expect(a.position).toBe(5);
    await expect(
      service.createColumn(projectId, { name: "x", key: "backlog" })
    ).rejects.toMatchObject({ status: 409, code: "column_key_taken" });
  });

  it("keeps a single done column", async () => {
    const review = await columnId("in_review");
    await service.updateColumn(review, { isDone: true });
    const board = await service.getBoard(projectId);
    expect(board.columns.filter((c) => c.isDone).map((c) => c.key)).toEqual([
      "in_review",
    ]);
    const created = await service.createColumn(projectId, {
      name: "Shipped",
      isDone: true,
    });
    const after = await service.getBoard(projectId);
    expect(after.columns.filter((c) => c.isDone).map((c) => c.id)).toEqual([
      created.id,
    ]);
  });

  it("refuses to delete a column that holds tasks", async () => {
    const backlog = await columnId("backlog");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await expect(service.deleteColumn(backlog)).rejects.toMatchObject({
      status: 409,
      code: "column_not_empty",
    });
    await service.deleteTask(task.id);
    await service.deleteColumn(backlog);
    const board = await service.getBoard(projectId);
    expect(board.columns.map((c) => c.key)).not.toContain("backlog");
  });

  it("validates the trigger's template and model", async () => {
    const ready = await columnId("ready");
    await expect(
      service.updateColumn(ready, { trigger: { templateId: "missing" } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.updateColumn(ready, {
        trigger: { templateId: OTHER_TEMPLATE_ID },
      })
    ).rejects.toThrow(/another project/);
    await expect(
      service.updateColumn(ready, {
        trigger: { templateId: TEMPLATE_ID, model: "no-such-model" },
      })
    ).rejects.toMatchObject({ status: 400 });
    const column = await service.updateColumn(ready, {
      trigger: { templateId: TEMPLATE_ID },
    });
    expect(column.trigger).toEqual({
      templateId: TEMPLATE_ID,
      agentType: null,
      model: null,
      effort: null,
      assign: true,
      fireOnCreate: false,
    });
  });
});

describe("tasks", () => {
  it("creates at the top of the column, first column by default", async () => {
    const a = await service.createTask({ projectId, title: "a" }, USER);
    const b = await service.createTask({ projectId, title: "b" }, USER);
    expect(a.columnId).toBe(await columnId("backlog"));
    expect(b.position).toBeLessThan(a.position);
    expect(b.createdBy).toEqual({ kind: "user" });
  });

  it("sets and clears completedAt with the done column", async () => {
    const task = await service.createTask({ projectId, title: "a" }, USER);
    const done = await service.updateTask(
      task.id,
      { columnId: await columnId("done") },
      USER
    );
    expect(done.completedAt).not.toBeNull();
    const back = await service.updateTask(
      task.id,
      { columnId: await columnId("ready") },
      USER
    );
    expect(back.completedAt).toBeNull();
  });

  it("lists by assigned agent alone", async () => {
    await insertAgent("agt_a");
    const task = await service.createTask({ projectId, title: "a" }, USER);
    await service.createTask({ projectId, title: "b" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    const listed = await service.listTasks({ assignedAgentId: "agt_a" });
    expect(listed.map((t) => t.id)).toEqual([task.id]);
    await expect(service.listTasks({})).rejects.toBeInstanceOf(TaskError);
  });

  it("publishes task.changed on every write", async () => {
    const ready = await columnId("ready");
    published = [];
    const task = await service.createTask({ projectId, title: "a" }, USER);
    await service.updateTask(task.id, { title: "b" }, USER);
    await service.updateTask(task.id, { columnId: ready }, USER);
    await service.deleteTask(task.id);
    expect(published).toEqual([
      { type: "task.changed", projectId, taskId: task.id },
      { type: "task.changed", projectId, taskId: task.id },
      { type: "task.changed", projectId, taskId: task.id },
      { type: "task.changed", projectId, taskId: task.id },
    ]);
    await service.updateColumn(ready, { name: "Up next" });
    expect(published.at(-1)).toEqual({ type: "task.changed", projectId });
  });
});

describe("triggers", () => {
  it("validates trigger effort against the effective model, not the CLI default", async () => {
    const { setLearnedAgentModels, forgetLearnedAgentModels } =
      await import("../src/shared/agent-models.js");
    setLearnedAgentModels(
      "claude",
      [
        { id: "a", label: "A", effort: [{ value: "low", name: "Low" }] },
        { id: "b", label: "B", effort: [{ value: "max", name: "Max" }] },
      ],
      "a"
    );
    service = build({
      getTemplate: async (id) =>
        template({ id, agentType: "claude", model: "a", effort: null }),
    });
    try {
      await expect(
        withTrigger("ready", { model: "b", effort: "max" })
      ).resolves.toBeTruthy();
      await expect(
        withTrigger("ready", { model: "b", effort: "low" })
      ).rejects.toThrow(/not supported/);
    } finally {
      forgetLearnedAgentModels();
    }
  });
  it("drops inherited effort when the trigger selects another runtime", async () => {
    service = build({
      getTemplate: async (id) =>
        template({ id, agentType: "claude", effort: "max" }),
    });
    const ready = await withTrigger("ready", {
      agentType: "opencode",
      assign: false,
    });
    const task = await service.createTask(
      { projectId, title: "Different runtime" },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[0]?.resolvedTemplate?.effort).toBeNull();
  });

  it.each([
    [undefined, "high"],
    ["medium", "medium"],
  ] as const)(
    "resolves trigger effort %s and records the actual launch",
    async (effort, expected) => {
      service = build(filesRoot, {
        getTemplate: async (id) => template({ id, effort: "high" }),
        launchTemplate: async (input) => {
          launches.push(input);
          const id = `agt_effort_${++agentSeq}`;
          await insertAgent(id);
          return { id, effort: input.resolvedTemplate?.effort } as AgentRecord;
        },
      });
      const ready = await withTrigger("ready", { effort, assign: false });
      const board = await service.getBoard(projectId);
      expect(board.columns.find((c) => c.id === ready)?.trigger?.effort).toBe(
        effort ?? null
      );
      const task = await service.createTask(
        { projectId, title: "Effort task" },
        USER
      );
      await service.updateTask(task.id, { columnId: ready }, USER);
      expect(launches[0]?.resolvedTemplate?.effort).toBe(expected);
      const event = (await service.getTaskDetail(task.id)).events.find(
        (e) => e.kind === "trigger_launched"
      );
      expect(event?.data).toMatchObject({
        configuration: { effort: expected },
      });
    }
  );

  it("records the resolved global effort returned by the launcher", async () => {
    service = build(filesRoot, {
      launchTemplate: async () => {
        const id = `agt_effort_${++agentSeq}`;
        await insertAgent(id);
        return { id, effort: "medium" } as AgentRecord;
      },
    });
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      { projectId, title: "Default effort task" },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    const event = (await service.getTaskDetail(task.id)).events.find(
      (e) => e.kind === "trigger_launched"
    );
    expect(event?.data).toMatchObject({ configuration: { effort: "medium" } });
  });

  it("fires once per entry, never on an edit inside the column", async () => {
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask({ projectId, title: "Fix it" }, USER);
    await service.updateTask(task.id, { columnId: ready }, USER);
    await service.updateTask(task.id, { title: "Fix it now" }, USER);
    await service.updateTask(task.id, { columnId: ready, position: 3 }, USER);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      templateId: TEMPLATE_ID,
      projectId,
      args: { "task id": task.id, "task title": "Fix it", "task body": "" },
    });
    expect(launches[0]!.appendix).toContain("## Dispatch task");
    const detail = await service.getTaskDetail(task.id);
    expect(detail.events.map((e) => e.kind)).toEqual([
      "created",
      "moved",
      "trigger_launching",
      "trigger_launched",
      "updated",
    ]);
    expect(detail.assignedAgentId).toBeNull();
  });

  it.each(["trigger", "manual"])(
    "uses a short task name for a %s launch",
    async (mode) => {
      const ready = await withTrigger("ready");
      const task = await service.createTask(
        { projectId, title: "Implement task agent names across launch paths" },
        USER
      );
      if (mode === "trigger")
        await service.updateTask(task.id, { columnId: ready }, USER);
      else
        await service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER);
      expect(launches[0]!.name).toBe(
        "Implement task agent names across launch…"
      );
      expect(launches[0]!.appendix).toContain(
        "As your first act, please call the `rename_session` MCP tool"
      );
    }
  );

  it("legacy triggers without a location preserve the template runner through manual and triggered launches", async () => {
    const cwd = "";
    const saved = template({
      id: TEMPLATE_ID,
      ...resolveSavedTarget(cwd, { runner: "runner-test", projectId }),
      useWorktree: false,
    });
    const createAgent = vi.fn(async () => {
      const id = `agt_launch_${++agentSeq}`;
      await insertAgent(id, "running", "Builder");
      return { id } as AgentRecord;
    });
    const templates = new TemplateService(
      pool,
      { createAgent } as never,
      { info: vi.fn() } as never
    );
    service = build(filesRoot, {
      getTemplate: async (id) => (id === TEMPLATE_ID ? saved : null),
      launchTemplate: async (input) =>
        (await templates.launchTemplate(input)).agent,
    });
    const ready = await columnId("ready");
    await service.store.updateColumn(ready, {
      trigger: {
        templateId: TEMPLATE_ID,
        agentType: null,
        model: null,
        assign: false,
        fireOnCreate: false,
      },
    });
    const task = await service.createTask(
      { projectId, title: "Run on the enrolled runner" },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    await service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER);
    expect(createAgent).toHaveBeenCalledTimes(2);
    for (const args of createAgent.mock.calls)
      expect(args).toEqual([
        expect.objectContaining({
          cwd,
          placement: placementForRunner("runner-test"),
          projectId,
          templateId: TEMPLATE_ID,
        }),
      ]);
  });

  it.each(["local", "runner-test"])(
    "launches a repository-only task project through its %s template and column trigger",
    async (runner) => {
      await pool.query(
        "UPDATE projects SET repo_root = NULL, repository = $2 WHERE id = $1",
        [projectId, "https://github.com/tasks/repository-only"]
      );
      const saved = template({
        id: TEMPLATE_ID,
        ...resolveSavedTarget("", {
          runner: runner === "local" ? defaultRunnerId() : runner,
          projectId,
        }),
        useWorktree: true,
        baseBranch: "main",
        branchName: "feature/task-repository",
      });
      const createAgent = vi.fn(async () => {
        const id = `agt_repository_${++agentSeq}`;
        await insertAgent(id, "running", "Repository builder");
        return { id } as AgentRecord;
      });
      const templates = new TemplateService(
        pool,
        { createAgent } as never,
        { info: vi.fn() } as never
      );
      service = build(filesRoot, {
        getTemplate: async (id) => (id === TEMPLATE_ID ? saved : null),
        launchTemplate: async (input) =>
          (await templates.launchTemplate(input)).agent,
      });
      const ready = await columnId("ready");
      await service.updateColumn(ready, {
        trigger: {
          templateId: TEMPLATE_ID,
          assign: false,
          runner: runner === "local" ? defaultRunnerId() : runner,
        },
      });
      const task = await service.createTask(
        { projectId, title: "Launch from repository task" },
        USER
      );
      await service.updateTask(task.id, { columnId: ready }, USER);
      await service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER);
      expect(createAgent).toHaveBeenCalledTimes(2);
      for (const args of createAgent.mock.calls)
        expect(args).toEqual([
          expect.objectContaining({
            cwd: "",
            projectId,
            placement: placementForRunner(
              runner === "local" ? defaultRunnerId() : runner
            ),
            templateId: TEMPLATE_ID,
            useWorktree: true,
            baseBranch: "main",
            worktreeBranch: "feature/task-repository",
          }),
        ]);
    }
  );

  it.each(["local", "offline-fixture"])(
    "stores only runner %s and resolves its project folder at launch",
    async (runner) => {
      const ready = await columnId("ready");
      const saved = await service.updateColumn(ready, {
        trigger: {
          templateId: TEMPLATE_ID,
          assign: false,
          runner: runner === "local" ? defaultRunnerId() : runner,
        },
      });
      expect(saved.trigger?.location).toEqual({
        runner: runner === "local" ? defaultRunnerId() : runner,
      });
      const task = await service.createTask(
        { projectId, title: "Own runner" },
        USER
      );
      await service.updateTask(task.id, { columnId: ready }, USER);
      expect(launches[0]!.resolvedTemplate?.directory).toBe(
        runner === "local" ? REPO : ""
      );
    }
  );

  it("ignores old branch-only directory and location path fields when launching and drops them on save", async () => {
    const ready = await columnId("ready");
    await pool.query(
      "UPDATE task_columns SET trigger = $2::jsonb WHERE id = $1",
      [
        ready,
        JSON.stringify({
          templateId: TEMPLATE_ID,
          agentType: null,
          model: null,
          assign: false,
          fireOnCreate: false,
          directory: "/obsolete-directory",
          location: { runner: defaultRunnerId(), path: "/obsolete-path" },
        }),
      ]
    );
    const task = await service.createTask(
      { projectId, title: "Read old location" },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[0]!.resolvedTemplate?.directory).toBe(REPO);
    const saved = await service.updateColumn(ready, {
      trigger: { templateId: TEMPLATE_ID, assign: false },
    });
    expect(saved.trigger).not.toHaveProperty("directory");
    expect(saved.trigger?.location).toEqual({ runner: defaultRunnerId() });
  });

  it("a new untargeted trigger follows its template after the template directory changes", async () => {
    let directory = "/template-before-trigger-save";
    service = build(filesRoot, {
      getTemplate: async (id) => template({ id, directory }),
    });
    const ready = await columnId("ready");
    const saved = await service.updateColumn(ready, {
      trigger: { templateId: TEMPLATE_ID, assign: false },
    });
    expect(saved.trigger).not.toHaveProperty("location");
    directory = "/template-moved-after-trigger-save";
    const task = await service.createTask(
      { projectId, title: "Follow the template" },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[0]!.resolvedTemplate?.directory).toBe(directory);
    expect((await service.requireColumn(ready)).trigger).not.toHaveProperty(
      "location"
    );
  });

  it("an explicit trigger target survives an edit without target fields", async () => {
    const ready = await columnId("ready");
    const saved = await service.updateColumn(ready, {
      trigger: { templateId: TEMPLATE_ID, runner: "offline-fixture" },
    });
    const edited = await service.updateColumn(ready, {
      trigger: { templateId: TEMPLATE_ID, assign: false },
    });
    expect(edited.trigger?.location).toEqual(saved.trigger?.location);
  });

  it("HTTP accepts the optional runner and ignores the removed directory input", async () => {
    const ready = await columnId("ready");
    const app = Fastify();
    await registerTaskRoutes(app, {
      taskService: service,
      projectAgentForClient: (agent) => agent,
    });
    try {
      const result = await app.inject({
        method: "PATCH",
        url: `/api/v1/task-columns/${ready}`,
        payload: {
          trigger: {
            templateId: TEMPLATE_ID,
            runner: "offline-http-fixture",
            directory: "~",
          },
        },
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().trigger.location).toEqual({
        runner: "offline-http-fixture",
      });
    } finally {
      await app.close();
    }
  });

  it("launches a prompt-less persona template with the briefing as its prompt", async () => {
    // This test isolates prompt composition; discovery is validated separately.
    const persona = vi
      .spyOn(personaResolution, "resolvePersona")
      .mockResolvedValue({ body: "Build" } as never);
    const prompted: Array<string | undefined> = [];
    const promptless = template({
      id: TEMPLATE_ID,
      prompt: null,
      persona: "builder",
    });
    const templates = new TemplateService(
      {} as never,
      {
        createAgent: async (input: { initialPrompt?: string }) => {
          prompted.push(input.initialPrompt);
          const id = `agt_launch_${++agentSeq}`;
          await insertAgent(id, "running", "Builder");
          return { id } as AgentRecord;
        },
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(templates.store, "getTemplate").mockResolvedValue(promptless);
    service = build(filesRoot, {
      getTemplate: async (id) => (id === TEMPLATE_ID ? promptless : null),
      launchTemplate: async (input) =>
        (await templates.launchTemplate(input)).agent,
    });
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      { projectId, title: "Ship it", body: "Acceptance: it ships." },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(prompted).toHaveLength(1);
    expect(prompted[0]).toMatch(/^## Dispatch task/);
    expect(prompted[0]).toContain(task.id);
    expect(prompted[0]).toContain("Acceptance: it ships.");
    const detail = await service.getTaskDetail(task.id);
    expect(detail.events.map((e) => e.kind)).not.toContain("trigger_failed");

    // A manual launch takes the same path.
    await service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER);
    expect(prompted).toHaveLength(2);
    expect(prompted[1]).toMatch(/^## Dispatch task/);
    expect(prompted[1]).toContain(task.id);
    persona.mockRestore();
  });

  it("always appends the task briefing, assigning or not", async () => {
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      { projectId, title: "Ship it", body: "Acceptance: it ships." },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[0]!.appendix).toContain(task.id);
    expect(launches[0]!.appendix).toContain("Ship it");
    expect(launches[0]!.appendix).toContain("Acceptance: it ships.");
    expect(launches[0]!.appendix).toContain(
      'Columns: backlog → ready (you are here; launches "Builder") → in_progress'
    );
  });

  it("removes an agent from the task, unassigning it if current", async () => {
    await insertAgent("agt_a", "stopped");
    await insertAgent("agt_idle", "stopped");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_idle" }, USER);
    const afterPast = await service.removeAgent(task.id, "agt_a", USER);
    expect(afterPast.assignedAgentId).toBe("agt_idle");
    expect(afterPast.agents.map((a) => a.agentId)).toEqual(["agt_idle"]);
    const afterCurrent = await service.removeAgent(task.id, "agt_idle", USER);
    expect(afterCurrent.assignedAgentId).toBeNull();
    expect(afterCurrent.agents).toEqual([]);
    // Anything of the task still queued at either agent was taken back first.
    expect(withdrawals).toEqual([
      { streamId: task.id, agentId: "agt_a" },
      { streamId: task.id, agentId: "agt_idle" },
    ]);
    expect(afterCurrent.events.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["agent_removed", "unassigned"])
    );
    await expect(
      service.removeAgent(task.id, "agt_a", USER)
    ).rejects.toMatchObject({ status: 400 });
  });

  it("keeps the agent on the task while a delivery to it is in flight", async () => {
    await insertAgent("agt_a");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    withdrawFails = true;
    await expect(
      service.removeAgent(task.id, "agt_a", USER)
    ).rejects.toMatchObject({ status: 409, code: "delivery_in_flight" });
    const detail = await service.getTaskDetail(task.id);
    expect(detail.assignedAgentId).toBe("agt_a");
    expect(detail.agents.map((a) => a.agentId)).toEqual(["agt_a"]);
  });

  it("fires on create only with fireOnCreate", async () => {
    const ready = await withTrigger("ready");
    await service.createTask({ projectId, title: "t", columnId: ready }, USER);
    expect(launches).toHaveLength(0);
    await withTrigger("ready", { fireOnCreate: true });
    const task = await service.createTask(
      { projectId, title: "t2", columnId: ready },
      USER
    );
    expect(launches).toHaveLength(1);
    expect(task.assignedAgentId).toMatch(/^agt_launch_/);
    expect(task.launching).toBeNull();
    expect(
      (await service.getTaskDetail(task.id)).events.map((e) => e.kind)
    ).toEqual(
      expect.arrayContaining([
        "created",
        "trigger_launching",
        "trigger_launched",
      ])
    );
  });

  it.each(["stopped", "archived"])(
    "permits reassignment after the old assignee is %s",
    async (status) => {
      await insertAgent("agt_old", status);
      await insertAgent("agt_new", "running");
      const task = await service.createTask(
        { projectId, title: "handoff" },
        USER
      );
      await service.updateTask(task.id, { assignedAgentId: "agt_old" }, USER);
      expect(
        (
          await service.updateTask(
            task.id,
            { assignedAgentId: "agt_new" },
            USER
          )
        ).assignedAgentId
      ).toBe("agt_new");
    }
  );

  it("refuses manual assignment over a working assignee without changing state", async () => {
    await insertAgent("agt_first", "running", "First");
    await insertAgent("agt_second", "running", "Second");
    const task = await service.createTask(
      { projectId, title: "protected" },
      USER
    );
    await service.updateTask(task.id, { assignedAgentId: "agt_first" }, USER);
    const before = await service.getTaskDetail(task.id);
    await expect(
      service.updateTask(
        task.id,
        { assignedAgentId: "agt_second", title: "changed" },
        USER
      )
    ).rejects.toMatchObject({ code: "agent_working" });
    expect(await service.getTaskDetail(task.id)).toEqual(before);
  });

  it("recovers an orphan launch marker after restart while live reservations still refuse conflicts", async () => {
    const ready = await columnId("ready");
    const backlog = await columnId("backlog");
    const task = await service.createTask(
      { projectId, title: "interrupted", columnId: ready },
      USER
    );
    await service.store.insertEvent(
      task.id,
      "trigger_launching",
      { kind: "system" },
      { templateId: TEMPLATE_ID }
    );
    const restarted = build();
    expect((await restarted.requireTask(task.id)).launching).not.toBeNull();
    // A saved progress marker cannot fence a task after the owning process exits.
    const recovered = await restarted.updateTask(
      task.id,
      { columnId: backlog },
      USER
    );
    expect(recovered.columnId).toBe(backlog);
    expect(recovered.launching).toBeNull();
    expect(launches).toHaveLength(0);
    const release = await restarted.reserveAgentCreation(task.id);
    try {
      await expect(
        restarted.updateTask(task.id, { columnId: ready }, USER)
      ).rejects.toMatchObject({ code: "agent_launching" });
      await expect(
        restarted.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER)
      ).rejects.toMatchObject({ code: "agent_launching" });
    } finally {
      release();
    }
    await restarted.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER);
    expect(launches).toHaveLength(1);
  });

  it("refuses moves, assignment and both manual launch paths during a pending trigger", async () => {
    const ready = await withTrigger("ready");
    const review = await withTrigger("in_review");
    const task = await service.createTask(
      { projectId, title: "pending" },
      USER
    );
    await insertAgent("agt_second", "running", "Second");
    let release!: () => void;
    launchGate = new Promise((resolve) => {
      release = resolve;
    });
    const moving = service.updateTask(task.id, { columnId: ready }, USER);
    try {
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      const before = await service.getTaskDetail(task.id);
      for (const action of [
        () => service.updateTask(task.id, { columnId: review }, USER),
        () =>
          service.updateTask(
            task.id,
            { assignedAgentId: "agt_second", title: "changed" },
            USER
          ),
        () => service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER),
        () => service.reserveAgentCreation(task.id),
        () => service.briefingFor(task.id),
      ]) {
        await expect(action()).rejects.toMatchObject({
          code: "agent_launching",
          status: 409,
        });
        expect(await service.getTaskDetail(task.id)).toEqual(before);
        expect(launches).toHaveLength(1);
      }
    } finally {
      release();
      await moving;
    }
  });

  it("reserves manual creation before launch and permits assignment after release and stop", async () => {
    const ready = await withTrigger("ready");
    const task = await service.createTask({ projectId, title: "manual" }, USER);
    const release = await service.reserveAgentCreation(task.id);
    await expect(service.reserveAgentCreation(task.id)).rejects.toMatchObject({
      code: "agent_launching",
    });
    await expect(
      service.updateTask(task.id, { columnId: ready }, USER)
    ).rejects.toMatchObject({ code: "agent_launching" });
    await insertAgent("agt_manual", "running", "Manual");
    await service.assignCreated(task.id, "agt_manual");
    release();
    await expect(
      service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER)
    ).rejects.toMatchObject({ code: "agent_working" });
    agents.set("agt_manual", {
      ...agents.get("agt_manual")!,
      status: "stopped",
    });
    await service.launchAgent(task.id, { templateId: TEMPLATE_ID }, USER);
    expect(launches).toHaveLength(1);
  });

  it("shows a launch while it runs and clears it on success", async () => {
    const ready = await withTrigger("ready");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    let release!: () => void;
    launchGate = new Promise((resolve) => (release = resolve));
    const moving = service.updateTask(task.id, { columnId: ready }, USER);
    await vi.waitFor(async () => {
      expect(launches).toHaveLength(1);
    });
    const during = await service.getTaskDetail(task.id);
    expect(during.launching).toMatchObject({ templateId: TEMPLATE_ID });
    expect(during.latestFailure).toBeNull();
    expect(
      (await service.getBoard(projectId)).tasks.find((t) => t.id === task.id)
        ?.launching
    ).toMatchObject({ templateId: TEMPLATE_ID });
    expect(published.filter((event) => event.taskId === task.id)).toHaveLength(
      2
    );
    release();
    expect((await moving).launching).toBeNull();
  });

  it("publishes launch progress for a task created in a trigger column", async () => {
    const ready = await withTrigger("ready", { fireOnCreate: true });
    let release!: () => void;
    launchGate = new Promise((resolve) => (release = resolve));
    const creating = service.createTask(
      { projectId, title: "new", columnId: ready },
      USER
    );
    await vi.waitFor(async () => {
      expect(launches).toHaveLength(1);
    });
    const during = (await service.getBoard(projectId)).tasks.find(
      (task) => task.title === "new"
    );
    expect(during?.launching).toMatchObject({ templateId: TEMPLATE_ID });
    release();
    expect((await creating).launching).toBeNull();
  });

  it("records a failure without undoing the move", async () => {
    const ready = await withTrigger("ready");
    launchFails = "Template x not found.";
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const moved = await service.updateTask(task.id, { columnId: ready }, USER);
    expect(moved.columnId).toBe(ready);
    expect(moved.latestFailure).toMatchObject({
      reason: "Template x not found.",
    });
    const detail = await service.getTaskDetail(task.id);
    expect(detail.launching).toBeNull();
    expect(detail.events.at(-1)).toMatchObject({
      kind: "trigger_failed",
      data: { templateId: TEMPLATE_ID, reason: "Template x not found." },
    });

    // A later successful launch clears the badge.
    launchFails = null;
    await service.updateTask(
      task.id,
      { columnId: await columnId("backlog") },
      USER
    );
    expect((await service.requireTask(task.id)).latestFailure).toBeNull();
    const again = await service.updateTask(task.id, { columnId: ready }, USER);
    expect(again.latestFailure).toBeNull();
  });

  it("shows only a new failure after re-entry", async () => {
    const ready = await withTrigger("ready");
    const backlog = await columnId("backlog");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    launchFails = "first failure";
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect((await service.requireTask(task.id)).latestFailure?.reason).toBe(
      "first failure"
    );
    await service.updateTask(task.id, { columnId: backlog }, USER);
    expect((await service.requireTask(task.id)).latestFailure).toBeNull();
    launchFails = "second failure";
    let release!: () => void;
    launchGate = new Promise((resolve) => (release = resolve));
    const moving = service.updateTask(task.id, { columnId: ready }, USER);
    await vi.waitFor(async () => {
      expect(launches).toHaveLength(2);
    });
    const during = await service.requireTask(task.id);
    expect(during.latestFailure).toBeNull();
    expect(during.launching).toMatchObject({ templateId: TEMPLATE_ID });
    release();
    const again = await moving;
    expect(again.latestFailure?.reason).toBe("second failure");
    expect(again.launching).toBeNull();
  });

  it("refuses to relaunch over a working agent even when confirmed", async () => {
    const ready = await withTrigger("ready");
    const backlog = await columnId("backlog");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { columnId: ready }, USER);
    const first = (await service.requireTask(task.id)).assignedAgentId!;
    await service.updateTask(task.id, { columnId: backlog }, USER);

    await expect(
      service.updateTask(task.id, { columnId: ready }, USER)
    ).rejects.toMatchObject({
      status: 409,
      code: "agent_working",
      extra: { agent: { id: first, name: "Builder" } },
    });
    expect((await service.requireTask(task.id)).columnId).toBe(backlog);
    expect(
      (await service.getTaskDetail(task.id)).events.filter(
        (e) => e.kind === "trigger_launching"
      )
    ).toHaveLength(1);

    await expect(
      service.updateTask(
        task.id,
        { columnId: ready, confirmRelaunch: true },
        USER
      )
    ).rejects.toMatchObject({ code: "agent_working" });
    agents.set(first, { ...agents.get(first)!, status: "stopped" });
    const relaunched = await service.updateTask(
      task.id,
      { columnId: ready },
      USER
    );
    expect(relaunched.assignedAgentId).not.toBe(first);
    expect(launches).toHaveLength(2);
  });

  it("lets the assigned agent hand its own task on", async () => {
    const review = await withTrigger("in_review");
    await insertAgent("agt_builder");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_builder" }, USER);
    const moved = await service.updateTask(
      task.id,
      { columnId: review },
      { kind: "agent", agentId: "agt_builder" }
    );
    expect(moved.columnId).toBe(review);
    expect(launches).toHaveLength(1);
    // The reviewer takes over; the builder stays in the history.
    expect(moved.assignedAgentId).toMatch(/^agt_launch_/);
    const detail = await service.getTaskDetail(task.id);
    expect(detail.events.map((e) => e.kind)).toContain("trigger_launched");
    expect(detail.agents.map((a) => a.agentId)).toEqual([
      "agt_builder",
      moved.assignedAgentId,
    ]);
  });

  it("does not guard a stopped agent", async () => {
    const ready = await withTrigger("ready");
    await insertAgent("agt_idle", "stopped");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_idle" }, USER);
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches).toHaveLength(1);
  });
});

describe("assignment", () => {
  it("posts manual assignment and reassignment into the task's stream", async () => {
    await insertAgent("agt_a", "stopped");
    await insertAgent("agt_b");
    // The title names another agent: the block must still go to the assignee.
    const task = await service.createTask(
      { projectId, title: "Ship it with @Reviewer" },
      USER
    );
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_b" }, USER);
    const detail = await service.getTaskDetail(task.id);
    const agentId = detail.assignedAgentId!;
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual({
      streamId: task.id,
      input: {
        to: agentId,
        text: `You're assigned to task ${task.id} — Ship it with @Reviewer. Ordinary replies stay in your own channel; use post with taskId or replyTo to report in task chat.`,
        allowInert: true,
        resolveMentions: false,
      },
    });
    expect(detail.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: "agt_a",
          role: "manual",
          columnId: null,
        }),
        expect.objectContaining({ agentId, role: "manual", columnId: null }),
      ])
    );
    expect(detail.agents[0]).not.toHaveProperty("conversation");
    expect(posts[0]!.input.to).toBe("agt_a");
    expect(launches).toHaveLength(0);
  });

  it("keeps the assignment when the post fails", async () => {
    await insertAgent("agt_a");
    postFails = true;
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const updated = await service.updateTask(
      task.id,
      { assignedAgentId: "agt_a" },
      USER
    );
    expect(updated.assignedAgentId).toBe("agt_a");
    const detail = await service.getTaskDetail(task.id);
    expect(detail.agents[0]).toMatchObject({ role: "manual" });
  });

  it("unassigning keeps the history row", async () => {
    await insertAgent("agt_a", "stopped");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    const cleared = await service.updateTask(
      task.id,
      { assignedAgentId: null },
      USER
    );
    expect(cleared.assignedAgentId).toBeNull();
    const detail = await service.getTaskDetail(task.id);
    expect(detail.agents.map((a) => a.agentId)).toEqual(["agt_a"]);
    expect(detail.events.at(-1)).toMatchObject({
      kind: "unassigned",
      data: { agentId: "agt_a", role: "manual" },
    });
  });

  it("launches by hand with role manual", async () => {
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const { agent } = await service.launchAgent(
      task.id,
      { templateId: TEMPLATE_ID },
      USER
    );
    const detail = await service.getTaskDetail(task.id);
    expect(detail.assignedAgentId).toBe(agent.id);
    expect(detail.agents[0]!.role).toBe("manual");
    expect(detail.events.map((e) => e.kind)).toContain("agent_launched");
    agents.set(agent.id, { ...agents.get(agent.id)!, status: "stopped" });
    await expect(
      service.launchAgent(task.id, { templateId: OTHER_TEMPLATE_ID }, USER)
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("helpers", () => {
  it("builds the briefing", () => {
    const text = buildTaskBriefing({
      task: {
        id: "tsk_1",
        title: "T",
        body: "Do it",
        links: [{ kind: "pr", url: "https://x/pr/1", label: "PR #1" }],
      },
      project: { name: "P", repoRoot: "/r" },
      column: { key: "ready", name: "Ready" },
      columns: [
        { key: "backlog", name: "Backlog", isDone: false, trigger: null },
        { key: "ready", name: "Ready", isDone: false, trigger: null },
        {
          key: "in_review",
          name: "In review",
          isDone: false,
          trigger: { templateName: "Code review" },
        },
        { key: "done", name: "Done", isDone: true, trigger: null },
      ],
    });
    expect(text).toContain("Task: tsk_1 — T\nProject: P (/r)\nColumn: Ready");
    expect(text).toContain(
      'Columns: backlog → ready (you are here) → in_review (launches "Code review") → done (completes the task)\n' +
        'Move it with task_update({ id, column: "<key>" }) as the work changes state; moving into a column with a trigger launches that agent.'
    );
    expect(text).toContain("Links:\n- PR #1: https://x/pr/1");
    expect(text).toContain("Do it");
    expect(
      buildTaskBriefing({
        task: { id: "t", title: "T", body: "", links: [] },
        project: { name: "P", repoRoot: "/r" },
        column: { key: "c", name: "C" },
        columns: [
          {
            key: "c",
            name: "C",
            isDone: true,
            trigger: { templateName: "X" },
          },
          {
            key: "gone",
            name: "Gone",
            isDone: false,
            trigger: { templateName: null },
          },
        ],
      })
    ).toContain(
      'Links: none\n\n(no description)\n\nColumns: c (you are here; launches "X"; completes the task) → ' +
        "gone (its trigger's template is missing, so nothing launches)"
    );
  });

  it("merges links by url", () => {
    const a = { kind: "pr" as const, url: "https://a", label: "A" };
    const b = { kind: "url" as const, url: "https://b", label: "B" };
    expect(mergeLinks([a], [a, b])).toEqual({ links: [a, b], added: [b] });
  });

  it("accepts app paths as link urls but not other hosts", () => {
    expect(chatUrlSchema.safeParse("/tasks?task=tsk_1").success).toBe(true);
    expect(chatUrlSchema.safeParse("//evil.example").success).toBe(false);
    expect(chatUrlSchema.safeParse("/\\evil.example").success).toBe(false);
    expect(chatUrlSchema.safeParse("javascript:alert(1)").success).toBe(false);
    expect(chatUrlSchema.safeParse("tasks?task=tsk_1").success).toBe(false);
    // URL parsing strips tabs and newlines, which would make these
    // protocol-relative: "/\t/host" → "//host".
    expect(chatUrlSchema.safeParse("/\t/evil.example").success).toBe(false);
    expect(chatUrlSchema.safeParse("/\n/evil.example").success).toBe(false);
    expect(chatUrlSchema.safeParse("/tasks\r?task=1").success).toBe(false);
  });
});

// ── MCP tools ───────────────────────────────────────────────────────

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ text: string }>;
  isError?: true;
  structuredContent?: Record<string, unknown>;
}>;

function tools(
  agentId: string,
  agentProjectId: string | null,
  opts: { fullAccess?: boolean; paths?: string[] } = {}
) {
  const handlers = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
    },
  };
  registerTaskTools(
    server as never,
    new Set([
      "task_list",
      "task_get",
      "task_watch",
      "task_unwatch",
      "task_board_watch",
      "task_board_unwatch",
      "task_create",
      "task_update",
      "task_column_update",
      "task_comment",
    ]),
    {
      caller: { kind: "agent", agentId, fullAccess: opts.fullAccess },
      resolveProject: () =>
        service.projectForAgent({
          projectId: agentProjectId,
          paths: opts.paths ?? [],
        }),
      service,
    }
  );
  return (name: string, args: Record<string, unknown>) =>
    handlers.get(name)!(args);
}

describe("task tools", () => {
  it("lists ordered column configuration without changing existing task rows", async () => {
    const ready = await columnId("ready");
    const progress = await withTrigger("in_progress");
    const review = await withTrigger("in_review", {
      agentType: "claude",
      model: "sonnet",
      effort: null,
      assign: false,
      fireOnCreate: true,
    });
    for (const [id, capacity] of [
      [ready, 2],
      [progress, 2],
      [review, 4],
    ] as const) {
      await service.updateColumn(id, { capacity });
    }
    const task = await service.createTask(
      { projectId, title: "Queued", columnId: ready },
      USER
    );
    const expectedColumns = (await service.getBoard(projectId)).columns;
    const result = await tools("agt_reader", projectId)("task_list", {});
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent!;
    expect(data.columns).toEqual(expectedColumns.map((c) => c.key));
    expect(data.columnCapacity).toEqual(
      expectedColumns.map((c) => ({
        id: c.id,
        key: c.key,
        name: c.name,
        position: c.position,
        capacity: c.capacity,
        activeTaskCount: c.activeTaskCount,
        isDone: c.isDone,
        trigger: c.trigger,
      }))
    );
    expect(data.columnCapacity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "ready",
          capacity: 2,
          trigger: null,
          isDone: false,
        }),
        expect.objectContaining({
          key: "in_progress",
          capacity: 2,
          trigger: {
            templateId: TEMPLATE_ID,
            templateName: "Builder",
            agentType: null,
            model: null,
            effort: null,
            assign: true,
            fireOnCreate: false,
          },
        }),
        expect.objectContaining({
          key: "in_review",
          capacity: 4,
          trigger: {
            templateId: TEMPLATE_ID,
            templateName: "Builder",
            agentType: "claude",
            model: "sonnet",
            effort: null,
            assign: false,
            fireOnCreate: true,
          },
        }),
        expect.objectContaining({
          key: "done",
          capacity: null,
          trigger: null,
          isDone: true,
        }),
      ])
    );
    expect(data.tasks).toEqual([
      {
        id: task.id,
        title: task.title,
        labels: [],
        column: "ready",
        assignedAgentId: null,
        launchTemplateId: null,
        updatedAt: task.updatedAt,
      },
    ]);
    expect(JSON.parse(result.content[0]!.text)).toEqual(data);
    expect(launches).toHaveLength(0);
  });

  it("keeps column metadata and global active counts across filtered MCP reads", async () => {
    await insertAgent("agt_reader", "idle");
    const ready = await columnId("ready");
    const progress = await withTrigger("in_progress");
    await service.updateColumn(ready, { capacity: 2 });
    await service.updateColumn(progress, { capacity: 2 });
    const active = await service.createTask(
      { projectId, title: "Active", columnId: ready },
      USER
    );
    const archived = await service.createTask(
      { projectId, title: "Archived", columnId: ready },
      USER
    );
    await service.archiveTask(archived.id, USER);
    const call = tools("agt_reader", projectId);
    const all = (await call("task_list", {})).structuredContent!;
    for (const filter of [
      { column: "in_progress" },
      { assignedToMe: true },
      { archived: true },
      { archived: true, column: "in_progress", assignedToMe: true },
    ]) {
      const filtered = (await call("task_list", filter)).structuredContent!;
      expect(filtered.columns).toEqual(all.columns);
      expect(filtered.columnCapacity).toEqual(all.columnCapacity);
      expect(filtered.tasks).toEqual(
        filter.archived && !filter.column
          ? [expect.objectContaining({ id: archived.id })]
          : []
      );
    }
    expect(all.tasks).toEqual([expect.objectContaining({ id: active.id })]);
    expect(all.columnCapacity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "ready",
          capacity: 2,
          activeTaskCount: 1,
          trigger: null,
        }),
        expect.objectContaining({
          key: "in_progress",
          capacity: 2,
          activeTaskCount: 0,
          trigger: expect.objectContaining({ templateId: TEMPLATE_ID }),
        }),
      ])
    );
    expect(launches).toHaveLength(0);
  });

  it("round-trips trigger replacement, omission, inheritance and removal without changing tasks", async () => {
    const ready = await columnId("ready");
    await service.updateColumn(ready, {
      name: "Queue",
      position: 17,
      capacity: 3,
      isDone: true,
    });
    const task = await service.createTask(
      { projectId, columnId: ready, title: "Existing" },
      USER
    );
    const before = await service.requireColumn(ready);
    const call = tools("agt_config", projectId, { fullAccess: false });
    const configured = await call("task_column_update", {
      column: "ready",
      trigger: {
        templateId: TEMPLATE_ID,
        agentType: "claude",
        model: "sonnet",
        effort: null,
        assign: false,
        fireOnCreate: true,
      },
    });
    expect(configured.isError).toBeUndefined();
    expect(configured.structuredContent).toEqual({
      projectId,
      id: ready,
      key: "ready",
      name: "Queue",
      position: 17,
      capacity: 3,
      activeTaskCount: 1,
      isDone: true,
      trigger: {
        templateId: TEMPLATE_ID,
        templateName: "Builder",
        agentType: "claude",
        model: "sonnet",
        effort: null,
        assign: false,
        fireOnCreate: true,
      },
    });
    expect(JSON.parse(configured.content[0]!.text)).toEqual(
      configured.structuredContent
    );
    const preserved = await call("task_column_update", { column: "ready" });
    expect(preserved.structuredContent).toEqual(configured.structuredContent);
    const replaced = await call("task_column_update", {
      column: "ready",
      trigger: { templateId: TEMPLATE_ID },
    });
    expect(replaced.structuredContent!.trigger).toEqual({
      templateId: TEMPLATE_ID,
      templateName: "Builder",
      agentType: null,
      model: null,
      effort: null,
      assign: true,
      fireOnCreate: false,
    });
    const inherited = await call("task_column_update", {
      column: "ready",
      trigger: { templateId: TEMPLATE_ID, agentType: null, model: null },
    });
    expect(inherited.structuredContent).toEqual(replaced.structuredContent);
    expect(
      (await call("task_list", {})).structuredContent!.columnCapacity
    ).toContainEqual(
      Object.fromEntries(
        Object.entries(replaced.structuredContent!).filter(
          ([key]) => key !== "projectId"
        )
      )
    );
    const removed = await call("task_column_update", {
      column: "ready",
      trigger: null,
    });
    expect(removed.structuredContent).toEqual({
      ...configured.structuredContent,
      trigger: null,
    });
    const after = await service.requireColumn(ready);
    expect({ ...after, updatedAt: before.updatedAt }).toEqual(before);
    expect(await service.requireTask(task.id)).toEqual(task);
    expect(launches).toHaveLength(0);
  });

  it("keeps configured create/move launch settings and template inheritance", async () => {
    await insertAgent("agt_config");
    const call = tools("agt_config", projectId);
    await call("task_column_update", {
      column: "ready",
      trigger: {
        templateId: TEMPLATE_ID,
        agentType: "codex",
        model: "gpt-5.5",
        assign: false,
        fireOnCreate: false,
      },
    });
    const created = await call("task_create", {
      title: "Created directly",
      column: "ready",
    });
    expect(launches).toHaveLength(0);
    const waiting = await call("task_create", { title: "Waiting" });
    const moved = await call("task_update", {
      id: waiting.structuredContent!.id,
      column: "ready",
    });
    expect(moved.isError).toBeUndefined();
    expect(moved.structuredContent!.assignedAgentId).toBeNull();
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      templateId: TEMPLATE_ID,
      agentType: "codex",
      model: "gpt-5.5",
    });
    expect(
      (await call("task_get", { id: created.structuredContent!.id }))
        .structuredContent!.assignedAgentId
    ).toBeNull();
    await call("task_column_update", {
      column: "ready",
      trigger: {
        templateId: TEMPLATE_ID,
        agentType: null,
        model: null,
        fireOnCreate: true,
      },
    });
    expect(launches).toHaveLength(1);
    const inherited = await call("task_create", {
      title: "Inherited",
      column: "ready",
    });
    const detail = await service.getTaskDetail(
      inherited.structuredContent!.id as string
    );
    expect(detail.assignedAgentId).not.toBeNull();
    expect(launches).toHaveLength(2);
    expect(launches[1]).toMatchObject({ templateId: TEMPLATE_ID });
    // No overrides are forwarded, so the template launcher uses its settings.
    expect(launches[1]).not.toHaveProperty("agentType");
    expect(launches[1]).not.toHaveProperty("model");
    const opencode = await call("task_column_update", {
      column: "ready",
      trigger: { templateId: TEMPLATE_ID, agentType: "opencode", model: null },
    });
    expect(opencode.structuredContent!.trigger).toMatchObject({
      agentType: "opencode",
      model: null,
    });
    expect(launches).toHaveLength(2);
  });

  it("reads and removes a deleted-template trigger without revalidating it", async () => {
    await withTrigger("ready");
    service = build(filesRoot, { getTemplate: async () => null });
    const call = tools("agt_config", projectId);
    const preserved = await call("task_column_update", { column: "ready" });
    expect(preserved.isError).toBeUndefined();
    expect(preserved.structuredContent!.trigger).toMatchObject({
      templateId: TEMPLATE_ID,
      templateName: null,
    });
    expect(
      (await call("task_list", {})).structuredContent!.columnCapacity
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "ready",
          trigger: preserved.structuredContent!.trigger,
        }),
      ])
    );
    expect(
      (await call("task_column_update", { column: "ready", trigger: null }))
        .structuredContent!.trigger
    ).toBeNull();
    expect(launches).toHaveLength(0);
  });

  it("rejects invalid trigger replacements before any write", async () => {
    const ready = await withTrigger("ready");
    const before = await service.requireColumn(ready);
    const call = tools("agt_config", projectId);
    const eventCount = published.length;
    for (const trigger of [
      { templateId: "missing" },
      { templateId: OTHER_TEMPLATE_ID },
      { templateId: TEMPLATE_ID, agentType: "invalid" },
      { templateId: TEMPLATE_ID, agentType: "claude", model: "invalid-model" },
    ]) {
      const result = await call("task_column_update", {
        column: "ready",
        trigger,
      });
      expect(result.isError, JSON.stringify(trigger)).toBe(true);
      expect(await service.requireColumn(ready)).toEqual(before);
    }
    expect(published).toHaveLength(eventCount);
    expect(launches).toHaveLength(0);
  });

  it("scopes column keys to the caller board and never treats IDs as authority", async () => {
    const own = await columnId("ready");
    const foreign = await service.resolveColumnKey(otherProjectId, "ready");
    const call = tools("agt_config", projectId);
    for (const args of [
      { projectId: otherProjectId, column: "ready" },
      { column: foreign.id },
      { column: own },
      { column: "unknown" },
    ])
      expect(
        (
          await call("task_column_update", {
            ...args,
            trigger: { templateId: TEMPLATE_ID },
          })
        ).isError
      ).toBe(true);
    expect(
      (
        await tools("agt_lost", null)("task_column_update", {
          column: "ready",
          trigger: null,
        })
      ).isError
    ).toBe(true);
    const fallback = tools("agt_projectless", null, { paths: [REPO] });
    expect(
      (await fallback("task_column_update", { column: "ready", trigger: null }))
        .structuredContent!.projectId
    ).toBe(projectId);
    expect((await service.requireColumn(own)).trigger).toBeNull();
    expect((await service.requireColumn(foreign.id)).trigger).toBeNull();
    expect(launches).toHaveLength(0);
  });

  it("configuration preserves the restricted caller ceiling on subsequent launches", async () => {
    await insertAgent("agt_restricted");
    const call = tools("agt_restricted", projectId, { fullAccess: false });
    expect(
      (
        await call("task_column_update", {
          column: "ready",
          trigger: { templateId: FULL_TEMPLATE_ID, fireOnCreate: true },
        })
      ).isError
    ).toBeUndefined();
    expect(launches).toHaveLength(0);
    const created = await call("task_create", {
      title: "Restricted",
      column: "ready",
    });
    expect(created.isError).toBeUndefined();
    expect(launches).toHaveLength(0);
    const detail = await service.getTaskDetail(
      created.structuredContent!.id as string
    );
    expect(detail.latestFailure?.reason).toMatch(/restricted agent/);
  });

  it("defaults to the caller's project and errors without one", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const created = await call("task_create", { title: "From a tool" });
    expect(created.structuredContent).toMatchObject({ column: "backlog" });
    const task = await service.requireTask(
      created.structuredContent!.id as string
    );
    expect(task.createdBy).toEqual({ kind: "agent", agentId: "agt_tool" });

    const listed = await call("task_list", {});
    expect(listed.structuredContent!.tasks).toEqual([
      expect.objectContaining({ id: task.id, column: "backlog" }),
    ]);

    const nowhere = tools("agt_tool", null);
    const refused = await nowhere("task_create", { title: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/not in a Dispatch project/);
  });

  it("assign self posts the assignment into the task's stream", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const result = await call("task_update", {
      id: task.id,
      assign: "self",
      links: [
        { kind: "pr", url: "https://github.com/o/r/pull/1", label: "PR" },
      ],
    });
    expect(result.structuredContent).toMatchObject({
      assignedAgentId: "agt_tool",
      links: [{ url: "https://github.com/o/r/pull/1" }],
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.streamId).toBe(task.id);
    expect(posts[0]!.input.to).toBe("agt_tool");
    const detail = await service.getTaskDetail(task.id);
    expect(detail.agents[0]).toMatchObject({ role: "self" });
    expect(detail.events.map((e) => e.kind)).toContain("link_added");

    // Appending the same link again is a no-op.
    await call("task_update", {
      id: task.id,
      links: [
        { kind: "pr", url: "https://github.com/o/r/pull/1", label: "PR" },
      ],
    });
    expect((await service.requireTask(task.id)).links).toHaveLength(1);
  });

  it("task_comment posts in the task's stream for any agent in its project", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const other = await call("task_comment", { id: task.id, text: "hi" });
    expect(other.isError).toBeUndefined();
    expect((await service.getTaskDetail(task.id)).agents).toEqual([]);
    agentPosts.length = 0;

    // From another project it is refused, without the old assign hint.
    const outsider = await tools("agt_tool", otherProjectId)("task_comment", {
      id: task.id,
      text: "hi",
    });
    expect(outsider.isError).toBe(true);
    expect(outsider.content[0]!.text).toBe(
      `You are not in task ${task.id}'s project; only agents in its project post in its conversation.`
    );
    expect(outsider.content[0]!.text).not.toMatch(/assign/);
    expect(agentPosts).toEqual([]);

    await call("task_update", { id: task.id, assign: "self" });
    const ok = await call("task_comment", { id: task.id, text: "progress" });
    expect(ok.isError).toBeUndefined();
    expect(agentPosts).toEqual([
      {
        agentId: "agt_tool",
        input: { text: "progress" },
        opts: { root: task.id },
      },
    ]);

    // `to` must name another agent on the task.
    await insertAgent("agt_other");
    const stranger = await call("task_comment", {
      id: task.id,
      text: "hi",
      to: "agt_other",
    });
    expect(stranger.isError).toBe(true);
    expect(stranger.content[0]!.text).toMatch(/not on task/);
    agents.set("agt_tool", { ...agents.get("agt_tool")!, status: "stopped" });
    await service.updateTask(task.id, { assignedAgentId: "agt_other" }, USER);
    await call("task_comment", {
      id: task.id,
      text: "over to you",
      to: "agt_other",
    });
    expect(agentPosts.at(-1)).toEqual({
      agentId: "agt_tool",
      input: { text: "over to you", to: "agt_other" },
      opts: { root: task.id },
    });
  });

  it("task_update archives and restores only when archived is sent alone", async () => {
    await insertAgent("agt_tool");
    await insertAgent("agt_busy");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_busy" }, USER);
    await service.archiveTask(task.id, USER);
    const call = tools("agt_tool", projectId);

    const combined = await call("task_update", {
      id: task.id,
      archived: false,
      assign: "self",
    });
    expect(combined.isError).toBe(true);
    const unchanged = await service.getTaskDetail(task.id);
    expect(unchanged.archivedAt).not.toBeNull();
    expect(unchanged.assignedAgentId).toBe("agt_busy");
    expect(unchanged.events.some((e) => e.kind === "restored")).toBe(false);

    const restored = await call("task_update", {
      id: task.id,
      archived: false,
    });
    expect(restored.isError).toBeFalsy();
    expect((await service.requireTask(task.id)).archivedAt).toBeNull();
  });

  it("refuses a move that would relaunch over another running agent", async () => {
    await withTrigger("ready");
    await insertAgent("agt_tool");
    await insertAgent("agt_busy");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_busy" }, USER);
    const call = tools("agt_tool", projectId);
    const result = await call("task_update", { id: task.id, column: "ready" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "agent_working" },
    });
    expect(launches).toHaveLength(0);

    const unknown = await call("task_update", { id: task.id, column: "nope" });
    expect(unknown.content[0]!.text).toMatch(/Columns: backlog, ready/);
  });

  it("watches idempotently without changing assignment, column or history", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const task = await service.createTask(
      { projectId, title: "Watch me" },
      USER
    );
    const before = await service.getTaskDetail(task.id);
    expect(
      (await call("task_watch", { id: task.id })).structuredContent
    ).toEqual({ id: task.id, watching: true });
    const createdAt = (
      await pool.query(
        `SELECT created_at::text AS created_at FROM task_watches`
      )
    ).rows[0].created_at;
    await call("task_watch", { id: task.id });
    expect(
      (
        await pool.query(
          `SELECT created_at::text AS created_at FROM task_watches`
        )
      ).rows
    ).toEqual([{ created_at: createdAt }]);
    expect(await service.getTaskDetail(task.id)).toEqual(before);
    expect(
      (await call("task_get", { id: task.id })).structuredContent!.watching
    ).toBe(true);
    expect(await build().watching(task.id, "agt_tool")).toBe(true);
    await call("task_unwatch", { id: task.id });
    expect(await service.watching(task.id, "agt_tool")).toBe(false);
    await pool.query(
      `UPDATE agents SET deleted_at = now() WHERE id = 'agt_tool'`
    );
    expect((await call("task_watch", { id: task.id })).isError).toBe(true);
  });

  it("keeps board subscriptions durable, idempotent, independent and scoped to a real caller", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    expect((await call("task_list", {})).structuredContent!.boardWatching).toBe(
      false
    );
    expect((await call("task_board_watch", {})).structuredContent).toEqual({
      projectId,
      watching: true,
    });
    const first = (
      await pool.query(`SELECT id, created_at FROM task_board_watches`)
    ).rows;
    await call("task_board_watch", { projectId });
    expect(
      (await pool.query(`SELECT id, created_at FROM task_board_watches`)).rows
    ).toEqual(first);
    expect((await call("task_list", {})).structuredContent!.boardWatching).toBe(
      true
    );
    expect(await build().boardWatching(projectId, "agt_tool")).toBe(true);
    const task = await service.createTask({ projectId, title: "Future" }, USER);
    expect(
      (await call("task_get", { id: task.id })).structuredContent!.watching
    ).toBe(false);
    await call("task_watch", { id: task.id });
    await call("task_board_unwatch", {});
    expect(await service.watching(task.id, "agt_tool")).toBe(true);
    await call("task_board_watch", {});
    await call("task_unwatch", { id: task.id });
    expect(await service.boardWatching(projectId, "agt_tool")).toBe(true);
    expect(
      (await call("task_board_watch", { projectId: otherProjectId })).isError
    ).toBe(true);
    await expect(
      service.watchBoard(otherProjectId, "agt_tool")
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.watchBoard(projectId, "unknown")
    ).rejects.toMatchObject({ status: 403 });
    expect(
      (await tools("agt_tool", null)("task_board_watch", {})).isError
    ).toBe(true);
    await pool.query(
      `UPDATE agents SET deleted_at = now() WHERE id = 'agt_tool'`
    );
    expect((await call("task_board_watch", {})).isError).toBe(true);
    expect((await call("task_board_unwatch", {})).isError).toBe(true);
  });

  it("task_get caps events at 30", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const task = await service.createTask({ projectId, title: "t" }, USER);
    for (let i = 0; i < 35; i++)
      await service.updateTask(task.id, { title: `t${i}` }, USER);
    const result = await call("task_get", { id: task.id });
    expect(result.structuredContent!.column).toBe("backlog");
    const events = result.structuredContent!.events as Array<{
      data: { fields: string[] };
    }>;
    expect(events).toHaveLength(30);
    expect((await service.getTaskDetail(task.id)).events).toHaveLength(36);
  });
});

describe("task_list column, id and field selection", () => {
  type Row = Record<string, unknown> & { id: string };
  const rowsOf = (result: { structuredContent?: Record<string, unknown> }) =>
    result.structuredContent!.tasks as Row[];

  /**
   * A sanitized stand-in for the frozen November 23 release scan: 48 board
   * tasks, 26 done + 3 in review, 9 of those 29 linked. Links elsewhere on
   * the board prove the column filter, not the link, picks the candidates.
   */
  async function seedReleaseBoard() {
    const plan: Array<[string, number, number]> = [
      ["done", 26, 7],
      ["in_review", 3, 2],
      ["in_progress", 4, 2],
      ["ready", 6, 0],
      ["backlog", 9, 1],
    ];
    const seeded: Array<{
      id: string;
      column: string;
      body: string;
      links: unknown[];
    }> = [];
    let n = 0;
    for (const [key, count, linked] of plan) {
      const column = await columnId(key);
      for (let i = 0; i < count; i++) {
        const id = `tsk_release_${String(++n).padStart(2, "0")}`;
        const links =
          i < linked
            ? [
                {
                  kind: "pr",
                  label: `PR #${1500 + n}`,
                  url: `https://github.com/example/dispatch/pull/${1500 + n}`,
                },
              ]
            : [];
        const body = `## Outcome\n\nRelease evidence for task ${n}.\n\n${"Detail line.\n".repeat(20)}`;
        await pool.query(
          `INSERT INTO tasks (id, project_id, column_id, title, body, position, links, created_by_kind, completed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'user', CASE WHEN $8 THEN now() END)`,
          [
            id,
            projectId,
            column,
            `Release task ${n}`,
            body,
            n,
            JSON.stringify(links),
            key === "done",
          ]
        );
        seeded.push({ id, column: key, body, links });
      }
    }
    return seeded;
  }

  it("scans candidates across columns, then batch-reads their evidence in one call", async () => {
    await insertAgent("agt_reader", "idle");
    const seeded = await seedReleaseBoard();
    const foreign = await service.createTask(
      {
        projectId: otherProjectId,
        title: "Foreign secret",
        body: "Not yours",
      },
      USER
    );
    const call = tools("agt_reader", projectId);
    const bytes = (r: { content: Array<{ text: string }> }) =>
      Buffer.byteLength(r.content[0]!.text);

    // Legacy shape: one thin list, then one task_get per task.
    const legacyList = await call("task_list", {});
    expect(rowsOf(legacyList)).toHaveLength(48);
    let legacyBytes = bytes(legacyList);
    const legacyEvidence = new Map<string, Record<string, unknown>>();
    for (const row of rowsOf(legacyList)) {
      const detail = await call("task_get", { id: row.id });
      legacyBytes += bytes(detail);
      legacyEvidence.set(row.id, detail.structuredContent!);
    }

    // Pass 1: candidates and their links.
    const scan = await call("task_list", {
      columns: ["done", "in_review"],
      fields: ["id", "title", "column", "links"],
    });
    expect(scan.isError).toBeUndefined();
    const candidates = rowsOf(scan);
    expect(candidates).toHaveLength(29);
    expect(
      candidates.every(
        (t) => Object.keys(t).sort().join() === "column,id,links,title"
      )
    ).toBe(true);
    expect(candidates.filter((t) => t.column === "done")).toHaveLength(26);
    expect(candidates.filter((t) => t.column === "in_review")).toHaveLength(3);
    const linked = candidates.filter((t) => (t.links as unknown[]).length > 0);
    expect(linked).toHaveLength(9);
    expect(
      candidates.find((t) => !(t.links as unknown[]).length)!.links
    ).toEqual([]);
    // Board-wide metadata is unchanged by the filter.
    expect(scan.structuredContent!.columnCapacity).toEqual(
      legacyList.structuredContent!.columnCapacity
    );
    expect(scan.structuredContent!.boardWatching).toBe(false);

    // Pass 2: bodies for the selected candidates, with a foreign and a
    // missing id mixed in. Neither leaks.
    const read = await call("task_list", {
      ids: [...linked.map((t) => t.id), foreign.id, "tsk_missing"],
      fields: ["id", "title", "body"],
    });
    expect(read.isError).toBeUndefined();
    const evidence = rowsOf(read);
    expect(evidence.map((t) => t.id)).toEqual(linked.map((t) => t.id));
    expect(read.content[0]!.text).not.toContain(foreign.id);
    expect(read.content[0]!.text).not.toContain("Foreign secret");
    for (const row of evidence) {
      expect(Object.keys(row).sort()).toEqual(["body", "id", "title"]);
      const legacy = legacyEvidence.get(row.id)!;
      expect(row.body).toBe(legacy.body);
      expect(row.title).toBe(legacy.title);
      expect(seeded.find((s) => s.id === row.id)!.body).toBe(row.body);
    }
    for (const row of linked)
      expect(row.links).toEqual(legacyEvidence.get(row.id)!.links);

    const projectedBytes = bytes(scan) + bytes(read);
    expect(projectedBytes).toBeLessThan(legacyBytes);
    if (process.env.DISPATCH_TASK_LIST_EVIDENCE_PATH)
      await writeFile(
        process.env.DISPATCH_TASK_LIST_EVIDENCE_PATH,
        JSON.stringify(
          {
            fixture: "sanitized 48-task release board",
            legacy: { calls: 49, bytes: legacyBytes },
            projected: {
              calls: 2,
              bytes: projectedBytes,
              scanBytes: bytes(scan),
              scanRows: candidates.length,
              readBytes: bytes(read),
              readRows: evidence.length,
            },
            sameEvidence: true,
          },
          null,
          2
        )
      );
  });

  it("reads any number of selected ids in a fixed number of queries", async () => {
    await insertAgent("agt_reader", "idle");
    const seeded = await seedReleaseBoard();
    const call = tools("agt_reader", projectId);
    await call("task_list", {}); // settle default columns
    const spy = vi.spyOn(pool, "query");
    const countFor = async (ids: string[]) => {
      spy.mockClear();
      const result = await call("task_list", {
        ids,
        fields: ["id", "body", "links"],
      });
      expect(rowsOf(result)).toHaveLength(ids.length);
      return spy.mock.calls.length;
    };
    try {
      const one = await countFor(seeded.slice(0, 1).map((s) => s.id));
      const many = await countFor(seeded.slice(0, 40).map((s) => s.id));
      expect(many).toBe(one);
      expect(one).toBeLessThanOrEqual(8);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps default rows and legacy column, and intersects the new filters", async () => {
    await insertAgent("agt_reader", "idle");
    const seeded = await seedReleaseBoard();
    const call = tools("agt_reader", projectId);
    const defaults = rowsOf(await call("task_list", {}));
    expect(defaults.map((t) => t.id)).toEqual(seeded.map((s) => s.id));
    expect(Object.keys(defaults[0]!).sort()).toEqual([
      "assignedAgentId",
      "column",
      "id",
      "labels",
      "launchTemplateId",
      "title",
      "updatedAt",
    ]);
    expect(
      rowsOf(await call("task_list", { column: "in_review" })).map((t) => t.id)
    ).toEqual(seeded.filter((s) => s.column === "in_review").map((s) => s.id));
    expect(rowsOf(await call("task_list", { columns: ["in_review"] }))).toEqual(
      rowsOf(await call("task_list", { column: "in_review" }))
    );

    const review = seeded.filter((s) => s.column === "in_review");
    const backlog = seeded.find((s) => s.column === "backlog")!;
    await service.updateTask(
      review[0]!.id,
      { labels: [{ name: "Release", color: "green" }] },
      USER
    );
    await service.updateTask(
      backlog.id,
      { labels: [{ name: "Release", color: "green" }] },
      USER
    );
    await service.updateTask(
      review[1]!.id,
      { assignedAgentId: "agt_reader" },
      USER
    );
    expect(
      rowsOf(
        await call("task_list", {
          columns: ["done", "in_review"],
          labels: ["release"],
        })
      ).map((t) => t.id)
    ).toEqual([review[0]!.id]);
    expect(
      rowsOf(
        await call("task_list", {
          columns: ["in_review", "backlog"],
          assignedToMe: true,
        })
      ).map((t) => t.id)
    ).toEqual([review[1]!.id]);
    expect(
      rowsOf(
        await call("task_list", {
          columns: ["in_review"],
          ids: [review[2]!.id, backlog.id],
        })
      ).map((t) => t.id)
    ).toEqual([review[2]!.id]);
    // Selected ids keep the board's ordering, not the request's.
    expect(
      rowsOf(await call("task_list", { ids: [backlog.id, review[0]!.id] })).map(
        (t) => t.id
      )
    ).toEqual([review[0]!.id, backlog.id]);

    await service.archiveTask(review[2]!.id, USER);
    expect(rowsOf(await call("task_list", { ids: [review[2]!.id] }))).toEqual(
      []
    );
    expect(
      rowsOf(
        await call("task_list", { ids: [review[2]!.id], archived: true })
      ).map((t) => t.id)
    ).toEqual([review[2]!.id]);
    expect(
      rowsOf(await call("task_list", { columns: ["done"], ids: [backlog.id] }))
    ).toEqual([]);
  });

  it("rejects ambiguous, unknown and unbounded requests", async () => {
    await insertAgent("agt_reader", "idle");
    const call = tools("agt_reader", projectId);
    const both = await call("task_list", {
      column: "done",
      columns: ["done"],
    });
    expect(both.isError).toBe(true);
    expect(both.content[0]!.text).toMatch(/not both/);
    const unknown = await call("task_list", { columns: ["done", "shipped"] });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toMatch(/"shipped" not found/);
    const bodies = await call("task_list", { fields: ["id", "body"] });
    expect(bodies.isError).toBe(true);
    expect(bodies.content[0]!.text).toMatch(/body needs ids/);
  });
});

// ── Review follow-ups ───────────────────────────────────────────────

describe("concurrent transitions", () => {
  it("fires once when the same move lands twice at once", async () => {
    const ready = await withTrigger("ready");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await Promise.all([
      service.updateTask(task.id, { columnId: ready }, USER),
      service.updateTask(task.id, { columnId: ready }, USER),
    ]);
    expect(launches).toHaveLength(1);
    const kinds = (await service.getTaskDetail(task.id)).events.map(
      (e) => e.kind
    );
    expect(kinds.filter((k) => k === "moved")).toHaveLength(1);
  });

  // Hold an actual initial database read to exercise slow CI scheduling
  // deterministically, while leaving later observations of persisted state free.
  function holdInitialRead() {
    let entered!: () => void;
    let open!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const released = new Promise<void>((resolve) => (open = resolve));
    const getTask = service.store.getTask.bind(service.store);
    const spy = vi
      .spyOn(service.store, "getTask")
      .mockImplementationOnce(async (...args) => {
        entered();
        await released;
        return getTask(...args);
      });
    return { entered: started, open, restore: () => spy.mockRestore() };
  }

  it.each([false, true])(
    "serializes a newer move behind a slow launch (held initial read: %s)",
    async (holdRead) => {
      const ready = await withTrigger("ready");
      const backlog = await columnId("backlog");
      const task = await service.createTask({ projectId, title: "t" }, USER);
      let open!: () => void;
      launchGate = new Promise((resolve) => (open = resolve));
      const entered = new Promise<void>((resolve) => (launchEntered = resolve));
      const initialRead = holdRead ? holdInitialRead() : null;
      const first = service.updateTask(task.id, { columnId: ready }, USER);
      const second = service.updateTask(
        task.id,
        { columnId: backlog, confirmRelaunch: true },
        USER
      );
      // Observe rejection immediately even if a setup/assertion fails first.
      const settled = Promise.allSettled([first, second]);
      try {
        if (initialRead) {
          await initialRead.entered;
          expect((await service.requireTask(task.id)).columnId).toBe(backlog);
          expect(launches).toHaveLength(0);
          initialRead.open();
        }
        await Promise.race([entered, first]);
        expect(launches).toHaveLength(1);
        // The newer move is waiting on the entered launch, not racing it.
        expect((await service.requireTask(task.id)).columnId).toBe(ready);
        open();
        await Promise.all([first, second]);
        const final = await service.requireTask(task.id);
        expect(final.columnId).toBe(backlog);
        const kinds = (await service.getTaskDetail(task.id)).events.map(
          (e) => e.kind
        );
        expect(kinds.slice(-2)).toEqual(["assigned", "moved"]);
      } finally {
        initialRead?.open();
        open();
        await settled;
        initialRead?.restore();
      }
    }
  );

  it.each([false, true])(
    "a launch that finds the task moved away does not assign (held initial read: %s)",
    async (holdRead) => {
      await withTrigger("ready");
      const ready = await columnId("ready");
      const backlog = await columnId("backlog");
      const task = await service.createTask({ projectId, title: "t" }, USER);
      let open!: () => void;
      launchGate = new Promise((resolve) => (open = resolve));
      const entered = new Promise<void>((resolve) => (launchEntered = resolve));
      const initialRead = holdRead ? holdInitialRead() : null;
      const move = service.updateTask(task.id, { columnId: ready }, USER);
      const settled = Promise.allSettled([move]);
      try {
        if (initialRead) {
          await initialRead.entered;
          expect((await service.requireTask(task.id)).columnId).toBe(backlog);
          expect(launches).toHaveLength(0);
          initialRead.open();
        }
        await Promise.race([entered, move]);
        expect((await service.requireTask(task.id)).columnId).toBe(ready);
        // A write from outside this process's lock moves it on mid-launch.
        await pool.query("UPDATE tasks SET column_id = $2 WHERE id = $1", [
          task.id,
          backlog,
        ]);
        open();
        const after = await move;
        expect(launches).toHaveLength(1);
        expect(after.columnId).toBe(backlog);
        expect(after.assignedAgentId).toBeNull();
        expect((await service.requireTask(task.id)).assignedAgentId).toBeNull();
        expect(posts).toHaveLength(0);
        const kinds = (await service.getTaskDetail(task.id)).events.map(
          (e) => e.kind
        );
        expect(kinds).toContain("trigger_launched");
        expect(kinds).not.toContain("assigned");
      } finally {
        initialRead?.open();
        open();
        await settled;
        initialRead?.restore();
      }
    }
  );

  it("skips a move whose source column changed underneath it", async () => {
    const ready = await withTrigger("ready");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const moved = await service.store.updateTask(
      task.id,
      { columnId: ready },
      { fromColumnId: "tcol_not_its_column" }
    );
    expect(moved).toBe(false);
    expect((await service.requireTask(task.id)).columnId).toBe(task.columnId);
  });

  it("posts one assignment for two overlapping self-assignments", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await Promise.all([
      call("task_update", { id: task.id, assign: "self" }),
      call("task_update", { id: task.id, assign: "self" }),
    ]);
    expect(posts).toHaveLength(1);
  });
});

describe("access ceiling", () => {
  it("a restricted agent's move cannot launch a full-access template", async () => {
    const ready = await columnId("ready");
    await service.updateColumn(ready, {
      trigger: { templateId: FULL_TEMPLATE_ID },
    });
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const task = await service.createTask({ projectId, title: "t" }, USER);
    const result = await call("task_update", { id: task.id, column: "ready" });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      column: "ready",
      latestFailure: {
        reason: "restricted agent cannot launch a full-access template",
      },
    });
    expect(launches).toHaveLength(0);
  });

  it("a restricted agent's fireOnCreate cannot launch one either", async () => {
    const ready = await columnId("ready");
    await service.updateColumn(ready, {
      trigger: { templateId: FULL_TEMPLATE_ID, fireOnCreate: true },
    });
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const created = await call("task_create", { title: "t", column: "ready" });
    const task = await service.requireTask(
      created.structuredContent!.id as string
    );
    expect(task.columnId).toBe(ready);
    expect(task.latestFailure?.reason).toBe(
      "restricted agent cannot launch a full-access template"
    );
    expect(launches).toHaveLength(0);
  });

  it("full-access agents and people may", async () => {
    const ready = await columnId("ready");
    await service.updateColumn(ready, {
      trigger: { templateId: FULL_TEMPLATE_ID, assign: false },
    });
    await insertAgent("agt_full");
    const call = tools("agt_full", projectId, { fullAccess: true });
    const a = await service.createTask({ projectId, title: "a" }, USER);
    await call("task_update", { id: a.id, column: "ready" });
    const b = await service.createTask({ projectId, title: "b" }, USER);
    await service.updateTask(b.id, { columnId: ready }, USER);
    expect(launches).toHaveLength(2);
  });

  it("holds for a manual launch by an agent", async () => {
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await expect(
      service.launchAgent(
        task.id,
        { templateId: FULL_TEMPLATE_ID },
        { kind: "agent", agentId: "agt_x" }
      )
    ).rejects.toThrow(/restricted agent/);
    expect(launches).toHaveLength(0);
  });
});

describe("tool project scope", () => {
  it("refuses another project's board and tasks", async () => {
    await insertAgent("agt_tool");
    const call = tools("agt_tool", projectId);
    const theirs = await service.createTask(
      { projectId: otherProjectId, title: "theirs" },
      USER
    );
    const cases: Array<[string, Record<string, unknown>]> = [
      ["task_list", { projectId: otherProjectId }],
      ["task_create", { title: "x", projectId: otherProjectId }],
      ["task_get", { id: theirs.id }],
      ["task_watch", { id: theirs.id }],
      ["task_unwatch", { id: theirs.id }],
      ["task_update", { id: theirs.id, title: "mine now" }],
    ];
    for (const [name, args] of cases) {
      const result = await call(name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0]!.text, name).toMatch(/own project/);
    }
    const comment = await call("task_comment", { id: theirs.id, text: "hi" });
    expect(comment.isError).toBe(true);
    expect(comment.content[0]!.text).toMatch(/not in task .*'s project/);
    expect((await service.requireTask(theirs.id)).title).toBe("theirs");
  });

  it("places a moved projectless agent where its task tools do, by the workspace's repo", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "scope-")));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    const repo = async (dir: string) => {
      await mkdir(dir, { recursive: true });
      git(dir, "init", "-q");
      git(
        dir,
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init"
      );
    };
    const a = path.join(root, "a");
    const b = path.join(root, "longer-b");
    await repo(a);
    await repo(b);
    const ids: Record<string, string> = {};
    for (const [name, repoRoot] of [
      ["A", a],
      ["B", b],
    ] as const) {
      ids[name] = (
        await pool.query(
          `INSERT INTO projects (id, name, repo_root, color) VALUES (gen_random_uuid(), $1, $2, '#336699') RETURNING id`,
          [name, repoRoot]
        )
      ).rows[0].id;
    }
    const chat = (agent: Parameters<typeof agentTaskProject>[0]) =>
      agentTaskProject(agent, (input) => service.projectForAgent(input));
    // What routes/mcp.ts hands the task tools: cwd is the workspace, and
    // repoRoot is probed from it.
    const mcp = async (agent: { workspacePath: string; cwd: string }) => {
      const workspaceDir = agent.workspacePath ?? agent.cwd;
      return service.projectForAgent(
        taskScopeInput(null, workspaceDir, await resolveRepoRoot(workspaceDir))
      );
    };
    const base = {
      id: "agt_project_scope",
      projectId: null,
      cwd: path.join(root, "elsewhere"),
      worktreePath: null,
      baseBranch: null,
    };
    try {
      // A worktree of A that lives under B's directory.
      const nested = path.join(b, "worktrees", "a");
      git(a, "worktree", "add", "-q", nested);
      const inNested = { ...base, workspacePath: nested };
      await expect(chat(inNested)).resolves.toBe(await mcp(inNested));
      // Moved to an external worktree of B, it is B for both, whatever
      // stale git context it still carries for A.
      const outside = path.join(root, "outside-b");
      git(b, "worktree", "add", "-q", outside);
      const moved = {
        ...base,
        workspacePath: outside,
        gitContext: { worktreePath: a, isWorktree: false },
      };
      await expect(chat(moved)).resolves.toBe(ids.B);
      await expect(mcp(moved)).resolves.toBe(ids.B);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("places a projectless agent by its workspace", async () => {
    await insertAgent("agt_loose");
    const call = tools("agt_loose", null, {
      paths: [`${REPO}/packages/app`],
    });
    const created = await call("task_create", { title: "found my board" });
    expect(
      (await service.requireTask(created.structuredContent!.id as string))
        .projectId
    ).toBe(projectId);
    const lost = tools("agt_loose", null, { paths: ["/elsewhere"] });
    expect((await lost("task_list", {})).isError).toBe(true);
  });
});

describe("assign self", () => {
  it("cannot take over a running agent's task", async () => {
    await withTrigger("ready");
    await insertAgent("agt_a");
    await insertAgent("agt_b");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    posts = [];
    const call = tools("agt_b", projectId);
    const result = await call("task_update", {
      id: task.id,
      assign: "self",
      column: "ready",
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "agent_working" },
    });
    const after = await service.requireTask(task.id);
    expect(after.assignedAgentId).toBe("agt_a");
    expect(after.columnId).toBe(task.columnId);
    expect(launches).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it("cannot take it over without a move either", async () => {
    await insertAgent("agt_a");
    await insertAgent("agt_b");
    const task = await service.createTask({ projectId, title: "t" }, USER);
    await service.updateTask(task.id, { assignedAgentId: "agt_a" }, USER);
    posts = [];
    const call = tools("agt_b", projectId);
    const result = await call("task_update", { id: task.id, assign: "self" });
    expect(result.isError).toBe(true);
    expect((await service.requireTask(task.id)).assignedAgentId).toBe("agt_a");
    expect(posts).toHaveLength(0);

    // Once agt_a has stopped, agt_b may pick the task up.
    agents.set("agt_a", { ...agents.get("agt_a")!, status: "stopped" });
    await call("task_update", { id: task.id, assign: "self" });
    expect((await service.requireTask(task.id)).assignedAgentId).toBe("agt_b");
  });
});

describe("agents created for a task", () => {
  it("briefs on the task and assigns the created agent", async () => {
    await insertAgent("agt_new");
    const task = await service.createTask(
      { projectId, title: "Wire it", body: "Do the thing." },
      USER
    );
    await withTrigger("in_review");
    const briefing = await service.briefingFor(task.id);
    expect(briefing.projectId).toBe(projectId);
    expect(briefing.name).toBe("Wire it");
    expect(briefing.text).toContain(task.id);
    expect(briefing.text).toContain(
      'Columns: backlog (you are here) → ready → in_progress → in_review (launches "Builder") → done (completes the task)'
    );
    // A deleted template leaves its id in the trigger; the move would fail.
    await pool.query(
      `UPDATE task_columns SET trigger = jsonb_set(trigger, '{templateId}', '"tpl_deleted"') WHERE id = $1`,
      [await columnId("in_review")]
    );
    expect((await service.briefingFor(task.id)).text).toContain(
      "in_review (its trigger's template is missing, so nothing launches)"
    );
    expect(briefing.text).toContain("Do the thing.");
    posts = [];
    await service.assignCreated(task.id, "agt_new");
    const detail = await service.getTaskDetail(task.id);
    expect(detail.assignedAgentId).toBe("agt_new");
    expect(detail.agents.map((a) => a.role)).toEqual(["manual"]);
    // Its first prompt carries the briefing; no assignment post is queued
    // to start a turn before the engine is up.
    expect(posts).toEqual([]);
    await expect(service.briefingFor("tsk_missing")).rejects.toMatchObject({
      status: 404,
    });
  });
});

it("stores task attachments and links, briefs agents, and cleans up on deletion", async () => {
  const buffer = Buffer.from("# Task context\nRead me");
  const task = await service.createTask(
    { projectId, title: "With context" },
    { kind: "user" },
    {
      startupFiles: [startupFileUpload("context.md", "context.md", buffer)],
      startupLinks: [
        "https://example.com/context",
        "https://example.com/context",
      ],
    }
  );
  const detail = await service.getTaskDetail(task.id);
  expect(detail.attachments).toEqual([
    expect.objectContaining({
      name: "context.md",
      mimeType: "text/markdown",
      size: buffer.length,
    }),
  ]);
  expect(task.links).toEqual([
    {
      kind: "url",
      url: "https://example.com/context",
      label: "https://example.com/context",
    },
  ]);
  const attachment = await service.attachmentFile(
    task.id,
    detail.attachments[0]!.id
  );
  expect(path.dirname(attachment.path)).toBe(
    path.resolve(filesRoot, "tasks", task.id)
  );
  expect(path.basename(attachment.path)).toMatch(
    /^context-\d{4}(?:-\d{2}){5}-\d{3}-1\.md$/
  );
  expect((await stat(attachment.path)).mode & 0o777).toBe(
    0o666 & ~process.umask()
  );
  expect((await stat(path.dirname(attachment.path))).mode & 0o777).toBe(
    0o777 & ~process.umask()
  );
  expect(await readFile(attachment.path)).toEqual(buffer);
  expect((await service.briefingFor(task.id)).text).toContain(
    `context.md (text/markdown) — ${attachment.path}`
  );
  await service.launchAgent(
    task.id,
    { templateId: TEMPLATE_ID },
    { kind: "user" }
  );
  expect(launches[0]!.appendix).toContain(attachment.path);
  await service.deleteTask(task.id);
  await expect(
    readdir(path.join(filesRoot, "tasks", task.id))
  ).rejects.toThrow();
  expect(
    (
      await pool.query("SELECT * FROM task_attachments WHERE task_id = $1", [
        task.id,
      ])
    ).rowCount
  ).toBe(0);
});

it("validates context before creating a task and rolls back a failed disk write", async () => {
  await expect(
    service.createTask(
      { projectId, title: "Invalid" },
      { kind: "user" },
      { startupLinks: ["file:///tmp/private"] }
    )
  ).rejects.toThrow("http or https");
  const blockedRoot = path.join(filesRoot, "blocked");
  await writeFile(blockedRoot, "not a directory");
  const failing = build(blockedRoot);
  await expect(
    failing.createTask(
      { projectId, title: "Disk failure" },
      { kind: "user" },
      {
        startupFiles: [
          startupFileUpload(
            "context.txt",
            "context.txt",
            Buffer.from("context")
          ),
        ],
      }
    )
  ).rejects.toThrow();
  expect(await service.listTasks({ projectId })).toEqual([]);
});

it("removes partially written attachments when attachment storage fails", async () => {
  const insert = service.store.insertAttachment.bind(service.store);
  const write = vi
    .spyOn(service.store, "insertAttachment")
    .mockImplementationOnce(insert)
    .mockRejectedValueOnce(new Error("attachment row unavailable"));
  const before = await readdir(path.join(filesRoot, "tasks")).catch(() => []);
  await expect(
    service.createTask(
      { projectId, title: "Partial" },
      { kind: "user" },
      {
        startupFiles: ["first.txt", "second.txt"].map((name) =>
          startupFileUpload(name, name, Buffer.from("context"))
        ),
      }
    )
  ).rejects.toThrow("attachment row unavailable");
  write.mockRestore();
  expect(await service.listTasks({ projectId })).toEqual([]);
  expect(await readdir(path.join(filesRoot, "tasks"))).toEqual(before);
  expect((await pool.query("SELECT * FROM task_attachments")).rowCount).toBe(0);
});

it("deleting a project cleans up its task attachment directories after cascading the rows", async () => {
  const task = await service.createTask(
    { projectId, title: "Project context" },
    { kind: "user" },
    {
      startupFiles: [
        startupFileUpload("context.txt", "context.txt", Buffer.from("context")),
      ],
    }
  );
  const detail = await service.getTaskDetail(task.id);
  const dir = path.join(filesRoot, "tasks", task.id);
  expect(await readdir(dir)).toHaveLength(1);
  const app = Fastify();
  try {
    await registerProjectRoutes(app, {
      pool,
      taskService: service,
      publishUiEvent: () => {},
    });
    const response = await app.inject({
      method: "DELETE",
      url: `/api/v1/projects/${projectId}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    await expect(readdir(dir)).rejects.toThrow();
    expect(await service.store.getTask(task.id)).toBeNull();
    expect(
      (
        await pool.query("SELECT * FROM task_attachments WHERE id = $1", [
          detail.attachments[0]!.id,
        ])
      ).rowCount
    ).toBe(0);
  } finally {
    await app.close();
  }
});

describe("task archive", () => {
  it("archives and restores idempotently, preserving task context and completion history", async () => {
    const done = await columnId("done");
    await insertAgent("agt_archive", "stopped");
    const task = await service.createTask(
      { projectId, columnId: done, title: "Keep context" },
      USER,
      {
        startupFiles: [
          startupFileUpload("archive.md", "archive.md", Buffer.from("context")),
        ],
        startupLinks: ["https://example.com/archive"],
      }
    );
    await service.updateTask(task.id, { assignedAgentId: "agt_archive" }, USER);
    const before = await service.getTaskDetail(task.id);
    published = [];
    const archived = await service.archiveTask(task.id, USER);
    expect(archived.archivedAt).toBeTruthy();
    expect((await service.archiveTask(task.id, USER)).archivedAt).toBe(
      archived.archivedAt
    );
    expect(published).toHaveLength(1);
    expect((await service.getBoard(projectId)).tasks).toEqual([]);
    expect(await service.listTasks({ projectId })).toEqual([]);
    expect(
      (await service.getBoard(projectId, { archived: true })).tasks.map(
        (t) => t.id
      )
    ).toEqual([task.id]);
    expect(
      (await service.listTasks({ projectId, archived: true })).map((t) => t.id)
    ).toEqual([task.id]);
    expect(await service.listTasks({ assignedAgentId: "agt_archive" })).toEqual(
      []
    );
    await expect(
      service.updateTask(task.id, { columnId: await columnId("backlog") }, USER)
    ).rejects.toMatchObject({ status: 409, code: "task_archived" });
    await service.updateTask(task.id, { title: "Edited while archived" }, USER);
    await service.restoreTask(task.id, USER);
    await service.restoreTask(task.id, USER);
    const after = await service.getTaskDetail(task.id);
    expect(after.archivedAt).toBeNull();
    for (const key of [
      "columnId",
      "completedAt",
      "assignedAgentId",
      "links",
      "agents",
      "attachments",
    ] as const)
      expect(after[key]).toEqual(before[key]);
    expect(after.events.slice(0, before.events.length)).toEqual(before.events);
    expect(after.events.filter((e) => e.kind === "archived")).toHaveLength(1);
    expect(after.events.filter((e) => e.kind === "restored")).toHaveLength(1);
    expect((await service.getBoard(projectId)).tasks.map((t) => t.id)).toEqual([
      task.id,
    ]);
    expect(launches).toHaveLength(0);
  });

  it("restores in a trigger column without launching an agent", async () => {
    const ready = await withTrigger("ready");
    const task = await service.createTask(
      { projectId, columnId: ready, title: "No launch" },
      USER
    );
    await service.archiveTask(task.id, USER);
    await service.restoreTask(task.id, USER);
    expect(launches).toEqual([]);
    expect((await service.requireTask(task.id)).columnId).toBe(ready);
  });

  it("archives only active tasks in the project's done column, emits events, and publishes once", async () => {
    const done = await columnId("done");
    const backlog = await columnId("backlog");
    const otherDone = (await service.getBoard(otherProjectId)).columns.find(
      (c) => c.isDone
    )!.id;
    const a = await service.createTask(
      { projectId, columnId: done, title: "a" },
      USER
    );
    const b = await service.createTask(
      { projectId, columnId: done, title: "b" },
      USER
    );
    const already = await service.createTask(
      { projectId, columnId: done, title: "already" },
      USER
    );
    const active = await service.createTask(
      { projectId, columnId: backlog, title: "active" },
      USER
    );
    const other = await service.createTask(
      { projectId: otherProjectId, columnId: otherDone, title: "other" },
      USER
    );
    await service.archiveTask(already.id, USER);
    published = [];
    await expect(
      service.archiveColumn(projectId, backlog, USER)
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.archiveColumn(projectId, otherDone, USER)
    ).rejects.toMatchObject({ status: 400 });
    const result = await service.archiveColumn(projectId, done, USER);
    expect(result.archived).toBe(2);
    expect(result.taskIds.sort()).toEqual([a.id, b.id].sort());
    expect(published).toHaveLength(1);
    expect((await service.archiveColumn(projectId, done, USER)).archived).toBe(
      0
    );
    expect(published).toHaveLength(1);
    expect((await service.requireTask(active.id)).archivedAt).toBeNull();
    expect((await service.requireTask(other.id)).archivedAt).toBeNull();
    for (const id of [a.id, b.id]) {
      expect((await service.getTaskDetail(id)).events.at(-1)).toMatchObject({
        kind: "archived",
        data: { bulk: true, columnId: done },
      });
    }
    expect(
      (await service.getTaskDetail(already.id)).events.filter(
        (e) => e.kind === "archived"
      )
    ).toHaveLength(1);
  });
});

describe("task template overrides", () => {
  const LEAD = "tpl_lead";
  let selected: TemplateRecord | null;
  beforeEach(() => {
    selected = template({
      persona: null,
      id: LEAD,
      name: "Lead",
      agentType: "codex",
      model: "gpt-5.5",
      fullAccess: false,
      useWorktree: true,
      baseBranch: "main",
      branchName: "lead-task",
    });
    service = build(filesRoot, {
      getTemplate: async (id) =>
        id === LEAD
          ? selected
          : id === TEMPLATE_ID
            ? template({ id })
            : id === OTHER_TEMPLATE_ID
              ? template({ id, projectId: otherProjectId })
              : id === FULL_TEMPLATE_ID
                ? template({ id, fullAccess: true })
                : null,
    });
  });

  it.each([
    ["column", "opencode"],
    ["task", "opencode"],
    ["column", "claude"],
    ["task", "codex"],
  ] as const)(
    "inherits template access when a %s override switches a %s template to Antigravity",
    async (source, agentType) => {
      selected = {
        ...selected!,
        agentType,
        model: null,
        fullAccess: true,
      };
      const model = "gemini-4-hydrogen";
      const stage = await withTrigger("ready", {
        templateId: LEAD,
        ...(source === "column" ? { agentType: "antigravity", model } : {}),
      });
      const task = await service.createTask(
        {
          projectId,
          title: "Runtime override",
          ...(source === "task"
            ? { launchAgentType: "antigravity", launchModel: model }
            : {}),
        },
        USER
      );
      await service.updateTask(task.id, { columnId: stage }, USER);
      expect(launches[0]?.resolvedTemplate).toMatchObject({
        agentType: "antigravity",
        model,
        fullAccess: true,
      });
    }
  );

  it("normalizes a saved restricted OpenCode template before a task trigger launches", async () => {
    selected = { ...selected!, agentType: "opencode", model: null };
    const stage = await withTrigger("in_progress", {
      agentType: "claude",
      model: "haiku",
    });
    const task = await service.createTask(
      {
        projectId,
        title: "OpenCode task",
        launchTemplateId: LEAD,
      },
      USER
    );
    await service.updateTask(task.id, { columnId: stage }, USER);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      resolvedTemplate: { agentType: "opencode", fullAccess: true },
    });
  });

  it("inherits runtime overrides, selects the full task template for all triggers, and snapshots the actual launch", async () => {
    const implementation = await withTrigger("in_progress", {
      agentType: "claude",
      model: "haiku",
    });
    const review = await withTrigger("in_review", {
      agentType: "claude",
      model: "sonnet",
    });
    const task = await service.createTask(
      {
        projectId,
        title: "Large task",
        launchTemplateId: LEAD,
      },
      USER
    );
    expect(launches).toHaveLength(0);
    const configuration = {
      agentType: "codex",
      model: "gpt-5.5",
      useWorktree: true,
      baseBranch: "main",
    };
    await service.updateTask(task.id, { columnId: implementation }, USER);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      templateId: LEAD,
      resolvedTemplate: configuration,
    });
    expect(launches[0].agentType).toBeUndefined();
    const history = (await service.getTaskDetail(task.id)).events.find(
      (e) => e.kind === "trigger_launched"
    )!;
    expect(history.data).toMatchObject({
      source: "task",
      columnId: implementation,
      templateId: LEAD,
      configuration: configuration,
    });
    await service.updateTask(
      task.id,
      { columnId: review, confirmRelaunch: true },
      {
        kind: "agent",
        agentId: (await service.requireTask(task.id)).assignedAgentId!,
      }
    );
    expect(launches[1]).toMatchObject({
      templateId: LEAD,
      resolvedTemplate: configuration,
    });
    selected = { ...selected!, model: "gpt-5.6-sol", name: "Edited lead" };
    await service.updateTask(task.id, { launchTemplateId: null }, USER);
    expect(launches).toHaveLength(2);
    expect(
      (await service.getTaskDetail(task.id)).events.find(
        (e) => e.id === history.id
      )?.data
    ).toEqual(history.data);
    await service.updateTask(
      task.id,
      { columnId: implementation, confirmRelaunch: true },
      {
        kind: "agent",
        agentId: (await service.requireTask(task.id)).assignedAgentId!,
      }
    );
    expect(launches[2]).toMatchObject({
      templateId: TEMPLATE_ID,
      agentType: "claude",
      model: "haiku",
    });
    await service.updateTask(
      task.id,
      { columnId: review, confirmRelaunch: true },
      {
        kind: "agent",
        agentId: (await service.requireTask(task.id)).assignedAgentId!,
      }
    );
    expect(launches[3]).toMatchObject({
      templateId: TEMPLATE_ID,
      model: "sonnet",
    });
  });

  it("atomically sets on move and on create while preserving fireOnCreate and assign", async () => {
    const stage = await withTrigger("ready", {
      fireOnCreate: true,
      assign: false,
    });
    const created = await service.createTask(
      {
        projectId,
        title: "Create override",
        columnId: stage,
        launchTemplateId: LEAD,
      },
      USER
    );
    expect(created.assignedAgentId).toBeNull();
    expect(launches.map((l) => l.templateId)).toEqual([LEAD]);
    const task = await service.createTask(
      { projectId, title: "Set with move" },
      USER
    );
    await service.updateTask(
      task.id,
      {
        columnId: stage,
        launchTemplateId: LEAD,
      },
      USER
    );
    expect(launches.map((l) => l.templateId)).toEqual([LEAD, LEAD]);
  });

  it("rejects foreign/unavailable templates and restricted full-access selections without partial edits", async () => {
    const stage = await withTrigger("ready");
    const task = await service.createTask(
      { projectId, title: "Original" },
      USER
    );
    for (const launchTemplateId of [OTHER_TEMPLATE_ID, "deleted"]) {
      await expect(
        service.updateTask(
          task.id,
          { title: "Wrong", columnId: stage, launchTemplateId },
          USER
        )
      ).rejects.toThrow();
    }
    await expect(
      service.updateTask(
        task.id,
        { launchTemplateId: FULL_TEMPLATE_ID },
        { kind: "agent", agentId: "restricted" }
      )
    ).rejects.toThrow("restricted agent cannot launch a full-access template");
    expect(await service.requireTask(task.id)).toMatchObject({
      title: "Original",
      columnId: task.columnId,
      launchTemplateId: null,
    });
    expect(launches).toHaveLength(0);
  });

  it("fails unavailable or mutated templates visibly at launch without falling back and recovers by clearing", async () => {
    const stage = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Missing lead",
        launchTemplateId: LEAD,
      },
      USER
    );
    selected = null;
    const moved = await service.updateTask(task.id, { columnId: stage }, USER);
    expect(moved.latestFailure?.reason).toContain(LEAD);
    expect(launches).toHaveLength(0);
    await service.updateTask(task.id, { launchTemplateId: null }, USER);
    await service.updateTask(task.id, { columnId: task.columnId }, USER);
    await service.updateTask(task.id, { columnId: stage }, USER);
    expect(launches.map((l) => l.templateId)).toEqual([TEMPLATE_ID]);
  });

  it("revalidates scope, model, and access at launch and rejects invalid writes", async () => {
    const stage = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Mutable lead",
        launchTemplateId: LEAD,
      },
      USER
    );
    for (const mutation of [
      { projectId: otherProjectId },
      { model: "invalid-model" },
      { fullAccess: true },
    ]) {
      selected = {
        ...template({ id: LEAD, agentType: "codex", model: "gpt-5.5" }),
        ...mutation,
      };
      await expect(
        service.updateTask(
          task.id,
          { launchTemplateId: LEAD },
          { kind: "agent", agentId: "restricted" }
        )
      ).rejects.toThrow();
      const moved = await service.updateTask(
        task.id,
        { columnId: stage },
        { kind: "agent", agentId: "restricted" }
      );
      expect(moved.latestFailure).not.toBeNull();
      await service.updateTask(task.id, { columnId: task.columnId }, USER);
    }
    expect(launches).toHaveLength(0);
  });

  it("serializes preference edits behind in-flight moves and never launches twice", async () => {
    const stage = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Concurrent",
        launchTemplateId: LEAD,
      },
      USER
    );
    let release!: () => void;
    launchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      launchEntered = resolve;
    });
    const moving = service.updateTask(task.id, { columnId: stage }, USER);
    await entered;
    const clearing = service.updateTask(
      task.id,
      { launchTemplateId: null },
      USER
    );
    const duplicate = expect(
      service.updateTask(task.id, { columnId: stage }, USER)
    ).rejects.toMatchObject({ code: "agent_launching" });
    expect(launches).toHaveLength(1);
    release();
    await Promise.all([moving, clearing, duplicate]);
    expect(launches.map((l) => l.templateId)).toEqual([LEAD]);
    expect((await service.requireTask(task.id)).launchTemplateId).toBeNull();
  });
});

describe("task runtime overrides", () => {
  const LEAD = "tpl_lead_runtime";
  const lead = () =>
    template({
      id: LEAD,
      agentType: "codex",
      model: "gpt-5.5",
      effort: "high",
      useWorktree: true,
      baseBranch: "main",
      branchName: "lead-runtime",
    });
  let templateReads: string[];
  beforeEach(() => {
    templateReads = [];
    service = build(filesRoot, {
      getTemplate: async (id) => {
        templateReads.push(id);
        return id === LEAD
          ? lead()
          : id === TEMPLATE_ID
            ? template({ id, effort: "high" })
            : id === FULL_TEMPLATE_ID
              ? template({ id, fullAccess: true })
              : null;
      },
    });
  });

  const launched = async (taskId: string) =>
    (await service.getTaskDetail(taskId)).events.filter(
      (e) => e.kind === "trigger_launched"
    );

  it("leaves tasks without an override on the column's runtime and model", async () => {
    const ready = await withTrigger("ready", {
      agentType: "claude",
      model: "haiku",
      assign: false,
    });
    const task = await service.createTask({ projectId, title: "Plain" }, USER);
    expect(task).toMatchObject({ launchAgentType: null, launchModel: null });
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[0]).toMatchObject({ agentType: "claude", model: "haiku" });
    expect(launches[0]!.resolvedTemplate).toMatchObject({
      agentType: "claude",
      model: "haiku",
    });
    expect((await launched(task.id))[0]!.data.runtimeOverride).toBeUndefined();
  });

  it("applies an explicit pair over the column for this task only, persists across relaunches, snapshots, and clears", async () => {
    const ready = await withTrigger("ready", {
      agentType: "claude",
      model: "haiku",
      effort: "low",
      assign: false,
    });
    const before = (await service.getBoard(projectId)).columns.find(
      (c) => c.id === ready
    )!.trigger;
    const task = await service.createTask(
      {
        projectId,
        title: "Switch to codex",
        launchAgentType: "codex",
        launchModel: "gpt-5.5",
      },
      USER
    );
    expect(task).toMatchObject({
      launchAgentType: "codex",
      launchModel: "gpt-5.5",
    });
    const other = await service.createTask(
      { projectId, title: "Neighbour" },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    await service.updateTask(other.id, { columnId: ready }, USER);
    expect(launches[0]!.resolvedTemplate).toMatchObject({
      agentType: "codex",
      model: "gpt-5.5",
      effort: null,
    });
    expect(launches[1]!.resolvedTemplate).toMatchObject({
      agentType: "claude",
      model: "haiku",
      effort: "low",
    });
    const [first] = await launched(task.id);
    expect(first!.data).toMatchObject({
      source: "column",
      runtimeOverride: { agentType: "codex", model: "gpt-5.5" },
      configuration: { agentType: "codex", model: "gpt-5.5", effort: null },
    });
    // Neither the column nor the template changed.
    expect(
      (await service.getBoard(projectId)).columns.find((c) => c.id === ready)!
        .trigger
    ).toEqual(before);

    // Re-entry (a retry) launches the same stored intent.
    await service.updateTask(task.id, { columnId: other.columnId }, USER);
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[2]!.resolvedTemplate).toMatchObject({
      agentType: "codex",
      model: "gpt-5.5",
    });

    // Editing the override never rewrites history and launches nothing.
    await service.updateTask(
      task.id,
      { launchAgentType: "claude", launchModel: "opus" },
      USER
    );
    expect(launches).toHaveLength(3);
    expect((await launched(task.id))[0]!.data).toEqual(first!.data);

    const cleared = await service.updateTask(
      task.id,
      { launchAgentType: null },
      USER
    );
    expect(cleared).toMatchObject({ launchAgentType: null, launchModel: null });
    await service.updateTask(task.id, { columnId: other.columnId }, USER);
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[3]!.resolvedTemplate).toMatchObject({
      agentType: "claude",
      model: "haiku",
      effort: "low",
    });
  });

  it("keeps the column effort only for an unchanged pair and drops it for another model", async () => {
    const ready = await withTrigger("ready", {
      agentType: "claude",
      model: "haiku",
      effort: "low",
      assign: false,
    });
    const same = await service.createTask(
      {
        projectId,
        title: "Same pair",
        launchAgentType: "claude",
        launchModel: "haiku",
      },
      USER
    );
    await service.updateTask(same.id, { columnId: ready }, USER);
    expect(launches[0]!.resolvedTemplate).toMatchObject({
      agentType: "claude",
      model: "haiku",
      effort: "low",
    });
    const other = await service.createTask(
      {
        projectId,
        title: "Other model",
        launchAgentType: "claude",
        launchModel: "sonnet",
      },
      USER
    );
    await service.updateTask(other.id, { columnId: ready }, USER);
    expect(launches[1]!.resolvedTemplate).toMatchObject({
      agentType: "claude",
      model: "sonnet",
      effort: null,
    });
    expect((await launched(other.id))[0]!.data).toMatchObject({
      runtimeOverride: { agentType: "claude", model: "sonnet" },
      configuration: { agentType: "claude", model: "sonnet", effort: null },
    });
  });

  it.each([
    ["move", false],
    ["fire-on-create", true],
  ])(
    "keeps the column effort when the task pair equals the template's inherited model (%s)",
    async (_path, fireOnCreate) => {
      // The column inherits the template's runtime and model (both null).
      const ready = await withTrigger(fireOnCreate ? "backlog" : "ready", {
        templateId: LEAD,
        effort: "low",
        assign: false,
        fireOnCreate,
      });
      const task = await service.createTask(
        {
          projectId,
          title: "Explicit inherited pair",
          launchAgentType: "codex",
          launchModel: "gpt-5.5",
        },
        USER
      );
      if (!fireOnCreate)
        await service.updateTask(task.id, { columnId: ready }, USER);
      expect(launches[0]!.resolvedTemplate).toMatchObject({
        agentType: "codex",
        model: "gpt-5.5",
        effort: "low",
      });
    }
  );

  it("overrides the runtime of a full task template while keeping its workspace settings", async () => {
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Lead on claude",
        launchTemplateId: LEAD,
        launchAgentType: "claude",
        launchModel: "sonnet",
      },
      USER
    );
    await service.updateTask(task.id, { columnId: ready }, USER);
    expect(launches[0]).toMatchObject({ templateId: LEAD });
    expect(launches[0]!.resolvedTemplate).toMatchObject({
      agentType: "claude",
      model: "sonnet",
      effort: null,
      useWorktree: true,
      baseBranch: "main",
      branchName: "lead-runtime",
      fullAccess: false,
    });
    expect((await launched(task.id))[0]!.data).toMatchObject({
      source: "task",
      templateId: LEAD,
    });
  });

  describe("a model turned off in settings", () => {
    const turnOff = (model: string) =>
      setAgentModelAvailability("claude", {
        autoEnable: true,
        disabled: [model],
        unseen: [],
        known: null,
      });
    afterEach(() => forgetLearnedAgentModels());

    it("keeps launching a trigger saved with it, and can save it unchanged", async () => {
      const ready = await withTrigger("ready", {
        agentType: "claude",
        model: "haiku",
      });
      turnOff("haiku");
      await withTrigger("ready", {
        agentType: "claude",
        model: "haiku",
        assign: false,
      });
      const task = await service.createTask({ projectId, title: "Old" }, USER);
      await service.updateTask(task.id, { columnId: ready }, USER);
      expect(launches[0]!.resolvedTemplate).toMatchObject({ model: "haiku" });
    });

    it("keeps launching a task saved with it, and can save it unchanged", async () => {
      const ready = await withTrigger("ready");
      const pair = { launchAgentType: "claude", launchModel: "haiku" } as const;
      const task = await service.createTask(
        { projectId, title: "Old pair", ...pair },
        USER
      );
      turnOff("haiku");
      await service.updateTask(task.id, pair, USER);
      await service.updateTask(task.id, { columnId: ready }, USER);
      expect(launches[0]!.resolvedTemplate).toMatchObject({ model: "haiku" });
    });

    it("can't be newly set on a trigger or a task", async () => {
      turnOff("haiku");
      await expect(
        withTrigger("ready", { agentType: "claude", model: "haiku" })
      ).rejects.toThrow(/turned off/);
      await expect(
        service.createTask(
          {
            projectId,
            title: "New pair",
            launchAgentType: "claude",
            launchModel: "haiku",
          },
          USER
        )
      ).rejects.toThrow(/turned off/);
      expect(launches).toHaveLength(0);
    });
  });

  it.each([
    [{ launchModel: "sonnet" }, /needs launchAgentType/],
    [{ launchAgentType: "claude", launchModel: "gpt-5.5" }, /not supported/],
    [{ launchAgentType: "codex", launchModel: "opus" }, /not supported/],
    [{ launchAgentType: "nope" }, /Unsupported launchAgentType/],
    [{ launchAgentType: "claude", launchModel: " " }, /model id/],
    [{ launchAgentType: null, launchModel: "sonnet" }, /needs launchAgentType/],
    [{ launchAgentType: "claude" }, /needs an explicit launchModel/],
    [{ launchAgentType: "claude", launchModel: null }, /cannot be cleared/],
  ] as const)(
    "rejects %j before any write or launch",
    async (override, message) => {
      const ready = await withTrigger("ready", { fireOnCreate: true });
      await expect(
        service.createTask(
          {
            projectId,
            title: "Rejected create",
            columnId: ready,
            ...(override as object),
          },
          USER
        )
      ).rejects.toThrow(message);
      const task = await service.createTask(
        { projectId, title: "Original" },
        USER
      );
      await expect(
        service.updateTask(
          task.id,
          { title: "Changed", columnId: ready, ...(override as object) },
          USER
        )
      ).rejects.toThrow(message);
      expect(await service.requireTask(task.id)).toMatchObject({
        title: "Original",
        columnId: task.columnId,
        launchAgentType: null,
        launchModel: null,
      });
      expect(launches).toHaveLength(0);
      const board = await service.getBoard(projectId);
      expect(board.tasks.map((t) => t.title)).toEqual(["Original"]);
    }
  );

  it("keeps the pair explicit: no stranded model, no cleared model under a runtime", async () => {
    // A local launch target, so models are checked against this Mac's catalog.
    await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Paired",
        launchAgentType: "claude",
        launchModel: "opus",
      },
      USER
    );
    const unchanged = {
      launchAgentType: "claude",
      launchModel: "opus",
    } as const;
    await expect(
      service.updateTask(task.id, { launchAgentType: "codex" }, USER)
    ).rejects.toThrow(
      /launchModel "opus" is not supported for codex\. Send a launchModel for the new runtime, or launchAgentType: null/
    );
    expect(await service.requireTask(task.id)).toMatchObject(unchanged);
    for (const input of [
      { launchModel: null },
      { launchAgentType: "codex", launchModel: null },
      { launchModel: "gpt-5.5" },
    ] as const) {
      await expect(service.updateTask(task.id, input, USER)).rejects.toThrow();
      expect(await service.requireTask(task.id)).toMatchObject(unchanged);
    }
    // Same runtime keeps a stored model that is valid for it.
    await expect(
      service.updateTask(task.id, { launchAgentType: "claude" }, USER)
    ).resolves.toMatchObject(unchanged);
    await expect(
      service.updateTask(task.id, { launchModel: "sonnet" }, USER)
    ).resolves.toMatchObject({
      launchAgentType: "claude",
      launchModel: "sonnet",
    });
    await expect(
      service.updateTask(
        task.id,
        { launchAgentType: "codex", launchModel: "gpt-5.5" },
        USER
      )
    ).resolves.toMatchObject({
      launchAgentType: "codex",
      launchModel: "gpt-5.5",
    });
    await expect(
      service.updateTask(task.id, { launchAgentType: null }, USER)
    ).resolves.toMatchObject({ launchAgentType: null, launchModel: null });
  });

  it("enforces the pair in the database too", async () => {
    const task = await service.createTask({ projectId, title: "Raw" }, USER);
    await expect(
      pool.query(
        `UPDATE tasks SET launch_agent_type = 'claude' WHERE id = $1`,
        [task.id]
      )
    ).rejects.toThrow(/tasks_launch_runtime_pair/);
  });

  it("never lifts the restricted-caller access ceiling", async () => {
    const ready = await columnId("ready");
    await service.updateColumn(ready, {
      trigger: { templateId: FULL_TEMPLATE_ID, assign: false },
    });
    const task = await service.createTask(
      {
        projectId,
        title: "Restricted",
        launchAgentType: "codex",
        launchModel: "gpt-5.5",
      },
      USER
    );
    const moved = await service.updateTask(
      task.id,
      { columnId: ready },
      { kind: "agent", agentId: "restricted" }
    );
    expect(moved.latestFailure?.reason).toContain("restricted agent");
    expect(launches).toHaveLength(0);
    const failed = (await service.getTaskDetail(task.id)).events.find(
      (e) => e.kind === "trigger_failed"
    );
    expect(failed?.data).toMatchObject({
      runtimeOverride: { agentType: "codex", model: "gpt-5.5" },
    });
  });

  it("records trigger_failed when resolving the override's template throws", async () => {
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Store down",
        launchAgentType: "codex",
        launchModel: "gpt-5.5",
      },
      USER
    );
    service = build(filesRoot, {
      getTemplate: async () => {
        throw new Error("template store unavailable");
      },
    });
    const moved = await service.updateTask(task.id, { columnId: ready }, USER);
    expect(moved.latestFailure?.reason).toContain("template store unavailable");
    expect(launches).toHaveLength(0);
  });

  it("fails visibly at launch when the stored model leaves the catalog", async () => {
    const { setLearnedAgentModels, forgetLearnedAgentModels } =
      await import("../src/shared/agent-models.js");
    const ready = await withTrigger("ready", { assign: false });
    const task = await service.createTask(
      {
        projectId,
        title: "Retired model",
        launchAgentType: "claude",
        launchModel: "opus",
      },
      USER
    );
    setLearnedAgentModels(
      "claude",
      [{ id: "sonnet", label: "Sonnet" }],
      "sonnet"
    );
    try {
      const moved = await service.updateTask(
        task.id,
        { columnId: ready },
        USER
      );
      expect(moved.latestFailure?.reason).toMatch(/opus/);
      expect(launches).toHaveLength(0);
    } finally {
      forgetLearnedAgentModels();
    }
  });
});

it("passes normalized workspace/model options to the shared template launcher", async () => {
  const saved = template({
    id: TEMPLATE_ID,
    useWorktree: true,
    baseBranch: " origin/main ",
    branchName: " task/lead ",
    model: "haiku",
    fullAccess: false,
  });
  const createAgent = vi.fn(async () => {
    await insertAgent("agt_normalized", "idle");
    return { id: "agt_normalized" } as AgentRecord;
  });
  const templates = new TemplateService(
    {} as never,
    { createAgent } as never,
    { info: vi.fn() } as never
  );
  // The task hands the launcher a resolved snapshot; any reread would fail.
  vi.spyOn(templates.store, "getTemplate").mockRejectedValue(
    new Error("Unexpected mutable reread")
  );
  service = build(filesRoot, {
    getTemplate: async () => saved,
    launchTemplate: async (input) =>
      (await templates.launchTemplate(input)).agent,
  });
  const stage = await withTrigger("in_progress", { assign: false });
  const task = await service.createTask(
    {
      projectId,
      title: "Normalized",
      launchTemplateId: TEMPLATE_ID,
    },
    USER
  );
  await service.updateTask(task.id, { columnId: stage }, USER);
  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "claude",
      model: "haiku",
      cwd: saved.directory,
      fullAccess: false,
      useWorktree: true,
      baseBranch: "main",
      worktreeBranch: "task/lead",
    })
  );
});

it("holds creation's task lock through its fire-on-create launch before preference edits", async () => {
  const stage = await withTrigger("ready", {
    fireOnCreate: true,
    assign: false,
  });
  let release!: () => void;
  launchGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    launchEntered = resolve;
  });
  const creating = service.createTask(
    {
      projectId,
      title: "Create under lock",
      columnId: stage,
      launchTemplateId: TEMPLATE_ID,
    },
    USER
  );
  await entered;
  const id = launches[0].args["task id"];
  let edited = false;
  const editing = service
    .updateTask(id, { launchTemplateId: null }, USER)
    .then((result) => {
      edited = true;
      return result;
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(edited).toBe(false);
  release();
  await Promise.all([creating, editing]);
  expect(launches).toHaveLength(1);
  expect((await service.requireTask(id)).launchTemplateId).toBeNull();
});

it("treats an explicit selection of the default template as a full override and rolls back refused admission", async () => {
  const stage = await withTrigger("ready", { model: "haiku", assign: false });
  await service.updateColumn(stage, { capacity: 1 });
  const task = await service.createTask(
    { projectId, title: "Same template" },
    USER
  );
  await service.createTask(
    { projectId, title: "Occupant", columnId: stage },
    USER
  );
  await expect(
    service.updateTask(
      task.id,
      {
        title: "Must roll back",
        columnId: stage,
        launchTemplateId: TEMPLATE_ID,
      },
      USER
    )
  ).rejects.toMatchObject({ code: "column_capacity_exceeded" });
  expect(await service.requireTask(task.id)).toMatchObject({
    title: "Same template",
    columnId: task.columnId,
    launchTemplateId: null,
  });
  await expect(
    service.createTask(
      {
        projectId,
        title: "Refused creation",
        columnId: stage,
        launchTemplateId: TEMPLATE_ID,
      },
      USER
    )
  ).rejects.toMatchObject({ code: "column_capacity_exceeded" });
  expect((await service.getBoard(projectId)).tasks).toHaveLength(2);
  expect(launches).toHaveLength(0);
  await service.updateColumn(stage, { capacity: null });
  await service.updateTask(
    task.id,
    { columnId: stage, launchTemplateId: TEMPLATE_ID },
    USER
  );
  expect(launches).toHaveLength(1);
  expect(launches[0].resolvedTemplate).toMatchObject({ model: null });
  expect(launches[0].model).toBeUndefined();
});

it("accepts a template ID in multipart creation and rejects malformed IDs", async () => {
  const stage = await withTrigger("in_progress");
  const app = Fastify();
  await app.register(fastifyMultipart);
  await registerTaskRoutes(app, {
    taskService: service,
    projectAgentForClient: (agent) => ({ ...agent }),
  });
  try {
    const form = new FormData();
    form.set("projectId", projectId);
    form.set("title", "Context with task override");
    form.set("launchTemplateId", TEMPLATE_ID);
    const request = new Request("http://localhost/api/v1/tasks", {
      method: "POST",
      body: form,
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { "content-type": request.headers.get("content-type")! },
      payload: Buffer.from(await request.arrayBuffer()),
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().launchTemplateId).toBe(TEMPLATE_ID);
    for (const launchTemplateId of ["", {}, 12]) {
      const rejected = await app.inject({
        method: "PATCH",
        url: `/api/v1/tasks/${created.json().id}`,
        payload: { launchTemplateId },
      });
      expect(rejected.statusCode).toBe(400);
    }
    expect(launches).toHaveLength(0);
  } finally {
    await app.close();
  }
});

it("persists reusable project labels, preserves omitted edits and clears explicitly", async () => {
  const task = await service.createTask(
    {
      projectId,
      title: "Labels",
      labels: [
        { name: " Bug ", color: "red" },
        { name: "bug", color: "red" },
        { name: "Release", color: "blue" },
      ],
    },
    USER
  );
  expect(task.labels).toEqual([
    { name: "bug", color: "red" },
    { name: "Release", color: "blue" },
  ]);
  const reused = await service.createTask(
    { projectId, title: "Reuse", labels: [{ name: "BUG", color: "green" }] },
    USER
  );
  expect(reused.labels).toEqual([{ name: "bug", color: "red" }]);
  expect(
    (await service.updateTask(task.id, { title: "Renamed" }, USER)).labels
  ).toEqual(task.labels);
  expect((await service.getTaskDetail(task.id)).labels).toEqual(task.labels);
  expect((await service.getBoard(projectId)).labels).toEqual(task.labels);
  const other = await service.createTask(
    {
      projectId: otherProjectId,
      title: "Other",
      labels: [{ name: "bug", color: "green" }],
    },
    USER
  );
  expect(other.labels).toEqual([{ name: "bug", color: "green" }]);
  expect(
    (await service.updateTask(task.id, { labels: [] }, USER)).labels
  ).toEqual([]);
  expect(launches).toEqual([]);
});

it("validates every label before changing task or definitions", async () => {
  const task = await service.createTask({ projectId, title: "Original" }, USER);
  for (const name of [" ", "x".repeat(41), "bad\nname"]) {
    await expect(
      service.updateTask(
        task.id,
        { title: "Changed", labels: [{ name, color: "blue" }] },
        USER
      )
    ).rejects.toBeInstanceOf(TaskError);
  }
  await expect(
    service.createTask(
      {
        projectId,
        title: "Invalid",
        labels: [{ name: "Oops", color: "unknown" }],
      },
      USER
    )
  ).rejects.toBeInstanceOf(TaskError);
  expect((await service.requireTask(task.id)).title).toBe("Original");
  expect((await service.getBoard(projectId)).labels).toEqual([]);
});

it("persists project-palette and custom hex label colors without changing legacy definitions", async () => {
  const task = await service.createTask(
    {
      projectId,
      title: "Custom palette",
      labels: [
        { name: "Custom", color: "#123abc" },
        { name: "Project purple", color: "#9575ed" },
      ],
    },
    USER
  );
  expect((await service.getTaskDetail(task.id)).labels).toEqual(task.labels);
  expect(task.labels).toContainEqual({ name: "Custom", color: "#123abc" });
  await expect(
    service.updateTask(
      task.id,
      { labels: [{ name: "Invalid", color: "#abc" }] },
      USER
    )
  ).rejects.toBeInstanceOf(TaskError);
  expect((await service.requireTask(task.id)).labels).toEqual(task.labels);
});

it("hides project label choices without changing assignments, and restores them", async () => {
  const task = await service.createTask(
    {
      projectId,
      title: "Keep labels",
      labels: [{ name: "Release", color: "#74b85c" }],
    },
    USER
  );
  await service.setLabelHidden(projectId, "release", true);
  const board = await service.getBoard(projectId);
  expect(board.labels).toEqual([]);
  expect(board.hiddenLabels).toEqual(task.labels);
  expect((await service.getTaskDetail(task.id)).labels).toEqual(task.labels);
  expect(
    (
      await service.updateTask(
        task.id,
        { labels: task.labels, title: "Still assigned" },
        USER
      )
    ).labels
  ).toEqual(task.labels);
  await expect(
    service.createTask(
      { projectId, title: "Cannot reuse hidden", labels: task.labels },
      USER
    )
  ).rejects.toBeInstanceOf(TaskError);
  expect((await service.getBoard(projectId)).tasks).toHaveLength(1);
  await expect(
    service.setLabelHidden(otherProjectId, "Release", false)
  ).rejects.toBeInstanceOf(TaskError);
  await service.setLabelHidden(projectId, "Release", false);
  expect((await service.getBoard(projectId)).labels).toEqual(task.labels);
  expect((await service.getBoard(projectId)).hiddenLabels).toEqual([]);
  expect(
    (
      await service.createTask(
        { projectId, title: "Reuse restored", labels: task.labels },
        USER
      )
    ).labels
  ).toEqual(task.labels);
  expect(launches).toEqual([]);
});

it("MCP agents read, replace, remove and clear task labels, with inclusive label filtering", async () => {
  await insertAgent("agt_labels");
  const call = tools("agt_labels", projectId);
  const created = await call("task_create", {
    title: "MCP labeled",
    labels: [
      { name: "Bug", color: "red" },
      { name: "Release", color: "#74b85c" },
    ],
  });
  expect(created.isError).toBeUndefined();
  const id = created.structuredContent!.id as string;
  const release = { name: "Release", color: "#74b85c" };
  const bug = { name: "Bug", color: "red" };
  expect(created.structuredContent!.labels).toEqual([bug, release]);
  expect((await call("task_get", { id })).structuredContent!.labels).toEqual([
    bug,
    release,
  ]);
  expect(
    (await call("task_update", { id, labels: [release] })).structuredContent!
      .labels
  ).toEqual([release]);
  expect(
    (await call("task_update", { id, title: "Preserved labels" }))
      .structuredContent!.labels
  ).toEqual([release]);
  expect(
    (await call("task_update", { id, labels: [release, bug] }))
      .structuredContent!.labels
  ).toEqual([bug, release]);
  expect(
    (await call("task_update", { id, labels: [] })).structuredContent!.labels
  ).toEqual([]);
  expect((await call("task_get", { id })).structuredContent!.labels).toEqual(
    []
  );
  const bugTask = (
    await call("task_create", { title: "Bug task", labels: [bug] })
  ).structuredContent!.id;
  const releaseTask = (
    await call("task_create", {
      title: "Release task",
      column: "ready",
      labels: [release],
    })
  ).structuredContent!.id;
  await call("task_create", { title: "No label" });
  const list = (await call("task_list", { labels: ["bUg", "Release"] }))
    .structuredContent!;
  expect((list.tasks as Array<{ id: string }>).map((t) => t.id).sort()).toEqual(
    [bugTask, releaseTask].sort()
  );
  expect(
    (list.columnCapacity as Array<{ activeTaskCount: number }>).reduce(
      (sum, c) => sum + c.activeTaskCount,
      0
    )
  ).toBe(4);
  expect(
    (
      (await call("task_list", { labels: ["Bug", "Release"], column: "ready" }))
        .structuredContent!.tasks as Array<{ id: string }>
    ).map((t) => t.id)
  ).toEqual([releaseTask]);
  expect(
    (await call("task_list", { labels: [] })).structuredContent!
      .tasks as unknown[]
  ).toHaveLength(4);
  const invalid = await call("task_update", {
    id: bugTask,
    title: "Should not change",
    labels: [{ name: " ", color: "red" }],
  });
  expect(invalid.isError).toBe(true);
  expect((await service.requireTask(bugTask as string)).title).toBe("Bug task");
  const foreign = await service.createTask(
    { projectId: otherProjectId, title: "Other project", labels: [bug] },
    USER
  );
  expect(
    (await call("task_update", { id: foreign.id, labels: [] })).isError
  ).toBe(true);
  expect((await service.requireTask(foreign.id)).labels).toEqual([bug]);
  expect(launches).toEqual([]);
});

it("limits new label names while retaining legacy project definitions", async () => {
  const boundary = { name: "1234567890123456", color: "gray" };
  const task = await service.createTask(
    { projectId, title: "Boundary", labels: [boundary] },
    USER
  );
  const long = { name: "Test resource safeguards", color: "gray" };
  await expect(
    service.createTask({ projectId, title: "Too long", labels: [long] }, USER)
  ).rejects.toThrow("16 characters");
  await expect(
    service.updateTask(task.id, { labels: [long] }, USER)
  ).rejects.toThrow("16 characters");
  await pool.query(
    "INSERT INTO task_labels(id,project_id,name,color) VALUES($1,$2,$3,$4)",
    ["legacy_label", projectId, long.name, long.color]
  );
  expect(
    (await service.updateTask(task.id, { labels: [long] }, USER)).labels
  ).toEqual([long]);
  await service.setLabelHidden(projectId, long.name, true);
  expect(
    (await service.updateTask(task.id, { labels: [] }, USER)).labels
  ).toEqual([]);
  await service.setLabelHidden(projectId, long.name, false);
  expect(
    (
      await service.createTask(
        { projectId, title: "Legacy reuse", labels: [long] },
        USER
      )
    ).labels
  ).toEqual([long]);
});

it("enforces the label limit through MCP create and update", async () => {
  await insertAgent("agt_label_limit");
  const call = tools("agt_label_limit", projectId);
  const labels = [{ name: "12345678901234567", color: "gray" }];
  expect(
    (await call("task_create", { title: "Too long", labels })).isError
  ).toBe(true);
  const task = await service.createTask({ projectId, title: "Existing" }, USER);
  expect((await call("task_update", { id: task.id, labels })).isError).toBe(
    true
  );
  expect((await service.requireTask(task.id)).labels).toEqual([]);
});
