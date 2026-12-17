import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import type { BlockFormData } from "@dispatch/shared";
import {
  registerPullRequestRiskTool,
  type RiskReader,
} from "./pull-request-risk-tools.js";
import { registerScheduledMessageTools } from "./scheduled-message-tools.js";
import type { ScheduledMessageService } from "../../scheduled-messages/service.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";

import type {
  AgentRole,
  AgentType as CliAgentType,
} from "../../agents/types.js";
import type { BrainStore } from "../../brain/store.js";
import { registerAgentArchiveTools } from "./agent-archive-tools.js";
import { registerAgentLaunchTools } from "./agent-launch-tools.js";
import {
  registerAgentLifecycleTools,
  type AgentLifecycleContext,
  type ListedFileItem,
} from "./agent-lifecycle-tools.js";
import { registerUsageTools, type UsageCallbacks } from "./usage-tools.js";
import { registerAnalyticsTools } from "./analytics-tools.js";
import { registerBrainTools } from "./brain-tools.js";
import { serveCompactToolList, usesCompactToolList } from "./compact-tools.js";
import { registerCrudTools, type CrudToolCallbacks } from "./crud-tools.js";
import { registerJobTools, type JobTools } from "./job-tools.js";
import { registerLoginLinkTools } from "./login-link-tools.js";
import {
  registerMessagingTools,
  type AgentListing,
} from "./messaging-tools.js";
import { registerPersonalityTools } from "./personality-tools.js";
import {
  registerPersonaInteractionTools,
  type LaunchPersonaAgentType,
} from "./persona-interaction-tools.js";
import { type RepoToolDefinition, type RepoToolParam } from "./repo-tools.js";
import type { PersonaFiles } from "../../personas/authoring.js";
import { jsonText } from "./response.js";
import { toToolError } from "./tool-error.js";
import { registerStreamTools } from "./stream-tools.js";
import { registerPreviewTools } from "./preview-tools.js";
import type { PreviewService } from "../../previews/service.js";
import { registerTaskTools } from "./task-tools.js";
import type { TaskService } from "../../tasks/service.js";
import { taskScopeInput } from "../../tasks/agent-scope.js";
import type { StreamService } from "../../chat/service.js";

export type McpAgent = {
  id: string;
  cwd: string;
  type?: CliAgentType | null;
  role?: AgentRole | null;
  persona?: string | null;
  parentAgentId?: string | null;
  baseBranch?: string | null;
  /** The agent's project: the board the task tools act on. */
  projectId?: string | null;
  /** The agent's access ceiling, for launches it triggers through tasks. */
  fullAccess?: boolean;
};

/** Arguments the share_file tool hands to the file-sharing callback. */
export type ShareFileInput = {
  filePath: string;
  description: string;
  source?: string;
  name?: string;
  update?: string;
};

export type FileResult = {
  fileName: string;
  url: string;
  sizeBytes: number;
  source: string;
  description: string;
};

// ── Tool sets per agent type ──────────────────────────────────────────
// Each list defines which MCP tools are exposed to that agent type.
// To add a tool to an agent type, just add its name here.
const AGENT_TOOLS = new Set([
  "schedule_message",
  "list_scheduled_messages",
  "cancel_scheduled_message",
  "login_link",
  "rename_session",
  "notify",
  "set_workspace",
  "list_files",
  "delete_file",
  "list_personas",
  "persona_templates",
  "persona_upsert",
  "persona_validate",
  "list_personalities",
  "create_personality",
  "update_personality",
  "delete_personality",
  "set_active_personality",
  "clear_active_personality",
  "list_agents",
  "get_pull_request_risk",
  "launch_agent",
  "list_runners",
  "list_projects",
  "launch_owner_reviews",
  "archive_agent",
  "post",
  "post_visualization",
  "open_preview",
  "close_preview",
  "update",
  "react",
  "get_review",
  "get_message",
  "share_message",
  "get_thread",
  "get_conversation_context",
  "request_secret",
  "delete_secret",
  "get_feedback_summary",
  "get_usage",
  "redeem_codex_reset",
  "usage_watch",
  "usage_watch_list",
  "usage_unwatch",
  "brain_get_object",
  "brain_store_object",
  "brain_list_objects",
  "brain_delete_object",
  "brain_list_push",
  "brain_list_remove",
  "brain_list_get",
  "brain_get_list_item",
  "brain_list_set",
  "brain_list_delete",
  "brain_append_event",
  "brain_query_events",
  "brain_get_event",
  "brain_delete_events",
  "task_list",
  "task_get",
  "task_watch",
  "task_unwatch",
  "task_board_watch",
  "task_board_unwatch",
  "task_create",
  "task_update",
  "task_column_update",
  "task_goal_add",
  "task_goal_update",
  "task_comment",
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
]);

