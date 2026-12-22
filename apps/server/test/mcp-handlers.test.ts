import { runCommand } from "../src/shared/lib/run-command.js";
import {
  pathFromWire,
  operationOutcome,
  RunnerCallError,
  type Runner,
  type OpName,
} from "@dispatch/runner-protocol/contract";
import type { CheckoutCommandRunners } from "@dispatch/runner-host";
const resolveRepoRoot = vi.fn(
  async (_directory: string): Promise<string | null> => "/repo"
);
const resolveWorktreeRoot = vi.fn(
  async (_directory: string): Promise<string | null> => "/repo"
);
function testCheckoutRunners(): CheckoutCommandRunners {
  const peer = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    call: (async (op, request) =>
      operationOutcome(op as OpName, async () => {
        if (op === "git.roots") {
          const directory = String(
            (request as { target: { path: string } }).target.path
          );
          return {
            repositoryRoot: (await resolveRepoRoot(directory)) as ReturnType<
              typeof pathFromWire
            > | null,
            checkoutRoot: (await resolveWorktreeRoot(directory)) as ReturnType<
              typeof pathFromWire
            > | null,
          };
        }
        throw new RunnerCallError({
          code: "unsupported",
          message: `Unexpected fixture operation: ${op}`,
        });
      })) as Runner["call"],
  } as Runner;
  return { child: () => peer };
}
import { resolveSavedTarget } from "./helpers/runner-host-public.js";
import { placementForRunner } from "./helpers/runner-host-public.js";
import path from "node:path";
import {
  setLearnedAgentModels,
  forgetLearnedAgentModels,
} from "../src/shared/agent-models.js";
import { BUILT_IN_PERSONA_SUMMARIES } from "../src/personas/built-in.js";
import * as runnerDirectoryModule from "../src/runners/host.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildStartupTurn } from "../src/agents/launch-guidance.js";

vi.mock("../src/personas/loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/personas/loader.js")>()),
  loadPersonas: vi.fn(async () => [
    {
      slug: "security",
      name: "Security",
      description: "Security review",
      type: "review",
    },
  ]),
  loadPersonaBySlug: vi.fn(async () => ({
    slug: "security",
    name: "Security",
    body: "Review for security",
    type: "review",
  })),
  assemblePersonaPrompt: vi.fn(() => "assembled-prompt"),
  buildStandardFeedbackGuidance: vi.fn(() => "protected-review-guidance"),
  MAX_PERSONA_PROMPT_BYTES: 64 * 1024,
}));

vi.mock("../src/personas/persona-scope.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/personas/persona-scope.js")>();
  return { ...actual, launchPersonaScope: vi.fn(actual.launchPersonaScope) };
});

vi.mock("../src/agent-type-settings.js", () => ({
  CLI_AGENT_TYPES: ["claude", "codex", "cursor", "opencode", "antigravity"],
  getEnabledAgentTypes: vi.fn(async () => [
    "claude",
    "codex",
    "cursor",
    "opencode",
    "antigravity",
  ]),
  isCliAgentType: vi.fn((t: string) =>
    ["claude", "codex", "cursor", "opencode", "antigravity"].includes(t)
  ),
}));
vi.mock("../src/shared/lib/run-command.js", () => ({
  runCommand: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
}));

vi.mock("../src/shared/files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/shared/files.js")>()),
  resolveFilesDir: vi.fn(() => "/tmp/files/agt_test1"),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: vi.fn(fs.readFile),
    realpath: vi.fn(fs.realpath),
    writeFile: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
    unlink: vi.fn(async () => {}),
  };
});

import { createMcpHandlers } from "../src/server/mcp-handlers.js";
import {
  assemblePersonaPrompt,
  loadPersonaBySlug,
} from "../src/personas/loader.js";
import { GENERIC_REVIEW_PERSONA_SLUG } from "../src/personas/built-in.js";
import { getEnabledAgentTypes } from "../src/agent-type-settings.js";
import { resolveFilesDir } from "../src/shared/files.js";
import { mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { SlackNotifier } from "../src/notifications/slack.js";
import { IMAGE_LIMITS } from "../src/notifications/slack-images.js";
import { BINARY_BYTES, PNG_BYTES } from "./helpers/file-bytes.js";

function templateRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "tmpl_123",
    name: "Build Idea",
    directory: "/repo",
    description: null,
    prompt: "do the thing",
    agentType: "claude",
    model: null,
    useWorktree: false,
    baseBranch: null,
    branchName: null,
    fullAccess: false,
    callable: true,
    allowFiles: false,
    selfImprove: false,
    ...overrides,
  };
}

function createMockDeps() {
  return {
    pool: { query: vi.fn(async () => ({ rows: [] })) } as any,
    filesRoot: "/tmp/files",
    agentManager: {
      checkoutReadRunners: () => testCheckoutRunners(),
      deliverSessionFile: vi.fn(
        async (_agent, source, _name, _purpose) => source
      ),
      collectSessionFile: vi.fn(async (_agent, _source) =>
        Buffer.from("file-content")
      ),
      getAgent: vi.fn(async () => ({
        id: "agt_test1",
        name: "test-agent",
        cwd: "/repo",
        status: "running",
        type: "claude",
        fullAccess: false,

        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: null,
        filesDir: null,
      })),
      inspectCheckout: vi.fn(async (_agent, query) => {
        if (query.kind === "defaultBranchFiles")
          return {
            kind: "defaultBranchFiles",
            hasOrigin: false,
            files: [],
            warnings: [],
            refreshing: false,
            updatedAt: null,
            truncated: false,
          };
        if (query.kind === "roots")
          return {
            kind: "roots",
            checkoutRoot: "/repo",
            repositoryRoot: await resolveRepoRoot(
              _agent.workspacePath ?? _agent.cwd
            ),
          };
        if (query.kind === "listFiles")
          return {
            kind: "listFiles",
            names: query.path === ".agents/personas" ? ["security.md"] : [],
          };
        const persona = query.path.endsWith("/security.md")
          ? await loadPersonaBySlug("/repo", "security")
          : null;
        return {
          kind: "readFile",
          content: persona
            ? `---\ntype: ${persona.type ?? "review"}\nname: ${persona.name}\ndescription: ${persona.description ?? "Security review"}\n---\n${persona.body}`
            : null,
        };
      }),
      listAgents: vi.fn(async () => []),
      createAgent: vi.fn(async (opts: any) => ({
        id: "agt_new1",
        name: opts.name,
        type: opts.type,
        cwd: opts.cwd,
        status: "starting",
      })),
      renameAgent: vi.fn(async (id: string, name: string) => ({
        id,
        name,
      })),
      beginArchive: vi.fn(async (id: string) => ({
        id,
        status: "archiving",
      })),
      executeArchive: vi.fn(
        async (
          id: string,
          callbacks: {
            onComplete: (deletedIds: string[]) => void;
          }
        ) => {
          callbacks.onComplete([id]);
        }
      ),
      listFiles: vi.fn(async () => []),
    },
    jobService: {
      getActiveRunForAgent: vi.fn(async () => null),
      completeRunForAgent: vi.fn(async () => ({
        id: "run_1",
        status: "completed",
      })),
      failRunForAgent: vi.fn(async () => ({
        id: "run_1",
        status: "failed",
      })),
      markNeedsInputForAgent: vi.fn(async () => ({
        id: "run_1",
        status: "needs_input",
      })),
      logForAgent: vi.fn(async () => ({
        id: "run_1",
        status: "running",
      })),
    },
    templateService: {
      getTemplate: vi.fn(async (_id: string): Promise<any> => null),
    },
    slackNotifier: {
      sendNotification: vi.fn(async () => ({ ok: true })),
    },
    publishUiEvent: vi.fn(),
    projectAgentForClient: vi.fn((agent: any) => ({ ...agent })),
    sendAgentPrompt: vi.fn(async () => {}),
    enqueueAgentPrompt: vi.fn(async () => ({
      held: false,
      delivery: Promise.resolve(),
    })),
    appLog: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    } as any,
    beginBackgroundArchive: vi.fn(async (id: string) => ({
      id,
      name: id === "agt_test1" ? "test-agent" : "child",
      status: "archiving",
    })),
  };
}