const JOB_TOOLS = new Set([
  "rename_session",
  "notify",
  "set_workspace",
  "list_files",
  "delete_file",
  "job_complete",
  "job_failed",
  "job_needs_input",
  "job_log",
  "list_agents",
  "launch_agent",
  "list_runners",
  "list_projects",
  "launch_owner_reviews",
  "archive_agent",
  "post",
  "post_visualization",
  "open_preview",
  "close_preview",
  "update",
  "react",
  "get_review",
  "get_message",
  "share_message",
  "get_thread",
  "get_conversation_context",
  "list_personas",
  "persona_templates",
  "persona_upsert",
  "persona_validate",
  "get_feedback_summary",
  "get_usage",
  "redeem_codex_reset",
  "usage_watch",
  "usage_watch_list",
  "usage_unwatch",
  "brain_get_object",
  "brain_store_object",
  "brain_list_objects",
  "brain_delete_object",
  "brain_list_push",
  "brain_list_remove",
  "brain_list_get",
  "brain_get_list_item",
  "brain_list_set",
  "brain_list_delete",
  "brain_append_event",
  "brain_query_events",
  "brain_get_event",
  "brain_delete_events",
  "task_list",
  "task_get",
  "task_watch",
  "task_unwatch",
  "task_board_watch",
  "task_board_unwatch",
  "task_create",
  "task_update",
  "task_column_update",
  "task_goal_add",
  "task_goal_update",
  "task_comment",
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
]);

type AgentCapabilityType = "agent" | "job";
const TOOL_SETS: Record<AgentCapabilityType, Set<string>> = {
  agent: AGENT_TOOLS,
  job: JOB_TOOLS,
};

export type NotifyInput = {
  message: string;
  title?: string;
  level?: "info" | "success" | "warning" | "error";
  respectFocus?: boolean;
  /** Send to Slack even while the user is in Dispatch. */
  urgent?: boolean;
  /** Answer in the Slack thread this message (a Slack-origin post) came from. */
  replyTo?: string;
  /** Absolute paths of png/jpg/gif files to show inline in Slack. */
  images?: string[];
  /**
   * Create a Dispatch form (as post({ form }) would) and send its interactive
   * Slack alert now instead of waiting on presence.
   */
  form?: Omit<BlockFormData, "parentHandled" | "parentRequestConversation">;
};

export type NotifyResult = {
  /** True only when Slack accepted the message. */
  sent: boolean;
  /** Not sent to Slack because the user is in Dispatch (shown there, or already viewing). */
  inApp?: boolean;
  reason?: string;
  /** Something about a sent message the agent should know (e.g. images skipped). */
  note?: string;
  /** notify with a form: the durable Dispatch form block that was created. */
  form?: { id: string; streamId: string; threadId: string | null };
  /** notify with a form: what became of its Slack alert. */
  delivery?: "sent" | "retrying" | "unknown" | "not_sent";
};

/** The ephemeral SSE member every tool invocation publishes. */
export type ToolInvokedEvent = {
  type: "agent.tool_invoked";
  agentId: string;
  tool: string;
  at: string;
};

export type McpRequestContext = UsageCallbacks & {
  scheduledMessages?: ScheduledMessageService;
  agent: McpAgent | null;
  repoRoot: string | null;
  discoverRepoTools?: () => Promise<RepoToolDefinition[]>;
  toolsRoot?: string;
  brainRepoRoot?: string | null;
  worktreeRoot: string | null;
  /** Current workspace when it can identify a project on the controller. */
  taskWorkspaceKey?: string | null;
  /** Persona authoring through the caller's checkout on its runner. */
  personaFiles?: PersonaFiles;
  personaWrites?: boolean;
  /**
   * Publishes `agent.tool_invoked` for every tool call on this server
   * (dynamic repo tools included). Optional so
   * unit tests can omit it.
   */
  publishUiEvent?: (event: ToolInvokedEvent) => void;
  /** Managed previews: open_preview / close_preview. */
  previews?: Pick<PreviewService, "open" | "closeForAgent">;
  /** The stream: post / update / react. */
  chat?: Pick<
    StreamService,
    | "post"
    | "update"
    | "getReview"
    | "addReaction"
    | "removeReaction"
    | "shareMessage"
    | "getMessage"
    | "getThread"
    | "getConversationContext"
    | "requestSecret"
    | "deleteSecret"
  >;
  sendNotify?: (agentId: string, input: NotifyInput) => Promise<NotifyResult>;
  issueLoginLink?: () => string | Promise<string>;
  renameSession?: (
    agentId: string,
    name: string
  ) => Promise<{ id: string; name: string }>;
  setWorkspace?: AgentLifecycleContext["setWorkspace"];
  shareFile?: (agentId: string, opts: ShareFileInput) => Promise<FileResult>;
  listFiles?: (
    agentId: string,
    opts: { source?: string; ownerAgentId?: string }
  ) => Promise<ListedFileItem[]>;
  deleteFile?: (agentId: string, fileName: string) => Promise<void>;
  launchOwnerReviews?: (
    agentId: string,
    opts: {
      context: string;
      agentType?: LaunchPersonaAgentType;
      model?: string;
      dryRun?: boolean;
      personas?: string[];
      base?: string;
    }
  ) => Promise<import("../../personas/codeowners.js").OwnerReviewResult>;
  listSessionPersonas?: boolean;
  listPersonas?: (agentCwd: string) => Promise<
    | Array<{ slug: string; name: string; description: string }>
    | {
        personas: Array<{
          slug: string;
          name: string;
          description: string;
          type?: "task" | "review";
        }>;
        warnings: string[];
      }
  >;
  listPersonalities?: () => Promise<{
    personalities: Array<{
      id: string;
      name: string;
      prompt: string;
      createdAt: string;
      updatedAt: string;
    }>;
    activeId: string | null;
  }>;
  createPersonality?: (input: { name: string; prompt: string }) => Promise<{
    id: string;
    name: string;
    prompt: string;
    createdAt: string;
    updatedAt: string;
  }>;
  updatePersonality?: (
    id: string,
    input: { name?: string; prompt?: string }
  ) => Promise<{
    id: string;
    name: string;
    prompt: string;
    createdAt: string;
    updatedAt: string;
  }>;
  deletePersonality?: (id: string) => Promise<void>;
  setActivePersonality?: (id: string) => Promise<void>;
  clearActivePersonality?: () => Promise<void>;
  listLaunchRunners?: () => Promise<unknown>;
  listLaunchProjects?: () => Promise<unknown>;
  launchAgent?: (
    agentId: string,
    input: {
      name: string;
      prompt: string;
      type?: string;
      useWorktree?: boolean;
      createNewBranch?: boolean;
      baseBranch?: string;
      worktreeBranch?: string;
      fullAccess?: boolean;
      agentArgs?: string;
      templateId?: string;
      templateArgs?: Record<string, string>;
      cwd?: string;
      projectId?: string;
      runner?: string;
      child?: boolean;
    }
  ) => Promise<{ agentId: string; name: string; note?: string }>;
  archiveAgent?: (
    agentId: string,
    input: {
      agentId: string;
      cleanupWorktree?: "auto" | "keep" | "force";
      whenResponseFinished?: () => Promise<void>;
    }
  ) => Promise<{ agentId: string; name: string; archiving: true }>;
  /**
   * Resolves once this request's response has been written. Only the archive
   * tool uses it — it must not stop the caller's own session before the caller
   * has read the result.
   */
  whenResponseFinished?: () => Promise<void>;
  readPullRequestRisk?: RiskReader;
  listAgentsForAgent?: (
    agentId: string,
    senderRepoRoot: string | null
  ) => Promise<AgentListing[]>;
  getFeedbackSummary?: (params: {
    start: Date;
    end: Date;
    project?: string;
    groupBy: "persona" | "severity" | "directory";
  }) => Promise<Record<string, unknown>>;
  jobTools?: JobTools;
  crudTools?: CrudToolCallbacks;
  toolScope?: "agent" | "job";
  brainStore?: BrainStore;
  publishBrainChanged?: (repoRoot: string) => void;
  taskService?: TaskService;
};