describe("createMcpHandlers", () => {
  let deps: ReturnType<typeof createMockDeps>;
  let handlers: ReturnType<typeof createMcpHandlers>;

  beforeEach(() => {
    vi.clearAllMocks();
    deps = createMockDeps();
    handlers = createMcpHandlers(
      deps as unknown as Parameters<typeof createMcpHandlers>[0]
    );
  });

  describe("sendNotify", () => {
    it("sends notification for existing agent", async () => {
      const input = { message: "hello" };
      await handlers.sendNotify("agt_test1", input as any);
      expect(deps.agentManager.getAgent).toHaveBeenCalledWith("agt_test1");
      expect(deps.slackNotifier.sendNotification).toHaveBeenCalled();
    });

    it("reads notify images only on the caller's machine", async () => {
      const fs =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises"
        );
      const dir = await fs.mkdtemp("/tmp/dispatch-notify-");
      try {
        const controllerPath = path.join(dir, "controller.png");
        const runnerPath = path.join(dir, "runner.png");
        await fs.writeFile(controllerPath, PNG_BYTES);
        const localAgent = await deps.agentManager.getAgent();
        const runnerAgent = {
          ...localAgent,
          cwd: "/srv/checkout",
        };
        const notifier = new SlackNotifier(deps.pool, deps.appLog);
        const uploadImage = vi.fn(async () => "F1");
        const postBlocks = vi.fn(async () => ({
          channelId: "C1",
          timestamp: "1.1",
          generation: "g",
        }));
        Object.assign(notifier, {
          app: {
            settings: async () => ({
              binding: { baseUrl: "https://dispatch.test" },
            }),
            postBlocks,
            uploadImage,
            hasScope: () => true,
          },
        });
        deps.slackNotifier.sendNotification.mockImplementation(
          notifier.sendNotification.bind(notifier)
        );

        deps.agentManager.getAgent.mockResolvedValue(runnerAgent);
        const collect = deps.agentManager.collectSessionFile;
        collect.mockRejectedValueOnce(new Error("No such file on runner"));
        const send = (source: string) =>
          handlers.sendNotify("agt_test1", {
            message: "hello",
            images: [source],
          });
        expect(await send(controllerPath)).toEqual({
          sent: false,
          reason: "Can't read image: controller.png. Nothing was sent.",
        });
        expect(collect).toHaveBeenLastCalledWith(runnerAgent, controllerPath);
        expect(uploadImage).not.toHaveBeenCalled();
        expect(postBlocks).not.toHaveBeenCalled();

        collect.mockResolvedValueOnce(PNG_BYTES);
        expect(await send(runnerPath)).toMatchObject({ sent: true });
        expect(collect).toHaveBeenLastCalledWith(runnerAgent, runnerPath);
        expect(uploadImage).toHaveBeenLastCalledWith(PNG_BYTES, "runner.png");
        expect(postBlocks).toHaveBeenCalledTimes(1);

        collect.mockResolvedValueOnce(Buffer.alloc(IMAGE_LIMITS.bytes + 1));
        expect(await send(runnerPath)).toMatchObject({
          sent: false,
          reason: expect.stringContaining("Image over 5 MB"),
        });
        collect.mockResolvedValueOnce(BINARY_BYTES);
        expect(await send(runnerPath)).toMatchObject({
          sent: false,
          reason: expect.stringContaining("Not a png, jpg or gif image"),
        });
        expect(realpath).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();
        expect(uploadImage).toHaveBeenCalledTimes(1);

        deps.agentManager.getAgent.mockResolvedValue(localAgent);
        collect.mockImplementationOnce((_agent, file) => fs.readFile(file));
        expect(await send(controllerPath)).toMatchObject({ sent: true });
        expect(realpath).not.toHaveBeenCalled();
        expect(collect).toHaveBeenLastCalledWith(localAgent, controllerPath);
        expect(collect).toHaveBeenCalledTimes(5);
        expect(uploadImage).toHaveBeenLastCalledWith(
          PNG_BYTES,
          "controller.png"
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it("throws when agent not found", async () => {
      deps.agentManager.getAgent.mockResolvedValue(null);
      await expect(
        handlers.sendNotify("agt_missing", {} as any)
      ).rejects.toThrow("Agent not found.");
    });
  });

  // Agent rows as the family-read query returns them. `deleted_at` is not
  // selected on purpose: an archived owner is still readable.
  const FAMILY_ROWS: Record<
    string,
    {
      id: string;
      name: string;
      files_dir: string | null;
      parent_agent_id: string | null;
    }
  > = {
    agt_test1: {
      id: "agt_test1",
      name: "parent",
      files_dir: null,
      parent_agent_id: null,
    },
    agt_child: {
      id: "agt_child",
      name: "child",
      files_dir: "/custom/child-files",
      parent_agent_id: "agt_test1",
    },
    agt_grandchild: {
      id: "agt_grandchild",
      name: "grandchild",
      files_dir: null,
      parent_agent_id: "agt_child",
    },
    agt_stranger: {
      id: "agt_stranger",
      name: "stranger",
      files_dir: null,
      parent_agent_id: null,
    },
  };

  function mockFamilyRows(): void {
    deps.pool.query.mockImplementation(
      async (sql: string, params?: unknown[]) => {
        if (sql.includes("FROM agents WHERE id = ANY")) {
          const ids = (params?.[0] as string[]) ?? [];
          return { rows: ids.map((id) => FAMILY_ROWS[id]).filter(Boolean) };
        }
        if (sql.includes("FROM files")) {
          return {
            rows: [
              {
                file_name: "shot.png",
                source: "screenshot",
                description: "the shot",
                size_bytes: 10,
                created_at: new Date("2026-01-01T00:00:00Z"),
              },
            ],
          };
        }
        return { rows: [] };
      }
    );
  }

  describe("listFiles", () => {
    it("lists a child's files from the child's own directory", async () => {
      mockFamilyRows();
      const items = await handlers.listFiles("agt_test1", {
        ownerAgentId: "agt_child",
      });
      expect(items).toEqual([
        {
          ownerAgentId: "agt_child",
          fileName: "shot.png",
          // resolveFilesDir is mocked to a fixed path in this file; the call
          // below is what proves the child's own directory was requested.
          filePath: "/tmp/files/agt_test1/shot.png",
          source: "screenshot",
          description: "the shot",
          sizeBytes: 10,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]);
      expect(resolveFilesDir).toHaveBeenLastCalledWith(
        "agt_child",
        "/custom/child-files",
        "/tmp/files"
      );
      const filesCall = deps.pool.query.mock.calls.find(([sql]: [string]) =>
        sql.includes("FROM files")
      );
      expect(filesCall?.[1]).toEqual(["agt_child"]);
    });

    it("defaults to the caller's own files directory", async () => {
      mockFamilyRows();
      const items = await handlers.listFiles("agt_test1", {});
      expect(items[0]).toMatchObject({
        ownerAgentId: "agt_test1",
        filePath: "/tmp/files/agt_test1/shot.png",
      });
      expect(resolveFilesDir).toHaveBeenLastCalledWith(
        "agt_test1",
        null,
        "/tmp/files"
      );
    });

    it("returns the family file path from the recipient's put", async () => {
      mockFamilyRows();
      deps.agentManager.deliverSessionFile.mockResolvedValueOnce(
        "/runner/files/shot.png"
      );
      const items = await handlers.listFiles("agt_test1", {
        ownerAgentId: "agt_child",
      });
      expect(items[0].filePath).toBe("/runner/files/shot.png");
      expect(deps.agentManager.deliverSessionFile).toHaveBeenCalledWith(
        expect.objectContaining({ id: "agt_test1" }),
        "/tmp/files/agt_test1/shot.png",
        "shot.png",
        "reference"
      );
    });

    it("warns and omits a reference when the recipient's put fails", async () => {
      mockFamilyRows();
      deps.agentManager.deliverSessionFile.mockRejectedValueOnce(
        new Error("Failed to put")
      );
      expect(
        await handlers.listFiles("agt_test1", { ownerAgentId: "agt_child" })
      ).toEqual([]);
      expect(deps.appLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "agt_test1",
          ownerAgentId: "agt_child",
        }),
        "Shared file is unavailable"
      );
    });

    it("refuses an unrelated owner", async () => {
      mockFamilyRows();
      await expect(
        handlers.listFiles("agt_test1", { ownerAgentId: "agt_stranger" })
      ).rejects.toThrow("Agent not found.");
    });
  });

  describe("deleteFile", () => {
    it("removes the file, file record, seen records, and publishes an update", async () => {
      deps.pool.query.mockResolvedValueOnce({
        rows: [{ file_name: "shot.png" }],
      });
      await handlers.deleteFile("agt_test1", "shot.png");

      const { unlink } = await import("node:fs/promises");
      expect(unlink).toHaveBeenCalledWith("/tmp/files/agt_test1/shot.png");
      expect(deps.pool.query).toHaveBeenNthCalledWith(
        2,
        "DELETE FROM files WHERE agent_id = $1 AND file_name = $2",
        ["agt_test1", "shot.png"]
      );
      expect(deps.publishUiEvent).toHaveBeenCalledWith({
        type: "files.changed",
        agentId: "agt_test1",
      });
    });
  });

  describe("renameSession", () => {
    it("renames agent and publishes event", async () => {
      const result = await handlers.renameSession("agt_test1", "new-name");
      expect(result).toEqual({ id: "agt_test1", name: "new-name" });
      expect(deps.agentManager.renameAgent).toHaveBeenCalledWith(
        "agt_test1",
        "new-name"
      );
      expect(deps.publishUiEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "agent.upsert" })
      );
    });
  });

  describe("jobComplete", () => {
    it("delegates to jobService.completeRunForAgent", async () => {
      const report = { status: "completed", summary: "done" };
      const result = await handlers.jobComplete("agt_test1", report);
      expect(result).toEqual({ runId: "run_1", status: "completed" });
      expect(deps.jobService.completeRunForAgent).toHaveBeenCalledWith(
        "agt_test1",
        report
      );
    });
  });

  describe("jobFailed", () => {
    it("delegates to jobService.failRunForAgent", async () => {
      const report = { status: "failed", summary: "error" };
      const result = await handlers.jobFailed("agt_test1", report);
      expect(result).toEqual({ runId: "run_1", status: "failed" });
      expect(deps.jobService.failRunForAgent).toHaveBeenCalledWith(
        "agt_test1",
        report
      );
    });
  });

  describe("jobNeedsInput", () => {
    it("delegates to jobService.markNeedsInputForAgent", async () => {
      const result = await handlers.jobNeedsInput("agt_test1", "need decision");
      expect(result).toEqual({ runId: "run_1", status: "needs_input" });
      expect(deps.jobService.markNeedsInputForAgent).toHaveBeenCalledWith(
        "agt_test1",
        "need decision"
      );
    });
  });

  describe("jobLog", () => {
    it("delegates to jobService.logForAgent", async () => {
      const input = {
        task: "build",
        message: "compiling",
        level: "info" as const,
      };
      const result = await handlers.jobLog("agt_test1", input);
      expect(result).toEqual({ runId: "run_1", status: "running" });
      expect(deps.jobService.logForAgent).toHaveBeenCalledWith(
        "agt_test1",
        input
      );
    });
  });

  describe("listPersonas", () => {
    it("returns personas mapped to slug/name/description", async () => {
      const result = await handlers.listPersonas("agt_test1");
      expect(result).toEqual({
        warnings: [],
        personas: [
          {
            slug: "security",
            name: "Security",
            description: "Security review",
            type: "review",
          },
          ...BUILT_IN_PERSONA_SUMMARIES,
        ],
      });
    });
  });

  describe("launchPersonaAgent", () => {
    it("validates reviewer effort against the requested model rather than the default", async () => {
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
        await handlers.launchPersonaAgent("agt_test1", {
          persona: "security",
          context: "review",
          agentType: "codex",
          model: "b",
          effort: "max",
        });
        expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({ model: "b", effort: "max" }),
          expect.objectContaining({ detachLaunch: true })
        );
        deps.agentManager.createAgent.mockClear();
        await expect(
          handlers.launchPersonaAgent("agt_test1", {
            persona: "security",
            context: "review",
            agentType: "codex",
            model: "b",
            effort: "low",
          })
        ).rejects.toThrow(/not supported/);
        expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
      } finally {
        forgetLearnedAgentModels();
      }
    });

    it("launches a persona child in the parent's worktree and stream, detached", async () => {
      const result = await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review this PR",
      });
      expect(result).toHaveProperty("agentId", "agt_new1");
      expect(result).toHaveProperty("persona", "security");
      // The launcher's request returns as soon as the row exists; the
      // workspace and engine start run on.
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[1]).toEqual({
        detachLaunch: true,
        useWorktreeOf: "agt_test1",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          persona: "security",
          parentAgentId: "agt_test1",
          // The launch post is attributed from the trusted launcher, never
          // from parentAgentId.
          launchedByAgentId: "agt_test1",
          type: "claude",
          useWorktree: false,
        })
      );
    });

    it("keeps task content out of protected guidance and reports file-backed overflow", async () => {
      const context = "Persona rule\n".repeat(6000) + "FINAL RULE";
      vi.mocked(assemblePersonaPrompt).mockReturnValueOnce(context);
      const result = await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "Review",
      });
      const input = deps.agentManager.createAgent.mock.calls.at(-1)?.[0];
      expect(input.agentArgs).toEqual(
        expect.arrayContaining([
          "--append-system-prompt",
          "protected-review-guidance",
          "--dispatch-persona-context",
          context,
        ])
      );
      expect(input.initialPrompt).not.toContain(context);
      expect(result.warnings?.[0]).toContain("No content is trimmed");
    });

    it("launches a child-requested reviewer beside the child and addresses the child", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_child",
        name: "child-agent",
        cwd: "/repo",
        type: "claude",
        fullAccess: false,
        status: "running",
        parentAgentId: "agt_root",
      } as any);

      await handlers.launchPersonaAgent("agt_child", {
        persona: "security",
        context: "review this PR",
      });
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          parentAgentId: "agt_root",
          launchedByAgentId: "agt_child",
          cwd: "/repo",
          fullAccess: false,
          initialPrompt: expect.stringContaining('to: "agt_child"'),
        }),
        { detachLaunch: true, useWorktreeOf: "agt_child" }
      );
    });

    it("keeps engine selection separate from persona context assembly", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "cursor",
        fullAccess: false,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: "cursor",
        status: "running",
      });

      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review this PR",
      });

      expect(assemblePersonaPrompt).toHaveBeenCalledWith(
        expect.anything(),
        "review this PR"
      );
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ type: "cursor" })
      );
    });

    it("throws when parent not found", async () => {
      deps.agentManager.getAgent.mockResolvedValue(null);
      await expect(
        handlers.launchPersonaAgent("agt_missing", {
          persona: "security",
          context: "review",
        })
      ).rejects.toThrow("Parent agent not found.");
    });

    it("throws when persona not found", async () => {
      vi.mocked(loadPersonaBySlug).mockResolvedValue(null);
      await expect(
        handlers.launchPersonaAgent("agt_test1", {
          persona: "unknown",
          context: "review",
        })
      ).rejects.toThrow('Persona "unknown" not found');
    });

    it("falls back to the built-in reviewer when no repo file defines it", async () => {
      vi.mocked(loadPersonaBySlug).mockResolvedValue(null);

      await handlers.launchPersonaAgent("agt_test1", {
        persona: GENERIC_REVIEW_PERSONA_SLUG,
        context: "review",
      });

      expect(assemblePersonaPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: GENERIC_REVIEW_PERSONA_SLUG,
          name: "General Code Review",
        }),
        "review"
      );
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ persona: GENERIC_REVIEW_PERSONA_SLUG })
      );
    });

    it("throws when agent type is disabled", async () => {
      vi.mocked(getEnabledAgentTypes).mockResolvedValue([]);
      await expect(
        handlers.launchPersonaAgent("agt_test1", {
          persona: "security",
          context: "review",
        })
      ).rejects.toThrow("claude agents are disabled in settings.");
    });

    it("includes full-access arg for claude agents with fullAccess", async () => {
      vi.mocked(getEnabledAgentTypes).mockResolvedValue([
        "claude",
        "codex",
        "opencode",
      ]);
      vi.mocked(loadPersonaBySlug).mockResolvedValue({
        slug: "security",
        name: "Security",
        body: "Review for security",
        type: "review",
      } as any);
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "claude",
        fullAccess: true,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: null,
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          agentArgs: expect.arrayContaining(["--dangerously-skip-permissions"]),
        })
      );
    });

    it("includes full-access arg for codex agents with fullAccess", async () => {
      vi.mocked(getEnabledAgentTypes).mockResolvedValue([
        "claude",
        "codex",
        "opencode",
      ]);
      vi.mocked(loadPersonaBySlug).mockResolvedValue({
        slug: "security",
        name: "Security",
        body: "Review for security",
        type: "review",
      } as any);
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "codex",
        fullAccess: true,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: null,
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          agentArgs: expect.arrayContaining([
            "--dangerously-bypass-approvals-and-sandbox",
          ]),
        })
      );
    });

    it("blocks restricted review-persona launches selecting OpenCode", async () => {
      await expect(
        handlers.launchAgent("agt_test1", {
          persona: "code-review",
          type: "opencode",
          prompt: "review",
        })
      ).rejects.toThrow(/restricted agent cannot launch full-access OpenCode/);
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("prevents restricted callers from escalating through OpenCode normalization", async () => {
      vi.mocked(getEnabledAgentTypes).mockResolvedValue([
        "claude",
        "codex",
        "opencode",
      ]);
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "child",
          type: "opencode",
          fullAccess: false,
        })
      ).rejects.toThrow(/restricted agent cannot launch full-access OpenCode/);
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("honors a full-access reviewer's ordinary Dispatch launch ceiling", async () => {
      const reviewer = await deps.agentManager.getAgent("agt_test1");
      deps.agentManager.getAgent.mockResolvedValue({
        ...reviewer,
        role: "review",
        fullAccess: true,
      } as never);
      await handlers.launchAgent("agt_test1", {
        name: "ordinary",
        type: "codex",
        child: false,
        fullAccess: true,
      });
      expect(deps.agentManager.createAgent.mock.calls[0]?.[0]).toMatchObject({
        name: "ordinary",
        fullAccess: true,
      });
    });

    it("does not include full-access arg for opencode agents", async () => {
      vi.mocked(getEnabledAgentTypes).mockResolvedValue([
        "claude",
        "codex",
        "opencode",
      ]);
      vi.mocked(loadPersonaBySlug).mockResolvedValue({
        slug: "security",
        name: "Security",
        body: "Review for security",
        type: "review",
      } as any);
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "opencode",
        fullAccess: true,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: null,
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
      });
      const args = deps.agentManager.createAgent.mock.calls[0][0]
        .agentArgs as string[];
      expect(args).not.toContain("--dangerously-skip-permissions");
      expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    });

    it("does not resolve a diff base for ordinary persona reviews", async () => {
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "Review the supplied document",
      });
      expect(runCommand).not.toHaveBeenCalled();
      expect(assemblePersonaPrompt).toHaveBeenCalledWith(
        expect.anything(),
        "Review the supplied document"
      );
    });

    it("falls back to codex when parent type is not claude or opencode", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "gemini",
        fullAccess: false,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: null,
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ type: "codex" })
      );
    });

    it("uses explicit agentType from opts over fallbacks", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "claude",
        fullAccess: false,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: "claude",
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
        agentType: "codex",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ type: "codex" })
      );
    });

    it("uses parent reviewAgentType when no explicit agentType given", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "claude",
        fullAccess: false,
        worktreePath: null,
        worktreeBranch: null,
        baseBranch: null,
        reviewAgentType: "codex",
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ type: "codex" })
      );
    });

    it("uses worktreePath as cwd when available", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test",
        cwd: "/repo",
        type: "claude",
        fullAccess: false,
        worktreePath: "/repo/.dispatch/worktrees/abc",
        worktreeBranch: "feature",
        baseBranch: null,
        reviewAgentType: null,
        status: "running",
      });
      await handlers.launchPersonaAgent("agt_test1", {
        persona: "security",
        context: "review",
      });
      expect(deps.agentManager.createAgent.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          cwd: "/repo/.dispatch/worktrees/abc",
        })
      );
    });
  });

  describe("launchAgent: explicit runner selection", () => {
    let directorySpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      directorySpy = vi
        .spyOn(runnerDirectoryModule, "runnerDirectory")
        .mockReturnValue({
          managementList: async () => [
            { id: "local", name: "Local", status: "online" },
            {
              id: "runner-test",
              name: "Runner",
              status: "online",
              health: {
                sessions: 3,
                working: 2,
                cpuPercent: 75,
                memoryUsed: 100,
                memoryTotal: 200,
              },
              healthReceivedAt: "2026-11-29T18:00:00Z",
            },
            { id: "offline", name: "Offline", status: "offline" },
            { id: "revoked", name: "Revoked", status: "revoked" },
          ],
          for: () => ({
            describe: () => ({
              capabilities: { sources: { repository: true } },
              engines: [{ type: "claude" }],
            }),
          }),
        } as any);
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "Parent",
        cwd: "/repo",
        projectId: "proj_parent",
        placement: placementForRunner("local"),
        type: "claude",
        fullAccess: false,
        status: "running",
      });
    });
    afterEach(() => directorySpy.mockRestore());
    it.each([
      ["local", "runner-test"],
      ["runner-test", "local"],
      ["local", "local"],
      ["runner-test", "runner-test"],
    ])(
      "selects %s → %s while preserving existing launch defaults",
      async (from, runner) => {
        const parent = await deps.agentManager.getAgent();
        deps.agentManager.getAgent.mockResolvedValue({
          ...parent,
          placement: placementForRunner(from),
        });
        await handlers.launchAgent("agt_test1", {
          name: "Child",
          prompt: "work",
          runner,
        });
        const input = deps.agentManager.createAgent.mock.lastCall![0];
        expect(input).toMatchObject({
          placement: placementForRunner(runner),
          cwd: "/repo",
          useWorktree: false,
          createNewBranch: false,
        });
        expect(input.repository).toBeUndefined();
        expect(input.projectId).toBeUndefined();
        expect(input.baseBranch).toBeUndefined();
      }
    );
    it("preserves explicit worktree and branch options across runners", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "Child",
        prompt: "work",
        runner: "runner-test",
        useWorktree: true,
        createNewBranch: true,
        baseBranch: "develop",
        worktreeBranch: "topic",
      });
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          placement: placementForRunner("runner-test"),
          useWorktree: true,
          createNewBranch: true,
          baseBranch: "develop",
          worktreeBranch: "topic",
        })
      );
    });
    it("overrides template placement without changing its other parameters", async () => {
      deps.templateService.getTemplate.mockResolvedValue({
        ...templateRecord({ projectId: "proj_template" }),
        ...resolveSavedTarget("", {
          runner: "offline",
          projectId: "proj_template",
        }),
      });
      await handlers.launchAgent("agt_test1", {
        name: "Child",
        prompt: "work",
        runner: "runner-test",
        templateId: "tmpl_123",
      });
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          placement: placementForRunner("runner-test"),
          projectId: "proj_template",
          repository: { checkout: { kind: "default" } },
          useWorktree: false,
        })
      );
    });
    describe("projectId", () => {
      const projects: Record<string, Record<string, unknown>> = {
        proj_parent: { id: "proj_parent", name: "Parent", repoRoot: "/repo" },
        proj_repo: { id: "proj_repo", name: "Repo", repoRoot: null },
      };
      beforeEach(() => {
        deps.pool.query.mockImplementation(
          async (sql: string, params?: unknown[]) => {
            const id = String(params?.[0]);
            if (
              sql.includes("FROM projects WHERE id") &&
              sql.includes("repository")
            )
              return { rows: [{ url: `https://github.com/org/${id}` }] };
            if (sql.includes("FROM projects WHERE id"))
              return { rows: projects[id] ? [projects[id]] : [] };
            if (sql.includes("FROM projects"))
              return {
                rows: [
                  {
                    id: "proj_parent",
                    name: "Parent",
                    repository: null,
                    folder: "/repo",
                  },
                ],
              };
            return { rows: [] };
          }
        );
      });
      it.each([undefined, "proj_parent"])(
        "keeps untemplated folder launches shared (projectId=%s)",
        async (projectId) => {
          const { resolveCheckoutIntent } =
            await import("../src/agents/checkout-intent.js");
          deps.agentManager.createAgent.mockImplementation(
            async (input: any) => {
              expect(input).toMatchObject({
                useWorktree: false,
                createNewBranch: false,
              });
              const { checkout } = await resolveCheckoutIntent(input, {
                id: "agt_folder",
                name: input.name,
              });
              expect(checkout).toBeNull();
              return { id: "agt_folder", name: input.name };
            }
          );
          await handlers.launchAgent("agt_test1", {
            name: "Folder builder",
            prompt: "work",
            child: false,
            ...(projectId && { projectId }),
          });
          const input = deps.agentManager.createAgent.mock.lastCall![0];
          expect(input.cwd).toBe(projectId ? "" : "/repo");
          expect(input.worktreeBranch).toBeUndefined();
        }
      );
      it.each(["local", "runner-test"])(
        "launches into a project on %s as the UI's create route does",
        async (runner) => {
          await handlers.launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_repo",
            child: false,
            runner,
            type: "codex",
            model: "gpt-5.5",
            useWorktree: true,
            createNewBranch: true,
            baseBranch: "main",
            worktreeBranch: "topic",
            fullAccess: true,
          });
          const input = deps.agentManager.createAgent.mock.lastCall![0];
          expect(input).toMatchObject({
            cwd: "",
            projectId: "proj_repo",
            fromProject: true,
            placement: placementForRunner(runner),
            type: "codex",
            model: "gpt-5.5",
            useWorktree: true,
            createNewBranch: true,
            baseBranch: "main",
            worktreeBranch: "topic",
            launchedByAgentId: "agt_test1",
          });
          expect(input.parentAgentId).toBeUndefined();
          expect(input.repository).toBeUndefined();
          expect(input.launcherFolder).toBeUndefined();
        }
      );
      it("gives two independent repository project launches unique new checkouts by default", async () => {
        const { resolveCheckoutIntent, toRunnerCheckout } =
          await import("../src/agents/checkout-intent.js");
        const checkouts: unknown[] = [];
        deps.agentManager.createAgent.mockImplementation(async (input: any) => {
          const id = `agt_launch${checkouts.length}`;
          const { checkout } = await resolveCheckoutIntent(input, {
            id,
            name: input.name,
          });
          expect(checkout?.createNewBranch).toBe(true);
          checkouts.push(toRunnerCheckout(checkout!));
          return { id, name: input.name };
        });
        for (let i = 0; i < 2; i++)
          await handlers.launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_repo",
            child: false,
            baseBranch: "main",
          });
        expect(checkouts).toEqual([
          { kind: "new", branch: "agt_launch0/builder", base: "main" },
          { kind: "new", branch: "agt_launch1/builder", base: "main" },
        ]);
      });
      it("launches a child into its parent's own project", async () => {
        await handlers.launchAgent("agt_test1", {
          name: "Builder",
          prompt: "work",
          projectId: "proj_parent",
        });
        expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: "",
            projectId: "proj_parent",
            fromProject: true,
            parentAgentId: "agt_test1",
          })
        );
      });
      it("refuses a child in another project", async () => {
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_repo",
          })
        ).rejects.toThrow(
          "A child stays in its parent's project; pass child: false to launch into another project."
        );
        expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
      });
      it("refuses cwd with projectId", async () => {
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_repo",
            cwd: "/repo",
            child: false,
          })
        ).rejects.toThrow("Choose a project or a folder, not both.");
        expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
      });
      it("refuses a template from another project", async () => {
        deps.templateService.getTemplate.mockResolvedValue({
          ...templateRecord({ projectId: "proj_parent" }),
          ...resolveSavedTarget("", {
            runner: "runner-test",
            projectId: "proj_parent",
          }),
        });
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_repo",
            templateId: "tmpl_123",
            child: false,
          })
        ).rejects.toThrow(/Template tmpl_123 belongs to another project/);
        expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
      });
      it("launches a template of the same project at its saved target", async () => {
        deps.templateService.getTemplate.mockResolvedValue({
          ...templateRecord({ projectId: "proj_repo", useWorktree: true }),
          ...resolveSavedTarget("", {
            runner: "runner-test",
            projectId: "proj_repo",
          }),
        });
        await handlers.launchAgent("agt_test1", {
          name: "Builder",
          prompt: "work",
          projectId: "proj_repo",
          templateId: "tmpl_123",
          child: false,
        });
        expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: "",
            placement: placementForRunner("runner-test"),
            projectId: "proj_repo",
            fromProject: true,
            repository: {},
            useWorktree: true,
            templateId: "tmpl_123",
          })
        );
      });
      it("reads a task persona from the project folder as a working tree", async () => {
        const { launchPersonaScope } =
          await import("../src/personas/persona-scope.js");
        vi.mocked(launchPersonaScope).mockClear();
        await handlers
          .launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_parent",
            persona: "mine",
          })
          .catch(() => {});
        const [, scope] = vi.mocked(launchPersonaScope).mock.calls.at(-1)!;
        expect(scope).toMatchObject({ cwd: "/repo", source: "workspace" });
        expect(scope.projectRoot).toBeUndefined();
      });
      it("keeps a projectless template's saved runner", async () => {
        deps.templateService.getTemplate.mockResolvedValue({
          ...templateRecord(),
          ...resolveSavedTarget("/repo", { runner: "runner-test" }),
        });
        await handlers.launchAgent("agt_test1", {
          name: "Builder",
          prompt: "work",
          projectId: "proj_repo",
          templateId: "tmpl_123",
          child: false,
        });
        expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: "",
            placement: placementForRunner("runner-test"),
            projectId: "proj_repo",
            fromProject: true,
          })
        );
      });
      it("refuses an unknown project", async () => {
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "Builder",
            prompt: "work",
            projectId: "proj_missing",
            child: false,
          })
        ).rejects.toThrow(/Project proj_missing not found/);
      });
      it("lists projects with their repository or folder", async () => {
        await expect(handlers.listLaunchProjects()).resolves.toEqual([
          {
            id: "proj_parent",
            name: "Parent",
            repository: null,
            folder: "/repo",
          },
        ]);
      });
    });
    it("surfaces existing target-resolution errors without falling back", async () => {
      deps.agentManager.createAgent.mockRejectedValue(
        new Error("Choose a project to launch on this runner.")
      );
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "Child",
          prompt: "work",
          runner: "runner-test",
        })
      ).rejects.toThrow("Choose a project");
      expect(deps.agentManager.createAgent).toHaveBeenCalledTimes(1);
      expect(deps.agentManager.createAgent.mock.lastCall![0].placement).toEqual(
        placementForRunner("runner-test")
      );
    });
    it.each(["unknown", "offline", "revoked"])(
      "rejects %s with discoverable options",
      async (runner) => {
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "Child",
            prompt: "work",
            runner,
          })
        ).rejects.toThrow(
          /Available runners: local.*runner-test.*list_runners/
        );
        expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
      }
    );
    it("rejects a caller-folder override that would silently force the caller runner", async () => {
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "Child",
          prompt: "work",
          runner: "runner-test",
          cwd: "/repo",
        })
      ).rejects.toThrow("cannot be used with a different runner");
    });
    it("keeps review personas on the caller's checkout", async () => {
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "Review",
          prompt: "review",
          persona: "security",
          runner: "runner-test",
        })
      ).rejects.toThrow("Review personas must read the caller's checkout");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });
    it("lists counts and cached reported health, omitting unavailable resource fields", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        { status: "running", placement: placementForRunner("local") },
        { status: "creating", placement: placementForRunner("runner-test") },
        { status: "stopped", placement: placementForRunner("runner-test") },
      ] as any);
      const runners = await handlers.listLaunchRunners();
      expect(runners.map((r) => r.id)).toEqual([
        "local",
        "runner-test",
        "offline",
      ]);
      expect(runners[0].load).toEqual({ activeAgents: 1 });
      expect(runners[1].load).toEqual({
        activeAgents: 1,
        sessions: 3,
        working: 2,
        cpuPercent: 75,
        memoryUsed: 100,
        memoryTotal: 200,
        sampledAt: "2026-11-29T18:00:00Z",
      });
      expect(runners[1]).toMatchObject({
        engines: [{ type: "claude" }],
        status: "online",
      });
    });
  });

  describe("launchAgent: main's local admission", () => {
    // origin/main's handleLaunchAgent calls createAgent with one argument:
    // cwd is `input.cwd ?? template.directory ?? parent workdir`.
    const localParent = {
      id: "agt_test1",
      name: "parent",
      cwd: "/repo",
      type: "claude",
      fullAccess: true,
      projectId: "proj_1",
      worktreePath: "/worktrees/parent",
      status: "running",
    };
    const lastLaunch = () => deps.agentManager.createAgent.mock.calls.at(-1)!;

    it.each([
      ["child", {}, { parentAgentId: "agt_test1" }],
      ["independent", { child: false }, {}],
    ])(
      "launches a local %s in the parent's folder in both checkout shapes",
      async (_kind, shape, lineage) => {
        deps.agentManager.getAgent.mockResolvedValue(localParent);
        for (const useWorktree of [false, true]) {
          await handlers.launchAgent("agt_test1", {
            name: "c",
            prompt: "work",
            useWorktree,
            ...shape,
          });
          const call = lastLaunch();
          expect(call).toHaveLength(1);
          expect(call[0]).toMatchObject({
            cwd: "/worktrees/parent",
            useWorktree,
            createNewBranch: useWorktree,
            launchedByAgentId: "agt_test1",
            fullAccess: true,
            ...lineage,
          });
          expect(call[0]).not.toHaveProperty("projectId");
          expect(call[0]).not.toHaveProperty("repository");
          if (!("parentAgentId" in lineage))
            expect(call[0].parentAgentId).toBeUndefined();
        }
      }
    );

    it("keeps a local explicit folder and the parent's own launch folder as given", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        ...localParent,
        workspacePath: "/moved/here",
      });
      for (const cwd of ["/moved/here", "/repo", "/elsewhere"]) {
        await handlers.launchAgent("agt_test1", { prompt: "w", cwd });
        expect(lastLaunch()).toHaveLength(1);
        expect(lastLaunch()[0]).toMatchObject({ cwd });
      }
    });

    it.each(["local", "runner-repository"])(
      "launches a repository-only project template on %s through its saved project source",
      async (runner) => {
        deps.agentManager.getAgent.mockResolvedValue(localParent);
        deps.templateService.getTemplate.mockResolvedValue(
          templateRecord({
            projectId: "repository-project",
            useWorktree: true,
            ...resolveSavedTarget("", {
              runner,
              projectId: "repository-project",
            }),
          })
        );
        await handlers.launchAgent("agt_test1", {
          prompt: "Repository work",
          templateId: "tmpl_123",
          child: false,
        });
        expect(lastLaunch()[0]).toMatchObject({
          cwd: "",
          projectId: "repository-project",
          placement: placementForRunner(runner),
          repository: {},
          useWorktree: true,
        });
        expect(lastLaunch()[0]).not.toHaveProperty("parentAgentId");
      }
    );
    it.each(["local", "runner-repository"])(
      "launches a child of a repository-only project session on %s in its prepared checkout",
      async (runner) => {
        deps.agentManager.getAgent.mockResolvedValue({
          ...localParent,
          placement: placementForRunner(runner),
          projectId: "repository-project",
          cwd: "/managed/repository/current",
          worktreePath: "/managed/repository/current",
        });
        await handlers.launchAgent("agt_test1", {
          prompt: "Child work",
          useWorktree: true,
          createNewBranch: true,
        });
        expect(lastLaunch()[0]).toMatchObject({
          cwd: "/managed/repository/current",
          placement: placementForRunner(runner),
          parentAgentId: "agt_test1",
          useWorktree: true,
          createNewBranch: true,
        });
      }
    );

    it("launches a local template in its directory with no extra target", async () => {
      deps.agentManager.getAgent.mockResolvedValue(localParent);
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ directory: "/template-repo", projectId: "proj_t" })
      );
      await handlers.launchAgent("agt_test1", {
        prompt: "w",
        templateId: "tmpl_123",
      });
      expect(lastLaunch()).toHaveLength(1);
      expect(lastLaunch()[0]).toMatchObject({
        cwd: "/template-repo",
        templateId: "tmpl_123",
      });
      expect(lastLaunch()[0]).not.toHaveProperty("projectId");
      expect(lastLaunch()[0]).not.toHaveProperty("repository");
      await expect(
        handlers.launchAgent("agt_test1", {
          prompt: "w",
          templateId: "tmpl_123",
          cwd: "/worktrees/parent",
        })
      ).rejects.toThrow("Project template directory cannot be overridden.");
    });

    it("reads a local task persona from the parent's checkout", async () => {
      deps.agentManager.getAgent.mockResolvedValue(localParent);
      const inspectCheckout = vi.fn(async (_agent: unknown, query: any) => ({
        kind: "readFile",
        content: query.path.endsWith("/builder.md")
          ? "---\nname: Builder\ndescription: Build\ntype: task\n---\nRepo instructions"
          : null,
      }));
      Object.assign(deps.agentManager, { inspectCheckout });
      await handlers.launchAgent("agt_test1", {
        prompt: "w",
        persona: "builder",
      });
      expect(inspectCheckout).toHaveBeenCalledWith(
        expect.objectContaining({ id: "agt_test1" }),
        expect.objectContaining({ kind: "readFile" })
      );
      expect(lastLaunch()).toHaveLength(1);
      expect(lastLaunch()[0]).toMatchObject({
        cwd: "/worktrees/parent",
        persona: "builder",
      });
    });
  });

  describe("launchAgent: one access ceiling for every caller", () => {
    const callers = [
      ["local", "/repo"],
      ["runner", "/srv/checkout"],
    ] as const;
    const parentAt = async (cwd: string, fullAccess: boolean) =>
      deps.agentManager.getAgent.mockResolvedValue({
        ...(await deps.agentManager.getAgent()),
        placement: placementForRunner(
          cwd === "/srv/checkout" ? "runner-test" : "local"
        ),
        cwd,
        fullAccess,
        parentAgentId: null,
      });
    const lastLaunch = () => deps.agentManager.createAgent.mock.calls.at(-1)!;
    const template = (fullAccess: boolean, projectId?: string) =>
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          directory: "/controller/folder",
          fullAccess,
          projectId,
        })
      );

    it.each(
      callers.flatMap(([caller, cwd]) =>
        [
          // [parent, input, template, expected child fullAccess]
          [false, undefined, undefined, false],
          [false, true, undefined, false],
          [false, undefined, true, false],
          [true, undefined, undefined, true],
          [true, false, undefined, false],
          [true, undefined, false, false],
          [true, undefined, true, true],
        ].map((row) => ({ caller, cwd, row }))
      )
    )(
      "$caller caller: parent, input, template → $row",
      async ({ cwd, row: [parentFull, input, templateFull, expected] }) => {
        await parentAt(cwd, parentFull as boolean);
        if (templateFull !== undefined) template(templateFull as boolean);
        await handlers.launchAgent("agt_test1", {
          prompt: "w",
          ...(input !== undefined && { fullAccess: input as boolean }),
          ...(templateFull !== undefined && { templateId: "tmpl_123" }),
        });
        expect(lastLaunch()[0].fullAccess).toBe(expected);
        if (templateFull !== undefined)
          // A controller-folder template launches there for both callers.
          expect(lastLaunch()[0].cwd).toBe("/controller/folder");
      }
    );

    it("reads a runner project template's personas on that runner, for a local caller", async () => {
      const { launchPersonaScope } =
        await import("../src/personas/persona-scope.js");
      vi.mocked(launchPersonaScope).mockClear();
      await parentAt("/repo", true);
      const target = templateRecord({
        ...resolveSavedTarget("", {
          runner: "runner-test",
          projectId: "proj_r",
        }),
        projectId: "proj_r",
      });
      deps.templateService.getTemplate.mockResolvedValue(target);
      await handlers
        .launchAgent("agt_test1", {
          prompt: "w",
          templateId: "tmpl_123",
          persona: "code-review",
        })
        .catch(() => {});
      const [, scope] = vi.mocked(launchPersonaScope).mock.calls.at(-1)!;
      expect(scope).toMatchObject({
        placement: placementForRunner("runner-test"),
        cwd: "",
      });
      expect(scope.repository).toEqual(expect.any(Function));
    });

    it.each(callers)(
      "%s caller: a restricted parent cannot launch OpenCode",
      async (_caller, cwd) => {
        await parentAt(cwd, false);
        await expect(
          handlers.launchAgent("agt_test1", { prompt: "w", type: "opencode" })
        ).rejects.toThrow(
          "Permission denied: a restricted agent cannot launch full-access OpenCode agents."
        );
      }
    );

    it("defaults launch_agent speed to standard, passes explicit speed, and rejects unsupported tiers", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        ...(await deps.agentManager.getAgent()),
        type: "codex",
        fullAccess: true,
        speed: "fast",
      });
      await handlers.launchAgent("agt_test1", {
        name: "default-speed",
        prompt: "w",
        type: "codex",
      });
      expect(lastLaunch()[0]).toMatchObject({ speed: null });

      await handlers.launchAgent("agt_test1", {
        name: "fast-child",
        prompt: "w",
        type: "codex",
        speed: "fast",
      });
      expect(lastLaunch()[0]).toMatchObject({ speed: "fast" });

      await handlers.launchAgent("agt_test1", {
        name: "standard-child",
        prompt: "w",
        type: "claude",
        speed: "standard",
      });
      expect(lastLaunch()[0]).toMatchObject({ speed: null });

      await expect(
        handlers.launchAgent("agt_test1", {
          name: "bad-claude-ultra",
          prompt: "w",
          type: "claude",
          speed: "ultrafast",
        })
      ).rejects.toThrow('claude does not support speed "ultrafast"');

      await expect(
        handlers.launchAgent("agt_test1", {
          name: "bad-opencode-fast",
          prompt: "w",
          type: "opencode",
          speed: "fast",
        })
      ).rejects.toThrow('opencode does not support speed "fast"');

      // Review persona path: validates against parent.reviewAgentType fallback
      // and forwards explicit speed without inheriting parent speed.
      deps.agentManager.getAgent.mockResolvedValue({
        ...(await deps.agentManager.getAgent()),
        type: "codex",
        reviewAgentType: "claude",
        fullAccess: true,
        speed: "fast",
      });
      await handlers.launchAgent("agt_test1", {
        name: "review-default-speed",
        prompt: "Review diff",
        persona: "security",
      });
      expect(lastLaunch()[0]).toMatchObject({
        type: "claude",
        role: "review",
        speed: null,
      });

      await handlers.launchAgent("agt_test1", {
        name: "review-fast-speed",
        prompt: "Review diff",
        persona: "security",
        speed: "fast",
      });
      expect(lastLaunch()[0]).toMatchObject({
        type: "claude",
        role: "review",
        speed: "fast",
      });

      await expect(
        handlers.launchAgent("agt_test1", {
          name: "review-bad-ultra",
          prompt: "Review diff",
          persona: "security",
          speed: "ultrafast",
        })
      ).rejects.toThrow('claude does not support speed "ultrafast"');
    });

    it.each(callers)(
      "%s caller: a project template's directory cannot be overridden",
      async (_caller, cwd) => {
        // From the caller's own current folder, which both callers can name.
        deps.agentManager.getAgent.mockResolvedValue({
          ...(await deps.agentManager.getAgent()),
          cwd,
          workspacePath: "/moved/here",
        });
        template(false, "proj_t");
        await expect(
          handlers.launchAgent("agt_test1", {
            prompt: "w",
            templateId: "tmpl_123",
            cwd: "/moved/here",
          })
        ).rejects.toThrow("Project template directory cannot be overridden.");
      }
    );

    it.each(callers)(
      "%s caller: a reviewer gets the parent's access",
      async (_caller, cwd) => {
        for (const fullAccess of [false, true]) {
          await parentAt(cwd, fullAccess);
          await handlers.launchPersonaAgent("agt_test1", {
            persona: "security",
            context: "review",
          });
          expect(lastLaunch()[0]).toMatchObject({
            fullAccess,
            cwd,
            role: "review",
          });
          expect(lastLaunch()[1]).toEqual({
            detachLaunch: true,
            useWorktreeOf: "agt_test1",
          });
        }
      }
    );
  });

  describe("launchAgent", () => {
    it("launches from a runner caller's session with a local caller's inputs", async () => {
      const cwd = "/srv/checkout";
      deps.agentManager.getAgent.mockResolvedValue({
        ...(await deps.agentManager.getAgent()),
        placement: placementForRunner(
          cwd === "/srv/checkout" ? "runner-test" : "local"
        ),
        cwd,
        workspacePath: "/home/runner/checkout",
      });
      const lastLaunch = () => deps.agentManager.createAgent.mock.calls.at(-1)!;
      // Omitted, or its own folder: its session, in both shapes (T36, D7).
      for (const own of [{}, { cwd: "/home/runner/checkout" }])
        for (const shape of [
          {},
          { child: false },
          { useWorktree: true, createNewBranch: true },
        ]) {
          await handlers.launchAgent("agt_test1", {
            name: "w",
            prompt: "work",
            ...own,
            ...shape,
          });
          expect(lastLaunch()).toHaveLength(1);
          expect(lastLaunch()[0]).toMatchObject({
            cwd,
            launchedByAgentId: "agt_test1",
            useWorktree: "useWorktree" in shape,
          });
          expect(lastLaunch()[0].parentAgentId).toBe(
            "child" in shape ? undefined : "agt_test1"
          );
        }
      // A template launches at its saved location, as from the UI.
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          directory: "/native/project",
          useWorktree: true,
          baseBranch: "develop",
        })
      );
      await handlers.launchAgent("agt_test1", {
        name: "template",
        prompt: "work",
        templateId: "tmpl_123",
      });
      expect(lastLaunch()).toHaveLength(1);
      expect(lastLaunch()[0]).toMatchObject({
        cwd: "/native/project",
        useWorktree: true,
        baseBranch: "develop",
      });
      // Another folder: a folder on the caller's runner (D7), carried apart
      // from the launch's cwd so the manager places it on that runner.
      await handlers.launchAgent("agt_test1", {
        name: "elsewhere",
        prompt: "work",
        cwd: "/home/runner/other",
      });
      expect(lastLaunch()[0]).toMatchObject({
        cwd: "/home/runner/other",
        launcherFolder: "/home/runner/other",
        launchedByAgentId: "agt_test1",
        parentAgentId: "agt_test1",
      });
      // A runner address is not a folder, for any caller: main's error.
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "foreign",
          prompt: "work",
          cwd: "relative/folder",
        })
      ).rejects.toThrow("Working directory must be an absolute path.");
      expect(deps.agentManager.createAgent).toHaveBeenCalledTimes(8);
    });

    it("treats a runner address from a local caller as main's folder", async () => {
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "foreign",
          prompt: "work",
          cwd: "relative/folder",
        })
      ).rejects.toThrow("Working directory must be an absolute path.");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("checks the model against the caller runner's catalog when it reports one", async () => {
      const cwd = "/srv/checkout";
      deps.agentManager.getAgent.mockResolvedValue({
        ...(await deps.agentManager.getAgent()),
        placement: placementForRunner(
          cwd === "/srv/checkout" ? "runner-test" : "local"
        ),
        cwd,
      });
      setLearnedAgentModels(
        "claude",
        [{ id: "runner-model", label: "Runner model" }],
        "runner-model",
        "runner-test"
      );
      try {
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "local-only",
            prompt: "work",
            type: "claude",
            model: "opus",
          })
        ).rejects.toThrow('Model "opus" is not supported for claude.');
        expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
        await handlers.launchAgent("agt_test1", {
          name: "runner-only",
          prompt: "work",
          type: "claude",
          model: "runner-model",
        });

        expect(deps.agentManager.createAgent).toHaveBeenLastCalledWith(
          expect.objectContaining({ cwd, model: "runner-model" })
        );
        await expect(
          handlers.launchAgent("agt_test1", {
            name: "offline",
            prompt: "work",
            type: "claude",
            model: "anything-new",
          })
        ).rejects.toThrow(/not supported/);
      } finally {
        forgetLearnedAgentModels();
      }
    });

    it("rejects a review persona from a different requested workspace", async () => {
      await expect(
        handlers.launchAgent("agt_test1", {
          prompt: "Review",
          persona: "security",
          cwd: "/different",
        })
      ).rejects.toThrow("Review personas run in the parent workspace");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("uses the classified review definition without reading it twice", async () => {
      vi.mocked(loadPersonaBySlug).mockClear();
      await handlers.launchAgent("agt_test1", {
        prompt: "Review",
        persona: "security",
      });
      expect(loadPersonaBySlug).toHaveBeenCalledTimes(1);
      expect(
        deps.agentManager.createAgent.mock.calls.at(-1)?.[0]
      ).toMatchObject({ role: "review", persona: "security" });
    });

    it("resolves a template task persona from the workspace where the helper will run", async () => {
      vi.mocked(resolveWorktreeRoot).mockResolvedValueOnce("/template-repo");
      vi.mocked(loadPersonaBySlug).mockResolvedValueOnce({
        slug: "builder",
        name: "Builder",
        description: "Build",
        type: "task",
        body: "Template repo instructions",
      });
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ directory: "/template-repo" })
      );
      await handlers.launchAgent("agt_test1", {
        name: "builder",
        prompt: "Implement feature",
        templateId: "tmpl_123",
        persona: "builder",
      });
      expect(resolveWorktreeRoot).toHaveBeenLastCalledWith("/template-repo");
      expect(loadPersonaBySlug).toHaveBeenLastCalledWith(
        "/template-repo",
        "builder",
        expect.objectContaining({ child: expect.any(Function) }),
        { runner: "local" }
      );
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/template-repo", persona: "builder" })
      );
    });

    it("uses normal launch options for a task persona", async () => {
      vi.mocked(loadPersonaBySlug).mockResolvedValueOnce({
        slug: "builder",
        name: "Builder",
        description: "Build",
        type: "task",
        body: "Build the requested task",
      });
      const result = await handlers.launchAgent("agt_test1", {
        name: "builder",
        prompt: "Implement feature",
        persona: "builder",
        child: false,
        cwd: "/other",
        useWorktree: false,
      });
      expect(result.personaType).toBe("task");
      const created = deps.agentManager.createAgent.mock.calls[0][0];
      expect(created).toMatchObject({
        persona: "builder",
        cwd: "/other",
        useWorktree: false,
      });
      expect(created.parentAgentId).toBeUndefined();
      expect(created.initialPrompt).toContain("Implement feature");
      expect(created.agentArgs).toBeUndefined();
    });

    it("refuses to launch a child under a parent that is being archived", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test-agent",
        cwd: "/repo",
        status: "archiving",
        type: "claude",
      } as any);

      await expect(
        handlers.launchAgent("agt_test1", { name: "orphan", prompt: "work" })
      ).rejects.toThrow("being archived");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("records the launcher and refuses a further child from a child agent", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_child",
        name: "child-agent",
        cwd: "/repo",
        status: "running",
        type: "claude",
        parentAgentId: "agt_root",
      } as any);

      await expect(
        handlers.launchAgent("agt_child", { name: "grandchild", prompt: "go" })
      ).rejects.toThrow("cannot launch further children");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("lets a child agent launch an independent agent", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_child",
        name: "child-agent",
        cwd: "/repo",
        status: "running",
        type: "claude",
        fullAccess: false,
        parentAgentId: "agt_root",
      } as any);

      await handlers.launchAgent("agt_child", {
        name: "peer",
        prompt: "go",
        child: false,
      });

      const created = deps.agentManager.createAgent.mock.calls[0][0];
      expect(created.parentAgentId).toBeUndefined();
      expect(created.launchedByAgentId).toBe("agt_child");
      expect(created.initialPrompt).toContain("as an independent agent");
      expect(created.initialPrompt).not.toContain("You are a child agent");
    });

    it("keeps the launcher recorded on a child launch", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "worker",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          parentAgentId: "agt_test1",
          launchedByAgentId: "agt_test1",
        })
      );
    });

    it("attributes the launch post to the launching agent with its own prompt", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "worker",
        prompt: "Review the diff",
        child: false,
      });

      const created = deps.agentManager.createAgent.mock.calls[0]?.[0];
      // Attribution comes from the authenticated launcher, not parentAgentId
      // (absent on a child: false launch); the feed shows the unwrapped prompt.
      expect(created).toMatchObject({
        launchedByAgentId: "agt_test1",
        launchContext: { prompt: "Review the diff" },
      });
      expect(created.parentAgentId).toBeUndefined();
    });

    it("tells a child agent up front that it cannot launch children", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "worker",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          initialPrompt: expect.stringContaining("You are a child agent"),
        })
      );
    });

    it("wraps the child's whole prompt, launch header included, in the POST envelope", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "worker",
        prompt: "Investigate the flaky test.",
      });

      // The child's first turn is built from what createAgent was handed:
      // with the chat surface on it is wrapped whole, so the launch header
      // the CLI needs stays inside the envelope, while the feed post keeps
      // the prompt as the launcher wrote it.
      const created = deps.agentManager.createAgent.mock.calls[0][0];
      const turn = buildStartupTurn(
        {
          initialPrompt: created.initialPrompt,
          chatLaunchPost: { messageId: "post-1", attachmentLines: [] },
        },
        {}
      );
      expect(turn).toBe(
        [
          "--- DISPATCH POST (id: post-1, from: user) ---",
          created.initialPrompt,
          "--- END DISPATCH POST ---",
          `Your reply appears at your own home root as you write it. This source discussion is context only. To answer here, explicitly use post({ replyTo: "post-1", text: "<answer>" }). Keep ordinary progress and final results at home; do not duplicate the full answer.`,
        ].join("\n")
      );
      expect(turn).toContain('You were launched by Dispatch agent "agt_test1"');
      expect(turn).toContain("Investigate the flaky test.");
      expect(created.launchContext).toEqual({
        prompt: "Investigate the flaky test.",
      });
    });

    it("includes the launching agent id in the child initial prompt", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "worker",
        prompt: "Investigate the flaky test.",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "worker",
          parentAgentId: "agt_test1",
          initialPrompt: expect.stringContaining(
            'You were launched by Dispatch agent "agt_test1"'
          ),
        })
      );
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          initialPrompt: expect.stringContaining("Investigate the flaky test."),
        })
      );
    });

    it("passes a configured model ID through after trimming it", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "worker",
        prompt: "Use my account model.",
        type: "claude",
        model: " fable ",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ model: "fable" })
      );
    });

    it("throws when parent agent is not found", async () => {
      deps.agentManager.getAgent.mockResolvedValue(null);
      await expect(
        handlers.launchAgent("agt_missing", {
          name: "child",
          prompt: "hello",
        })
      ).rejects.toThrow("Parent agent not found.");
    });

    it("throws for unsupported agent type", async () => {
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "child",
          prompt: "hello",
          type: "invalid-type",
        })
      ).rejects.toThrow("Unsupported agent type");
    });

    it("throws when agent type is disabled in settings", async () => {
      vi.mocked(getEnabledAgentTypes).mockResolvedValueOnce(["codex"] as any);
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "child",
          prompt: "hello",
          type: "claude",
        })
      ).rejects.toThrow("claude agents are disabled in settings");
    });

    it("defaults agent type from parent when not specified", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "parent",
        cwd: "/repo",
        type: "codex",
        fullAccess: false,
        worktreePath: null,
      });

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "codex" })
      );
    });

    it("uses parent worktreePath as cwd when available", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "parent",
        cwd: "/repo",
        type: "claude",
        fullAccess: false,
        worktreePath: "/worktrees/parent-branch",
      });

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/worktrees/parent-branch" })
      );
    });

    it("falls back to parent cwd when worktreePath is null", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/repo" })
      );
    });

    it("uses explicit cwd when provided", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        cwd: "/other/dir",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/other/dir" })
      );
    });

    it("inherits fullAccess from parent when input omits it", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "parent",
        cwd: "/repo",
        type: "claude",
        fullAccess: true,
        worktreePath: null,
      });

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fullAccess: true })
      );
    });

    it("overrides fullAccess to false when input explicitly sets false", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "parent",
        cwd: "/repo",
        type: "claude",
        fullAccess: true,
        worktreePath: null,
      });

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        fullAccess: false,
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fullAccess: false })
      );
    });

    it("does not grant fullAccess when parent lacks it", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        fullAccess: true,
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fullAccess: false })
      );
    });

    it("passes worktree options through", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        useWorktree: true,
        createNewBranch: true,
        baseBranch: "develop",
        worktreeBranch: "feat/child-work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          useWorktree: true,
          createNewBranch: true,
          baseBranch: "develop",
          worktreeBranch: "feat/child-work",
        })
      );
    });

    it("uses the template's runtime, model, effort, folder, persona, and access instead of the launcher's", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        type: "claude",
        cwd: "/parent",
        fullAccess: true,
      });
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          agentType: "codex",
          model: "gpt-6-astra",
          effort: "high",
          directory: "/template",
          persona: "builder",
          fullAccess: false,
        })
      );
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
      });
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "codex",
          model: "gpt-6-astra",
          effort: "high",
          cwd: "/template",
          persona: "builder",
          fullAccess: false,
        })
      );
    });

    it("lets explicit settings override template settings", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        type: "claude",
        cwd: "/parent",
        fullAccess: true,
      });
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          agentType: "codex",
          model: "gpt-6-astra",
          effort: "high",
          directory: "/template",
          fullAccess: false,
        })
      );
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
        type: "claude",
        model: "sonnet",
        effort: "low",
        cwd: "/override",
        fullAccess: true,
      });
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "claude",
          model: "sonnet",
          effort: "low",
          cwd: "/override",
          fullAccess: true,
        })
      );
    });

    it.each([{ type: "claude" }, { model: null }])(
      "uses the CLI model when explicitly reset or the template runtime changes: %j",
      async (overrides) => {
        deps.templateService.getTemplate.mockResolvedValue(
          templateRecord({ agentType: "codex", model: "gpt-6-astra" })
        );
        await handlers.launchAgent("agt_test1", {
          name: "child",
          prompt: "work",
          templateId: "tmpl_123",
          ...overrides,
        });
        expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({ model: undefined })
        );
      }
    );

    it.each([undefined, false, true])(
      "applies the access override %s to the inherited template setting for Antigravity",
      async (fullAccess) => {
        vi.mocked(getEnabledAgentTypes).mockResolvedValueOnce(["antigravity"]);
        deps.agentManager.getAgent.mockResolvedValue({
          id: "agt_test1",
          type: "claude",
          cwd: "/repo",
          fullAccess: true,
        });
        deps.templateService.getTemplate.mockResolvedValue(
          templateRecord({ agentType: "opencode", fullAccess: true })
        );
        await handlers.launchAgent("agt_test1", {
          name: "test",
          prompt: "work",
          templateId: "tmpl_123",
          type: "antigravity",
          fullAccess,
        });
        expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "antigravity",
            fullAccess: fullAccess ?? true,
          })
        );
      }
    );
    it("does not grant template permissions unavailable to the parent", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ fullAccess: true })
      );
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
      });
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fullAccess: false })
      );
    });

    it("protects a project template's folder like a UI launch", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ projectId: "project", directory: "/project" })
      );
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "child",
          prompt: "work",
          templateId: "tmpl_123",
          cwd: "/elsewhere",
        })
      ).rejects.toThrow("Project template directory cannot be overridden");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("rejects mixing a review persona with a template from another workspace", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          directory: "/other",
          agentType: "codex",
          effort: "max",
        })
      );
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "review",
          prompt: "review",
          templateId: "tmpl_123",
          persona: "security",
        })
      ).rejects.toThrow("Review personas cannot be combined with templateId");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });
    it("passes templateId through", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ id: "tmpl_123" })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ templateId: "tmpl_123" })
      );
    });

    it("renders the template's prompt instead of only the caller's prompt", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          prompt: "Build this idea:\n\n{{D:Idea|required|textarea}}",
        })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "fix the launch bug",
        templateId: "tmpl_123",
      });

      const { initialPrompt } = deps.agentManager.createAgent.mock.calls[0][0];
      expect(initialPrompt).toContain("Build this idea:");
      expect(initialPrompt).toContain("fix the launch bug");
      expect(initialPrompt).not.toContain("{{D:");
      expect(
        deps.agentManager.createAgent.mock.calls[0][0].launchContext
      ).toEqual({ prompt: "fix the launch bug" });
    });

    it("appends the caller's prompt to the template's prompt", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ prompt: "Run the nightly checks." })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "skip the slow suite",
        templateId: "tmpl_123",
      });

      const { initialPrompt } = deps.agentManager.createAgent.mock.calls[0][0];
      expect(initialPrompt).toContain(
        "Run the nightly checks.\n\nskip the slow suite"
      );
    });

    it("fills template args from templateArgs", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          prompt: "Review {{D:Target}} for {{D:Concern|required}}.",
        })
      );

      const result = await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "be thorough",
        templateId: "tmpl_123",
        templateArgs: { Target: "the diff", Concern: "security" },
      });

      const { initialPrompt } = deps.agentManager.createAgent.mock.calls[0][0];
      expect(initialPrompt).toContain("Review the diff for security.");
      expect(result.note).toBeUndefined();
    });

    it("resolves defaults before filling the remaining variable with free text", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          prompt: "{{D:Branch|default=main}} {{D:Task|required}}",
        })
      );
      const result = await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "fix it",
        templateId: "tmpl_123",
      });
      expect(
        deps.agentManager.createAgent.mock.calls[0][0].initialPrompt
      ).toContain("main fix it");
      expect(result.note).toBeUndefined();
    });

    it("rejects MCP launches with blank required values", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ prompt: "{{D:Branch|required|default=main}}" })
      );
      await expect(
        handlers.launchAgent("agt_test1", {
          name: "child",
          prompt: "extra",
          templateId: "tmpl_123",
          templateArgs: { branch: "" },
        })
      ).rejects.toThrow("Missing required");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("launches and reports back when args are left unset", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          prompt: "Review {{D:Target}} for {{D:Concern}}.",
        })
      );

      const result = await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "have a look",
        templateId: "tmpl_123",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalled();
      expect(result.note).toContain("Target, Concern");
    });

    it("reports templateArgs keys that matched no arg", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ prompt: "Review {{D:PR URL}}." })
      );

      const result = await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "review it please",
        templateId: "tmpl_123",
        templateArgs: { prUrl: "https://example.com/pr/1" },
      });

      const { initialPrompt } = deps.agentManager.createAgent.mock.calls[0][0];
      expect(initialPrompt).toContain("review it please");
      expect(result.note).toContain("Unrecognized templateArgs");
      expect(result.note).toContain("prUrl");
      expect(result.note).toContain("PR URL");
    });

    it("appends self-improvement guidance when the template opts in", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ prompt: "Do the thing.", selfImprove: true })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "now",
        templateId: "tmpl_123",
      });

      const { initialPrompt } = deps.agentManager.createAgent.mock.calls[0][0];
      expect(initialPrompt).toContain("Self-improvement:");
      expect(initialPrompt).toContain('templateId "tmpl_123"');
    });

    it("uses the caller's prompt alone when the template has no prompt", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ prompt: null })
      );

      const result = await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "just do it",
        templateId: "tmpl_123",
      });

      const { initialPrompt } = deps.agentManager.createAgent.mock.calls[0][0];
      expect(initialPrompt).toContain("just do it");
      expect(result.note).toBeUndefined();
    });

    it("takes worktree config from the template when the caller omits it", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          useWorktree: true,
          baseBranch: "develop",
          branchName: "feat/from-template",
        })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
      });

      expect(deps.templateService.getTemplate).toHaveBeenCalledWith("tmpl_123");
      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          useWorktree: true,
          createNewBranch: true,
          baseBranch: "develop",
          worktreeBranch: "feat/from-template",
        })
      );
    });

    it.each([{ useWorktree: false }, { createNewBranch: false }])(
      "drops inherited names when overriding the template policy: %j",
      async (override) => {
        const { resolveCheckoutIntent } =
          await import("../src/agents/checkout-intent.js");
        deps.templateService.getTemplate.mockResolvedValue(
          templateRecord({
            useWorktree: true,
            branchName: "saved-topic",
            baseBranch: "main",
          })
        );
        deps.agentManager.createAgent.mockImplementation(async (input: any) => {
          expect(input.worktreeBranch).toBeUndefined();
          const { checkout } = await resolveCheckoutIntent(input, {
            id: "agt_override",
            name: input.name,
          });
          expect(checkout?.createNewBranch ?? false).toBe(false);
          return { id: "agt_override", name: input.name };
        });
        await handlers.launchAgent("agt_test1", {
          name: "Override",
          prompt: "work",
          templateId: "tmpl_123",
          ...override,
        });
      }
    );

    it("lets explicit worktree args override the template", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({
          useWorktree: true,
          baseBranch: "develop",
          branchName: "feat/from-template",
        })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
        useWorktree: false,
        createNewBranch: false,
        baseBranch: "main",
        worktreeBranch: "feat/from-caller",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          useWorktree: false,
          createNewBranch: false,
          baseBranch: "main",
          worktreeBranch: "feat/from-caller",
        })
      );
    });

    it("keeps useWorktree false when the template does not ask for one", async () => {
      deps.templateService.getTemplate.mockResolvedValue(
        templateRecord({ useWorktree: false })
      );

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        templateId: "tmpl_123",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          useWorktree: false,
          createNewBranch: false,
          baseBranch: undefined,
          worktreeBranch: undefined,
        })
      );
    });

    it("throws when the referenced template does not exist", async () => {
      deps.templateService.getTemplate.mockResolvedValue(null);

      await expect(
        handlers.launchAgent("agt_test1", {
          name: "child",
          prompt: "work",
          templateId: "tmpl_missing",
        })
      ).rejects.toThrow("Template tmpl_missing not found.");
      expect(deps.agentManager.createAgent).not.toHaveBeenCalled();
    });

    it("does not look up a template when no templateId is given", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.templateService.getTemplate).not.toHaveBeenCalled();
    });

    it("applies the instance-wide worktree location setting", async () => {
      deps.pool.query.mockResolvedValue({ rows: [{ value: "nested" }] });

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        useWorktree: true,
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ worktreeLocation: "nested" })
      );
    });

    it("falls back to sibling when the worktree location setting is unset", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        useWorktree: true,
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ worktreeLocation: "sibling" })
      );
    });

    // The `as never` is the point: it exercises the path an untyped MCP payload
    // would take, so this stays a runtime guard rather than a compile-time one.
    it("ignores a caller-supplied worktreeLocation", async () => {
      deps.pool.query.mockResolvedValue({ rows: [{ value: "nested" }] });

      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
        useWorktree: true,
        worktreeLocation: "sibling",
      } as never);

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({ worktreeLocation: "nested" })
      );
    });

    it("publishes UI event on success", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.publishUiEvent).toHaveBeenCalledWith({
        type: "agent.upsert",
        agent: expect.objectContaining({ name: "child" }),
      });
    });

    it("returns created agent id and name", async () => {
      const result = await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(result).toEqual({
        agentId: "agt_new1",
        name: "child",
      });
    });

    it("defaults to sharing the caller checkout", async () => {
      await handlers.launchAgent("agt_test1", {
        name: "child",
        prompt: "work",
      });

      expect(deps.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          useWorktree: false,
          createNewBranch: false,
        })
      );
    });
  });

  describe("archiveAgent", () => {
    it("archives an agent the caller launched", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_child1",
        name: "child",
        cwd: "/repo",
        parentAgentId: "agt_test1",
      } as any);

      const result = await handlers.archiveAgent("agt_test1", {
        agentId: "agt_child1",
      });

      expect(deps.beginBackgroundArchive).toHaveBeenCalledWith(
        "agt_child1",
        "auto",
        { startAfter: expect.any(Function) }
      );
      expect(result).toEqual({
        agentId: "agt_child1",
        name: "child",
        archiving: true,
      });
    });

    it("archives the caller's own session", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "test-agent",
        cwd: "/repo",
        parentAgentId: null,
      } as any);

      const result = await handlers.archiveAgent("agt_test1", {
        agentId: "agt_test1",
      });

      expect(deps.beginBackgroundArchive).toHaveBeenCalledWith(
        "agt_test1",
        "auto",
        { startAfter: expect.any(Function) }
      );
      expect(result).toEqual({
        agentId: "agt_test1",
        name: "test-agent",
        archiving: true,
      });
    });

    it("passes a custom cleanupWorktree mode through", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_child1",
        name: "child",
        cwd: "/repo",
        parentAgentId: "agt_test1",
      } as any);

      await handlers.archiveAgent("agt_test1", {
        agentId: "agt_child1",
        cleanupWorktree: "force",
      });

      expect(deps.beginBackgroundArchive).toHaveBeenCalledWith(
        "agt_child1",
        "force",
        expect.anything()
      );
    });

    it("holds teardown until the response has been written", async () => {
      vi.useFakeTimers();
      try {
        deps.agentManager.getAgent.mockResolvedValue({
          id: "agt_test1",
          name: "test-agent",
          cwd: "/repo",
        } as any);
        let releaseResponse: () => void = () => {};
        const responseFinished = new Promise<void>((resolve) => {
          releaseResponse = resolve;
        });

        await handlers.archiveAgent("agt_test1", {
          agentId: "agt_test1",
          whenResponseFinished: () => responseFinished,
        });

        const { startAfter } = deps.beginBackgroundArchive.mock.calls[0][2] as {
          startAfter: () => Promise<void>;
        };
        let started = false;
        void startAfter().then(() => {
          started = true;
        });

        // The response has not been written, so waiting alone never starts it.
        await vi.advanceTimersByTimeAsync(4_000);
        expect(started).toBe(false);

        releaseResponse();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(started).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives up waiting on the response rather than stalling the archive", async () => {
      vi.useFakeTimers();
      try {
        deps.agentManager.getAgent.mockResolvedValue({
          id: "agt_test1",
          name: "test-agent",
          cwd: "/repo",
        } as any);

        await handlers.archiveAgent("agt_test1", {
          agentId: "agt_test1",
          // A transport that never finishes the response.
          whenResponseFinished: () => new Promise<void>(() => {}),
        });

        const { startAfter } = deps.beginBackgroundArchive.mock.calls[0][2] as {
          startAfter: () => Promise<void>;
        };
        let started = false;
        void startAfter().then(() => {
          started = true;
        });

        await vi.advanceTimersByTimeAsync(4_000);
        expect(started).toBe(false);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(started).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("throws when the target agent is not found", async () => {
      deps.agentManager.getAgent.mockResolvedValue(null);

      await expect(
        handlers.archiveAgent("agt_test1", { agentId: "agt_missing" })
      ).rejects.toThrow("Agent not found.");
      expect(deps.beginBackgroundArchive).not.toHaveBeenCalled();
    });

    it("points a job agent at job_complete instead of archiving itself", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_test1",
        name: "nightly triage",
        cwd: "/repo",
      } as any);
      deps.jobService.getActiveRunForAgent.mockResolvedValue({
        id: "run_7",
        status: "running",
      } as any);

      await expect(
        handlers.archiveAgent("agt_test1", { agentId: "agt_test1" })
      ).rejects.toThrow(/active job run \(run_7\)[\s\S]*job_complete/);
      expect(deps.beginBackgroundArchive).not.toHaveBeenCalled();
    });

    it("blocks archiving a child that has an active job run too", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_child1",
        name: "child",
        cwd: "/repo",
        parentAgentId: "agt_test1",
      } as any);
      deps.jobService.getActiveRunForAgent.mockResolvedValue({
        id: "run_8",
        status: "needs_input",
      } as any);

      await expect(
        handlers.archiveAgent("agt_test1", { agentId: "agt_child1" })
      ).rejects.toThrow("active job run (run_8)");
      expect(deps.beginBackgroundArchive).not.toHaveBeenCalled();
    });

    it("rejects archiving an agent the caller neither launched nor is", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_other1",
        name: "other",
        cwd: "/repo",
        parentAgentId: "agt_someone_else",
      } as any);

      await expect(
        handlers.archiveAgent("agt_test1", { agentId: "agt_other1" })
      ).rejects.toThrow(
        "You can only archive yourself or an agent you launched"
      );
      expect(deps.beginBackgroundArchive).not.toHaveBeenCalled();
    });

    it("archives an agent launched with child: false, which has no parent", async () => {
      deps.agentManager.getAgent.mockResolvedValue({
        id: "agt_indep1",
        name: "independent",
        cwd: "/repo",
        parentAgentId: null,
        launchedByAgentId: "agt_test1",
      } as any);

      await handlers.archiveAgent("agt_test1", { agentId: "agt_indep1" });

      expect(deps.beginBackgroundArchive).toHaveBeenCalledWith(
        "agt_indep1",
        "auto",
        expect.anything()
      );
    });
  });

  describe("listAgentsForAgent", () => {
    it("returns agents in the same repo, excluding self", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "self",
          cwd: "/repo",
          status: "running",
        },
        {
          id: "agt_peer",
          name: "peer",
          cwd: "/repo",
          status: "running",
        },
        {
          id: "agt_other",
          name: "other",
          cwd: "/other-repo",
          status: "running",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_self", "/repo");
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        id: "agt_peer",
        name: "peer",
        status: "running",
        parentAgentId: null,
        parentName: null,
        relation: "unrelated",
      });
    });

    it("says when the provider's usage limit holds an agent", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        { id: "agt_self", name: "self", cwd: "/repo", status: "running" },
        {
          id: "agt_peer",
          name: "peer",
          cwd: "/repo",
          status: "running",
          activity: "blocked",
          usageLimit: { resetsAt: "2026-12-09T17:18:00.000Z" },
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );
      handlers = createMcpHandlers({
        ...deps,
        now: () => Date.parse("2026-12-09T13:11:00.000Z"),
      } as unknown as Parameters<typeof createMcpHandlers>[0]);

      const [peer] = await handlers.listAgentsForAgent("agt_self", "/repo");
      expect(peer).toMatchObject({
        status: "running",
        blocked: {
          reason: "usage_limit",
          resetsAt: "2026-12-09T17:18:00.000Z",
          label: "Blocked by usage limit · resets in 4h 7m",
        },
      });
    });

    it("lists project-less runner agents of one recorded repository (T34 key)", async () => {
      const runner = "/srv/checkout";
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "self",
          cwd: runner,
          placement: placementForRunner("runner-test"),
          status: "running",
        },
        {
          id: "agt_peer",
          name: "peer",
          cwd: runner,
          placement: placementForRunner("runner-test"),
          status: "running",
        },
        {
          id: "agt_other",
          name: "other",
          cwd: runner,
          placement: placementForRunner("runner-test"),
          status: "running",
        },
        { id: "agt_local", name: "local", cwd: "/repo", status: "running" },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );
      const urls: Record<string, string> = {
        agt_self: "https://example.test/shared.git",
        agt_peer: "https://example.test/shared",
        agt_other: "https://example.test/other",
      };
      deps.pool.query.mockImplementation(async (sql: string, params: any[]) =>
        sql.includes("runner_repository")
          ? { rows: [{ url: urls[params[0]] ?? null }] }
          : { rows: [] }
      );
      const result = await handlers.listAgentsForAgent(
        "agt_self",
        "https://example.test/shared"
      );
      expect(result.map(({ id }) => id)).toEqual(["agt_peer"]);
      // A local agent's key is its folder's; no session repository is read.
      expect(
        deps.pool.query.mock.calls.filter(
          ([sql, params]: any[]) =>
            sql.includes("runner_repository") && params[0] === "agt_local"
        )
      ).toHaveLength(0);
    });

    it("returns empty list when senderRepoRoot is null and no parent/child", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "self",
          cwd: "/repo",
          status: "running",
        },
        {
          id: "agt_other",
          name: "other",
          cwd: "/other-repo",
          status: "running",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );
      const result = await handlers.listAgentsForAgent("agt_self", null);
      expect(result).toHaveLength(0);
    });

    it("includes direct child agent even in a different repo", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_parent",
          name: "parent",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_child",
          name: "child",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: "agt_parent",
        },
        {
          id: "agt_unrelated",
          name: "unrelated",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: null,
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_parent", "/repo-a");
      expect(result.map((a) => a.id)).toEqual(["agt_child"]);
    });

    it("includes direct parent agent even in a different repo", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_parent",
          name: "parent",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_child",
          name: "child",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: "agt_parent",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_child", "/repo-b");
      expect(result.map((a) => a.id)).toEqual(["agt_parent"]);
    });

    it("does not include grandchild agents", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_grandparent",
          name: "grandparent",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_parent",
          name: "parent",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: "agt_grandparent",
        },
        {
          id: "agt_grandchild",
          name: "grandchild",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: "agt_parent",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent(
        "agt_grandparent",
        "/repo-a"
      );
      // Only direct child visible, not grandchild in different repo
      expect(result.map((a) => a.id)).toEqual(["agt_parent"]);
    });

    it("includes child agent even when senderRepoRoot is null", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_parent",
          name: "parent",
          cwd: "/not-a-repo",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_child",
          name: "child",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: "agt_parent",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_parent", null);
      expect(result.map((a) => a.id)).toEqual(["agt_child"]);
    });

    it("labels each agent's lineage relative to the caller", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "orchestrator",
          cwd: "/repo",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_planner",
          name: "planner",
          cwd: "/repo",
          status: "running",

          parentAgentId: "agt_self",
        },
        {
          id: "agt_researcher",
          name: "researcher",
          cwd: "/repo",
          status: "running",

          parentAgentId: "agt_planner",
        },
        {
          id: "agt_stranger",
          name: "stranger",
          cwd: "/repo",
          status: "running",

          parentAgentId: null,
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_self", "/repo");
      expect(
        result.map((a) => [a.id, a.relation, a.parentAgentId, a.parentName])
      ).toEqual([
        ["agt_planner", "child", "agt_self", "orchestrator"],
        ["agt_researcher", "descendant", "agt_planner", "planner"],
        ["agt_stranger", "unrelated", null, null],
      ]);
    });

    it("redacts a parent the caller cannot address", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "self",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_hidden",
          name: "hidden-parent",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_peer",
          name: "peer",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: "agt_hidden",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_self", "/repo-a");
      expect(result.map((a) => a.id)).toEqual(["agt_peer"]);
      // agt_hidden is not addressable from /repo-a, so naming it here would
      // hand the caller an identity it is not allowed to address.
      expect(result[0].parentAgentId).toBeNull();
      expect(result[0].parentName).toBeNull();
    });

    it("still labels a descendant whose intermediate is unaddressable", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "orchestrator",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_planner",
          name: "planner",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: "agt_self",
        },
        {
          // Neither same-repo nor a direct child of the caller, so the
          // addressable set excludes it.
          id: "agt_subplanner",
          name: "subplanner",
          cwd: "/repo-b",
          status: "running",

          parentAgentId: "agt_planner",
        },
        {
          id: "agt_research",
          name: "researcher",
          cwd: "/repo-a",
          status: "running",

          parentAgentId: "agt_subplanner",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_self", "/repo-a");
      expect(result.map((a) => a.id)).toEqual(["agt_planner", "agt_research"]);
      const researcher = result.find((a) => a.id === "agt_research");
      // The relation is computed over every agent, so the descendant does not
      // flatten just because agt_subplanner sits in another repo — but
      // agt_subplanner itself is still not named.
      expect(researcher?.relation).toBe("descendant");
      expect(researcher?.parentAgentId).toBeNull();
      expect(researcher?.parentName).toBeNull();
    });

    it("names the caller as its own children's parent", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_self",
          name: "orchestrator",
          cwd: "/repo",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_child",
          name: "child",
          cwd: "/repo",
          status: "running",

          parentAgentId: "agt_self",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      // Self is excluded from the addressable set, but is not a secret from
      // itself — a caller's own children must still name their parent.
      const result = await handlers.listAgentsForAgent("agt_self", "/repo");
      expect(result[0].parentAgentId).toBe("agt_self");
      expect(result[0].parentName).toBe("orchestrator");
    });

    it("reports siblings launched by the same parent", async () => {
      deps.agentManager.listAgents.mockResolvedValue([
        {
          id: "agt_parent",
          name: "parent",
          cwd: "/repo",
          status: "running",

          parentAgentId: null,
        },
        {
          id: "agt_self",
          name: "self",
          cwd: "/repo",
          status: "running",

          parentAgentId: "agt_parent",
        },
        {
          id: "agt_sibling",
          name: "sibling",
          cwd: "/repo",
          status: "running",

          parentAgentId: "agt_parent",
        },
      ]);
      vi.mocked(resolveRepoRoot).mockImplementation(
        async (cwd) => cwd as string
      );

      const result = await handlers.listAgentsForAgent("agt_self", "/repo");
      expect(result.map((a) => [a.id, a.relation])).toEqual([
        ["agt_parent", "parent"],
        ["agt_sibling", "sibling"],
      ]);
    });
  });

  describe("shareFile", () => {
    it("stores, replaces and deletes published bytes under the controller file directory", async () => {
      const fs =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises"
        );
      const root = await fs.mkdtemp("/tmp/mcp-published-");
      const dir = path.join(root, "files");
      const input = { filePath: "/runner/source.md", description: "notes" };
      try {
        vi.mocked(resolveFilesDir).mockReturnValueOnce(dir);
        vi.mocked(mkdir).mockImplementationOnce(fs.mkdir);
        vi.mocked(writeFile).mockImplementationOnce(fs.writeFile);
        const initial = Buffer.from("first\n");
        deps.agentManager.collectSessionFile.mockResolvedValueOnce(initial);
        const result = await handlers.shareFile("agt_test1", input);
        const stored = path.join(dir, result.fileName);
        expect(await fs.readFile(stored)).toEqual(initial);
        expect((await fs.stat(dir)).mode & 0o777).toBe(
          0o777 & ~process.umask()
        );
        expect((await fs.stat(stored)).mode & 0o777).toBe(
          0o666 & ~process.umask()
        );
        await fs.chmod(stored, 0o600);
        vi.mocked(resolveFilesDir).mockReturnValueOnce(dir);
        vi.mocked(mkdir).mockImplementationOnce(fs.mkdir);
        vi.mocked(writeFile).mockImplementationOnce(fs.writeFile);
        deps.pool.query.mockResolvedValueOnce({
          rows: [{ file_name: result.fileName }],
        });
        const replacement = Buffer.from("second\n");
        deps.agentManager.collectSessionFile.mockResolvedValueOnce(replacement);
        await handlers.shareFile("agt_test1", {
          ...input,
          update: result.fileName,
        });
        expect(await fs.readFile(stored)).toEqual(replacement);
        expect((await fs.stat(stored)).mode & 0o777).toBe(0o600);
        for (let deletion = 0; deletion < 2; deletion++) {
          vi.mocked(resolveFilesDir).mockReturnValueOnce(dir);
          vi.mocked(unlink).mockImplementationOnce(fs.unlink);
          deps.pool.query.mockResolvedValueOnce({
            rows: [{ file_name: result.fileName }],
          });
          await handlers.deleteFile("agt_test1", result.fileName);
          await expect(fs.stat(stored)).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
    it.each([230, 231])(
      "imports a %i-byte name with a bounded timestamp suffix",
      async (length) => {
        deps.agentManager.collectSessionFile.mockResolvedValueOnce(PNG_BYTES);
        const result = await handlers.shareFile("agt_test1", {
          filePath: "/tmp/source.png",
          name: `${"a".repeat(length - 4)}.png`,
          description: "long image",
        });
        expect(result.fileName).toHaveLength(length + 24);
        expect(writeFile).toHaveBeenCalledWith(
          expect.stringContaining(result.fileName),
          PNG_BYTES
        );
        expect(result.url).toContain(encodeURIComponent(result.fileName));
      }
    );

    it("rejects an oversized import before writing or registering", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(PNG_BYTES);
      await expect(
        handlers.shareFile("agt_test1", {
          filePath: "/tmp/source.png",
          name: `${"a".repeat(228)}.png`,
          description: "too long",
        })
      ).rejects.toThrow(/255 bytes.*suffix/);
      expect(writeFile).not.toHaveBeenCalled();
      expect(deps.pool.query).not.toHaveBeenCalled();
    });

    it.each(["../source.png", "a".repeat(256)])(
      "rejects unsafe update target %s before writing",
      async (update) => {
        await expect(
          handlers.shareFile("agt_test1", {
            filePath: "/tmp/source.png",
            update,
            description: "invalid",
          })
        ).rejects.toThrow(/Invalid file name/);
        expect(writeFile).not.toHaveBeenCalled();
        expect(deps.pool.query).not.toHaveBeenCalled();
      }
    );

    it("rejects contents that are no type Dispatch stores", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(BINARY_BYTES);
      await expect(
        handlers.shareFile("agt_test1", {
          filePath: "/tmp/file.exe",
          description: "binary",
        })
      ).rejects.toThrow("Unsupported file type");
    });

    it("throws when agent not found", async () => {
      deps.agentManager.getAgent.mockResolvedValue(null);
      await expect(
        handlers.shareFile("agt_missing", {
          filePath: "/tmp/shot.png",
          description: "screenshot",
        })
      ).rejects.toThrow("Agent not found.");
    });

    it("rejects a name that promises a type its contents are not", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(
        Buffer.from("not an image")
      );
      await expect(
        handlers.shareFile("agt_test1", {
          filePath: "/tmp/shot.png",
          description: "screenshot",
        })
      ).rejects.toThrow("shot.png isn't a PNG image");
    });

    it("creates new file entry, typed from its bytes, and publishes event", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(PNG_BYTES);
      const result = await handlers.shareFile("agt_test1", {
        filePath: "/tmp/shot.png",
        description: "a screenshot",
      });
      expect(result).toHaveProperty("fileName");
      expect(result).toHaveProperty("sizeBytes");
      expect(result.source).toBe("screenshot");
      expect(result.description).toBe("a screenshot");
      expect(deps.pool.query).toHaveBeenCalledWith(
        expect.stringContaining("mime_type"),
        expect.arrayContaining(["image/png"])
      );
      expect(deps.publishUiEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "files.changed", agentId: "agt_test1" })
      );
    });

    it("uses text source for text files", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(
        Buffer.from("# Notes")
      );
      const result = await handlers.shareFile("agt_test1", {
        filePath: "/tmp/notes.md",
        description: "notes",
      });
      expect(result.source).toBe("text");
    });

    it("updates existing file when update option is provided", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(PNG_BYTES);
      deps.pool.query.mockResolvedValueOnce({
        rows: [{ file_name: "existing.png" }],
      });
      const result = await handlers.shareFile("agt_test1", {
        filePath: "/tmp/shot.png",
        description: "updated",
        update: "existing.png",
      });
      expect(result.fileName).toBe("existing.png");
      // The lookup, then the update. No transaction: the dimensions written
      // are read from the buffer being written, so there is nothing here that
      // two statements could leave disagreeing.
      expect(deps.pool.query).toHaveBeenCalledTimes(2);
    });

    it("throws when update target not found", async () => {
      deps.agentManager.collectSessionFile.mockResolvedValueOnce(PNG_BYTES);
      deps.pool.query.mockResolvedValueOnce({ rows: [] });
      await expect(
        handlers.shareFile("agt_test1", {
          filePath: "/tmp/shot.png",
          description: "updated",
          update: "missing.png",
        })
      ).rejects.toThrow("No file found");
    });
  });

  describe("listFiles (own)", () => {
    it("returns files for agent", async () => {
      mockFamilyRows();
      const result = await handlers.listFiles("agt_test1", {});
      expect(result).toHaveLength(1);
      expect(result[0].fileName).toBe("shot.png");
      expect(result[0].sizeBytes).toBe(10);
    });

    it("throws when agent not found", async () => {
      mockFamilyRows();
      await expect(handlers.listFiles("agt_missing", {})).rejects.toThrow(
        "Agent not found."
      );
    });

    it("filters by source when provided", async () => {
      mockFamilyRows();
      await handlers.listFiles("agt_test1", { source: "screenshot" });
      expect(deps.pool.query).toHaveBeenCalledWith(
        expect.stringContaining("source = $2"),
        ["agt_test1", "screenshot"]
      );
    });

    it("omits source filter when not provided", async () => {
      mockFamilyRows();
      await handlers.listFiles("agt_test1", {});
      expect(deps.pool.query).toHaveBeenCalledWith(
        expect.not.stringContaining("source = $2"),
        ["agt_test1"]
      );
    });
  });
});