export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody: unknown,
  context: McpRequestContext
): Promise<void> {
  const requestWork = new Set<Promise<unknown>>();
  let server: McpServer;
  try {
    server = await createDispatchMcpServer(context, requestWork);
  } catch (error) {
    if (!(error instanceof RunnerCallError) || error.code !== "too_large")
      throw error;
    // Routes have already hijacked the response before catalog discovery.
    // Send the manifest diagnostic explicitly instead of leaving initialization open.
    const id =
      parsedBody &&
      typeof parsedBody === "object" &&
      "id" in parsedBody &&
      (typeof parsedBody.id === "string" || typeof parsedBody.id === "number")
        ? parsedBody.id
        : null;
    res.writeHead(413, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: error.message,
          data: { code: error.code },
        },
      })
    );
    return;
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  res.once("close", () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  try {
    await transport.handleRequest(req, res, parsedBody);
  } finally {
    // The SDK dispatches callbacks without awaiting them. A closed transport
    // is not settlement: tools may still be writing after the client leaves.
    while (requestWork.size) await Promise.allSettled([...requestWork]);
  }
}

/** Web-standard entry for runner upcalls; it never fabricates a Node HTTP request. */
export async function handleWebMcpRequest(
  request: Request,
  parsedBody: unknown,
  context: McpRequestContext,
  responseFinished: Promise<void>
): Promise<Response> {
  const requestWork = new Set<Promise<unknown>>();
  let server: McpServer;
  try {
    server = await createDispatchMcpServer(context, requestWork);
  } catch (error) {
    if (!(error instanceof RunnerCallError) || error.code !== "too_large")
      throw error;
    const id =
      parsedBody &&
      typeof parsedBody === "object" &&
      "id" in parsedBody &&
      (typeof parsedBody.id === "string" || typeof parsedBody.id === "number")
        ? parsedBody.id
        : null;
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: error.message,
          data: { code: error.code },
        },
      },
      { status: 413 }
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  const close = () => {
    void transport.close();
    void server.close();
  };
  request.signal.addEventListener("abort", close, { once: true });
  await server.connect(transport);
  if (request.signal.aborted) close();
  void responseFinished
    .then(async () => {
      request.signal.removeEventListener("abort", close);
      close();
      // Lost delivery does not cancel already-admitted tool work.
      while (requestWork.size) await Promise.allSettled([...requestWork]);
    })
    .catch(() => {});
  try {
    return await transport.handleRequest(request, { parsedBody });
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * Wrap `registerTool` once so every tool this server ends up with — static
 * registrations and the dynamic repo tools alike — announces its invocation
 * before running. The publish is fenced: a broken listener must never turn
 * into a tool error.
 */
function instrumentToolInvocations(
  server: McpServer,
  agentId: string | undefined,
  publish: ((event: ToolInvokedEvent) => void) | undefined
): void {
  type AnyRegister = (
    name: string,
    config: unknown,
    callback: (...args: unknown[]) => unknown
  ) => unknown;
  const original = server.registerTool.bind(server) as unknown as AnyRegister;
  const instrumented: AnyRegister = (name, config, callback) =>
    original(name, config, (...args) => {
      if (agentId && publish) {
        try {
          publish({
            type: "agent.tool_invoked",
            agentId,
            tool: name,
            at: new Date().toISOString(),
          });
        } catch {
          // Presence is best-effort; the tool call itself must proceed.
        }
      }
      return callback(...args);
    });
  (server as unknown as { registerTool: AnyRegister }).registerTool =
    instrumented;
}

export async function createDispatchMcpServer(
  context: McpRequestContext,
  requestWork?: Set<Promise<unknown>>
): Promise<McpServer> {
  const server = new McpServer({
    name: "dispatch",
    version: "0.0.0",
  });
  if (requestWork) {
    // Wrap the public registration API before any tools are registered. Track
    // the entire dispatch (including async schema validation before the tool),
    // rather than only the callback, which the SDK may enter later.
    type RegisterHandler = (
      schema: unknown,
      handler: (...args: any[]) => any
    ) => void;
    const register = server.server.setRequestHandler.bind(
      server.server
    ) as RegisterHandler;
    server.server.setRequestHandler = ((schema, handler) =>
      register(schema, (...args) => {
        const work = Promise.resolve().then(() => handler(args[0], args[1]));
        requestWork.add(work);
        void work.then(
          () => requestWork.delete(work),
          () => requestWork.delete(work)
        );
        return work;
      })) as typeof server.server.setRequestHandler;
  }
  // Antigravity evicts the largest tools once the listing passes its tool
  // budget; it gets the compact listing, everything else the full one.
  if (usesCompactToolList(context.agent?.type)) serveCompactToolList(server);
  instrumentToolInvocations(server, context.agent?.id, context.publishUiEvent);
  const defaultCwd = context.agent?.cwd ?? undefined;
  const agentType: AgentCapabilityType = context.jobTools ? "job" : "agent";
  const allowed = new Set(TOOL_SETS[agentType]);

  // ── Agent browser login link ─────────────────────────────────────
  registerPullRequestRiskTool(server, allowed, context.readPullRequestRisk);
  registerLoginLinkTools(server, allowed, {
    issueLoginLink: context.issueLoginLink,
  });

  // ── Agent lifecycle tools (rename, notify, list_files) ──
  if (context.agent) {
    registerAgentLifecycleTools(server, allowed, {
      agentId: context.agent.id,
      renameSession: context.renameSession,
      setWorkspace: context.setWorkspace,
      sendNotify: context.sendNotify,
      listFiles: context.listFiles,
      deleteFile: context.deleteFile,
    });
  }

  // ── Personalities ────────────────────────────────────────────────
  registerPersonalityTools(server, allowed, {
    listPersonalities: context.listPersonalities,
    createPersonality: context.createPersonality,
    updatePersonality: context.updatePersonality,
    deletePersonality: context.deletePersonality,
    setActivePersonality: context.setActivePersonality,
    clearActivePersonality: context.clearActivePersonality,
  });

  // ── Persona tools (list, templates, authoring) ─────────────────────
  if (context.agent) {
    registerPersonaInteractionTools(server, allowed, {
      agentId: context.agent.id,
      parentAgentId: context.agent.parentAgentId,
      worktreeRoot: context.worktreeRoot,
      repoRoot: context.repoRoot,
      personaFiles: context.personaFiles,
      personaWrites: context.personaWrites,
      listPersonas: context.listPersonas,
      listSessionPersonas: context.listSessionPersonas,
      launchOwnerReviews: context.launchOwnerReviews,
    });
  }

  // ── Inter-agent messaging tools ───────────────────────────────────
  if (context.agent) {
    registerMessagingTools(server, allowed, {
      agentId: context.agent.id,
      repoRoot: context.repoRoot,
      // Job agents get list_agents via registerJobTools
      listAgentsForAgent: context.jobTools
        ? undefined
        : context.listAgentsForAgent,
    });
  }

  // ── Agent launch tools ───────────────────────────────────────────
  if (context.agent) {
    registerAgentLaunchTools(server, allowed, {
      agentId: context.agent.id,
      launchAgent: context.launchAgent,
      listLaunchRunners: context.listLaunchRunners,
      listLaunchProjects: context.listLaunchProjects,
    });
  }

  // ── Agent archive tools ───────────────────────────────────────────
  if (context.agent) {
    registerAgentArchiveTools(server, allowed, {
      agentId: context.agent.id,
      archiveAgent: context.archiveAgent,
      whenResponseFinished: context.whenResponseFinished,
    });
  }

  // ── Stream tools: post / update / react ──
  if (context.agent) {
    if (context.scheduledMessages)
      registerScheduledMessageTools(
        server,
        allowed,
        context.agent.id,
        context.scheduledMessages
      );
    registerStreamTools(server, allowed, {
      agentId: context.agent.id,
      streams: context.chat,
    });
    registerPreviewTools(server, allowed, {
      agentId: context.agent.id,
      previews: context.previews,
    });
  }

  // ── Brain tools (shared memory for agents) ────────────────────────
  const brainRepoRoot =
    context.brainRepoRoot === undefined
      ? context.repoRoot
      : context.brainRepoRoot;
  if (context.agent && brainRepoRoot && context.brainStore) {
    registerBrainTools(server, allowed, {
      repoRoot: brainRepoRoot,
      agentId: context.agent.id,
      store: context.brainStore,
      publishBrainChanged: context.publishBrainChanged
        ? () => context.publishBrainChanged!(brainRepoRoot)
        : undefined,
    });
  }

  // ── Task tools (the project board) ────────────────────────────────
  if (context.agent && context.taskService) {
    const agent = context.agent;
    const taskService = context.taskService;
    registerTaskTools(server, allowed, {
      caller: {
        kind: "agent",
        agentId: agent.id,
        fullAccess: agent.fullAccess === true,
      },
      resolveProject: () =>
        taskService.projectForAgent(
          // The routes set the agent's cwd to its current workspace.
          taskScopeInput(
            agent.projectId,
            context.taskWorkspaceKey === undefined
              ? agent.cwd
              : context.taskWorkspaceKey,
            context.repoRoot
          )
        ),
      service: taskService,
    });
  }

  if (context.agent)
    registerUsageTools(server, allowed, context, context.agent.id);

  // ── Summary / analytics tools (available to both agents and jobs) ──
  registerAnalyticsTools(server, allowed, {
    getFeedbackSummary:
      context.getFeedbackSummary ?? context.jobTools?.getFeedbackSummary,
  });

  // ── Job & template CRUD tools ─────────────────────────────────────
  if (context.crudTools) {
    registerCrudTools(server, allowed, {
      defaultCwd,
      callbacks: context.crudTools,
    });
  }

  // ── Job tools ──────────────────────────────────────────────────────
  if (allowed.has("job_complete") && context.agent && context.jobTools) {
    registerJobTools(server, context.agent.id, context.jobTools);
  }

  const toolsRoot =
    context.toolsRoot ?? context.worktreeRoot ?? context.repoRoot;
  if (context.agent && toolsRoot && context.discoverRepoTools) {
    const allRepoTools = await context.discoverRepoTools();
    const scope = context.toolScope ?? "agent";
    const repoTools = allRepoTools.filter(
      (tool) => !tool.scope || tool.scope.includes(scope)
    );
    for (const tool of repoTools) {
      const inputSchema = buildParamSchema(tool.params);
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema,
        },
        async (args, { signal }) => {
          try {
            const result = await tool.run({
              agentId: context.agent!.id,
              repoRoot: toolsRoot,
              params: args as Record<string, unknown>,
              signal,
            });
            // `message` is the command's stdout, which is already the text
            // content — carrying it in the structured payload too sent every
            // repo tool's output twice. Drop it, along with the agent id and
            // repo root the caller supplied in the first place.
            const {
              message,
              agentId: _agentId,
              repoRoot: _repoRoot,
              ...data
            } = result;
            return {
              content: [{ type: "text", text: message }],
              structuredContent: data,
            };
          } catch (error) {
            return toToolError(error);
          }
        }
      );
    }
  }

  return server;
}

function buildParamSchema(params?: RepoToolParam[]): Record<string, z.ZodType> {
  const schema: Record<string, z.ZodType> = {};
  if (!params) return schema;
  for (const param of params) {
    if (param.type === "boolean") {
      schema[param.name] = z.boolean().optional().describe(param.description);
    } else {
      schema[param.name] = z.string().optional().describe(param.description);
    }
  }
  return schema;
}
