import { supportsDirectory } from "../../runners/host.js";
import { requestedRunnerPlacement } from "../../runners/host.js";
import { admitLaunch } from "../../agents/launch-admission.js";

import { isCheckoutStateId } from "@dispatch/runner-protocol";
import { TaskError } from "../../tasks/service.js";
import { validateAgentEffort } from "../../shared/agent-effort.js";
import { validateAgentSpeed } from "../../shared/agent-speed.js";
import type { AgentSpeed, Effort } from "@dispatch/shared";
import path from "node:path";

import type { FastifyInstance } from "fastify";
import type { AgentIdentityRecord } from "@dispatch/shared";

import {
  AGENT_TYPES,
  type AgentType,
  getEnabledAgentTypes,
} from "../../agent-type-settings.js";
import { getWorktreeLocation } from "../../worktree-location-settings.js";
import {
  type CreateAgentBody,
  type StartupFileUpload,
  validateStartupLinks,
  parseCreateAgentRequest,
  parseOptionalBooleanField,
  parseOptionalStringArrayField,
} from "../agent-startup.js";
import { errorMessage } from "../../shared/lib/error-message.js";
import {
  AGENT_INITIAL_PROMPT_MAX_CHARS,
  CODEX_FULL_ACCESS_ARG,
  CLAUDE_FULL_ACCESS_ARG,
  type AgentRouteDeps,
} from "./shared.js";
import {
  modelScopeFor,
  validateAgentModelChoice,
} from "../../shared/agent-models.js";
import {
  agentIconPath,
  iconTarget,
  readAgentIcon,
} from "../../agents/checkout-icon.js";
import { sessionRunner } from "../../agents/checkout-runner.js";

export async function registerAgentCrudRoutes(
  app: FastifyInstance,
  deps: AgentRouteDeps
): Promise<void> {
  app.patch<{ Params: { id: string }; Body: { projectId: unknown } }>(
    "/api/v1/agents/:id/project",
    async (request, reply) => {
      const id = request.body?.projectId;
      if (id !== null && (typeof id !== "string" || !id))
        return reply.code(400).send({ error: "Invalid project." });
      try {
        return {
          agent: deps.projectAgentForClient(
            await deps.agentManager.setProject(
              request.params.id,
              id as string | null
            )
          ),
        };
      } catch (error) {
        return deps.handleAgentError(reply, error);
      }
    }
  );
  app.get("/api/v1/agents", async () => {
    const agents = await deps.agentManager.listAgents();
    return { agents: agents.map(deps.projectAgentForClient) };
  });

  // One historical identity. Compute the seat against archived lineage too,
  // without transferring the rest of the tree to the browser.
  app.get("/api/v1/agents/:id/identity", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await deps.pool.query<AgentIdentityRecord>(
      `
      WITH RECURSIVE ancestors AS (
        SELECT id, parent_agent_id FROM agents WHERE id = $1
        UNION
        SELECT a.id, a.parent_agent_id FROM agents a
        JOIN ancestors child ON a.id = child.parent_agent_id
      ), root AS (
        SELECT id FROM ancestors
        WHERE parent_agent_id IS NULL OR NOT EXISTS (SELECT 1 FROM agents p WHERE p.id = ancestors.parent_agent_id)
        ORDER BY id LIMIT 1
      ), lineage AS (
        SELECT a.id, a.parent_agent_id, a.created_at FROM agents a
        WHERE a.id = (SELECT id FROM root)
        UNION
        SELECT a.id, a.parent_agent_id, a.created_at FROM agents a
        JOIN lineage parent ON a.parent_agent_id = parent.id
      ), seats AS (
        SELECT id, row_number() OVER (ORDER BY (id <> (SELECT id FROM root)), created_at, id)::int AS seat
        FROM lineage
      )
      SELECT a.id, a.name, a.type, a.model, a.persona,
             a.project_id AS "projectId", (a.deleted_at IS NOT NULL) AS archived,
             a.parent_agent_id AS "parentAgentId", a.created_at AS "createdAt", seats.seat,
             (SELECT id FROM root) AS "rootId"
      FROM agents a LEFT JOIN seats ON seats.id = a.id WHERE a.id = $1
    `,
      [id]
    );
    if (!result.rows[0])
      return reply.code(404).send({ error: "Agent not found." });
    return { agent: result.rows[0] };
  });

  app.get("/api/v1/agents/git-context", async (request) => {
    const query = request.query as { ids?: unknown };
    const ids =
      typeof query.ids === "string"
        ? query.ids
            .split(",")
            .map((id) => id.trim())
            .filter((id) => id.length > 0)
        : [];

    const idFilter = ids.length > 0 ? new Set(ids) : null;
    const agents = await deps.agentManager.listAgents();
    const targets = idFilter
      ? agents.filter((agent) => idFilter.has(agent.id))
      : agents;

    return {
      contexts: targets.map((agent) => ({
        id: agent.id,
        gitContext: agent.gitContext,
      })),
    };
  });

  app.get("/api/v1/agents/:id", async (request, reply) => {
    const params = request.params as { id?: string };
    const id = params.id ?? "";
    const agent = await deps.agentManager.getAgent(id);

    if (!agent) {
      return reply.code(404).send({ error: "Agent not found." });
    }
    return {
      agent: deps.projectAgentForClient(agent),
      session: deps.agentManager.getSessionIdentity(id),
    };
  });

  app.get("/api/v1/agents/:id/repo-icon", async (request, reply) => {
    const ALLOWED_ICON_EXTENSIONS = new Set([".svg", ".png", ".ico"]);

    const params = request.params as { id?: string };
    const id = params.id ?? "";
    const agent = await deps.agentManager.getAgent(id);
    if (!agent) {
      return reply.code(404).send({ error: "Agent not found." });
    }

    const runners = deps.agentManager.checkoutReadRunners();
    const runner = sessionRunner(runners, agent);
    const target = iconTarget(agent);
    const iconRelPath = await agentIconPath(deps.pool, runners, agent);
    if (!iconRelPath) {
      return reply.code(404).send({ error: "No repo icon." });
    }

    const ext = path.extname(iconRelPath).toLowerCase();
    if (!ALLOWED_ICON_EXTENSIONS.has(ext)) {
      return reply.code(400).send({ error: "Invalid icon extension." });
    }

    if (
      path.isAbsolute(iconRelPath) ||
      iconRelPath.split(/[\\/]/).includes("..")
    ) {
      return reply.code(400).send({ error: "Invalid icon path." });
    }

    const bytes = await readAgentIcon(runner, target, iconRelPath);
    if (bytes === "outside") {
      return reply.code(400).send({ error: "Invalid icon path." });
    }
    if (bytes === "unreadable") {
      return reply.code(404).send({ error: "Icon file not readable." });
    }
    if (!bytes) {
      return reply.code(404).send({ error: "Icon file not found." });
    }

    const contentType =
      ext === ".svg"
        ? "image/svg+xml"
        : ext === ".png"
          ? "image/png"
          : "image/x-icon";

    return reply
      .type(contentType)
      .header("Cache-Control", "private, max-age=30")
      .header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'"
      )
      .header("X-Content-Type-Options", "nosniff")
      .send(bytes);
  });

  app.post("/api/v1/agents", async (request, reply) => {
    let parsedRequest: {
      body: CreateAgentBody;
      startupFiles: StartupFileUpload[];
      isMultipart: boolean;
    };
    try {
      parsedRequest = await parseCreateAgentRequest(request);
    } catch (error) {
      return reply.code(400).send({
        error: errorMessage(error),
      });
    }
    const { body, startupFiles } = parsedRequest;
    if (
      body.projectId !== undefined &&
      (typeof body.projectId !== "string" || !body.projectId)
    )
      return reply.code(400).send({ error: "Invalid project." });
    let requestedPlacement;
    try {
      requestedPlacement = requestedRunnerPlacement(body);
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
    const projectTarget =
      requestedPlacement &&
      !supportsDirectory(
        requestedPlacement,
        deps.agentManager.checkoutReadRunners()
      );
    if (projectTarget) {
      if (body.cwd)
        return reply
          .code(400)
          .send({ error: "Choose a project or a folder, not both." });
      body.cwd = "";
    }
    // Created for a task: briefed on it in its prompt, placed in its
    // project unless a location was chosen, and assigned once it exists.
    let taskBriefing: Awaited<
      ReturnType<NonNullable<typeof deps.tasks>["briefingFor"]>
    > | null = null;
    if (body.taskId !== undefined) {
      if (typeof body.taskId !== "string" || !body.taskId)
        return reply.code(400).send({ error: "Invalid taskId." });
      if (!deps.tasks)
        return reply.code(400).send({ error: "Tasks are not available." });
      try {
        taskBriefing = await deps.tasks.briefingFor(body.taskId);
      } catch (error) {
        if (error instanceof TaskError)
          return reply
            .code(error.status)
            .send({ error: error.message, code: error.code });
        return reply.code(400).send({ error: errorMessage(error) });
      }
    }
    const admission = admitLaunch({
      phase: "api",
      caller: taskBriefing ? "task" : "createAgent",
      projectTarget: Boolean(projectTarget),
      cwd: body.cwd,
      projectId:
        typeof body.projectId === "string" ? body.projectId : undefined,
      taskProjectId: taskBriefing?.projectId,
    });
    if (!admission.ok)
      return reply
        .code(admission.statusCode)
        .send({ error: admission.message });
    if (
      projectTarget &&
      !admission.projectId &&
      !(typeof body.parentAgentId === "string" && body.parentAgentId)
    )
      return reply
        .code(400)
        .send({ error: "Choose a project to launch on this runner." });
    body.projectId = admission.projectId;

    let repository: unknown;
    let parsedAgentArgs: string[] | undefined;
    let startupLinks: string[] | undefined;
    let fullAccess: boolean | undefined;
    let useWorktree: boolean | undefined;
    let createNewBranch: boolean | undefined;

    try {
      repository =
        parsedRequest.isMultipart && typeof body.repository === "string"
          ? JSON.parse(body.repository)
          : body.repository;
      parsedAgentArgs = parseOptionalStringArrayField(
        body.agentArgs ?? body.codexArgs,
        "agentArgs",
        parsedRequest.isMultipart
      );
      startupLinks = parseOptionalStringArrayField(
        body.startupLinks,
        "startupLinks",
        parsedRequest.isMultipart
      );
      fullAccess = parseOptionalBooleanField(
        body.fullAccess,
        "fullAccess",
        parsedRequest.isMultipart
      );
      useWorktree = parseOptionalBooleanField(
        body.useWorktree,
        "useWorktree",
        parsedRequest.isMultipart
      );
      createNewBranch = parseOptionalBooleanField(
        body.createNewBranch,
        "createNewBranch",
        parsedRequest.isMultipart
      );
    } catch (error) {
      return reply.code(400).send({
        error: errorMessage(error),
      });
    }

    if (
      body.type !== undefined &&
      !AGENT_TYPES.includes(body.type as AgentType)
    ) {
      return reply.code(400).send({
        error: `type must be ${AGENT_TYPES.join(", ")} when provided.`,
      });
    }

    // The MCP launch tool calls this field agentType; here it is type. An
    // engine named under the wrong key would otherwise be ignored and the
    // agent quietly launched as the default engine.
    if (body.agentType !== undefined) {
      return reply.code(400).send({
        error: "Name the engine with type, not agentType.",
      });
    }

    if (body.model !== undefined && typeof body.model !== "string") {
      return reply
        .code(400)
        .send({ error: "model must be a string when provided." });
    }

    if (
      body.worktreeBranch !== undefined &&
      typeof body.worktreeBranch !== "string"
    ) {
      return reply
        .code(400)
        .send({ error: "worktreeBranch must be a string when provided." });
    }

    if (body.baseBranch !== undefined && typeof body.baseBranch !== "string") {
      return reply
        .code(400)
        .send({ error: "baseBranch must be a string when provided." });
    }
    if (
      body.pullRequest !== undefined &&
      typeof body.pullRequest !== "string"
    ) {
      return reply
        .code(400)
        .send({ error: "pullRequest must be a string when provided." });
    }

    if (
      body.initialPrompt !== undefined &&
      typeof body.initialPrompt !== "string"
    ) {
      return reply
        .code(400)
        .send({ error: "initialPrompt must be a string when provided." });
    }

    if (
      typeof body.initialPrompt === "string" &&
      body.initialPrompt.trim().length > AGENT_INITIAL_PROMPT_MAX_CHARS
    ) {
      return reply.code(400).send({
        error: `initialPrompt must be at most ${AGENT_INITIAL_PROMPT_MAX_CHARS} characters when provided.`,
      });
    }

    const agentType: AgentType =
      body.type && AGENT_TYPES.includes(body.type as AgentType)
        ? (body.type as AgentType)
        : "claude";
    const enabledAgentTypes = await getEnabledAgentTypes(deps.pool);
    if (!enabledAgentTypes.includes(agentType)) {
      return reply
        .code(400)
        .send({ error: `${agentType} agents are disabled in settings.` });
    }

    let model: string | undefined;
    let effort: Effort | null;
    let speed: Exclude<AgentSpeed, "standard"> | null;
    try {
      const scope = await modelScopeFor(requestedPlacement, agentType, {
        model: typeof body.model === "string" ? body.model : undefined,
        effort: body.effort,
      });
      model = validateAgentModelChoice(
        agentType,
        typeof body.model === "string" ? body.model : undefined,
        undefined,
        scope
      );
      effort = validateAgentEffort(agentType, body.effort, model, scope);
      speed = validateAgentSpeed(agentType, body.speed);
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
    const fullAccessArg =
      agentType === "claude"
        ? CLAUDE_FULL_ACCESS_ARG
        : agentType === "codex"
          ? CODEX_FULL_ACCESS_ARG
          : null;
    const resolvedAgentArgs =
      fullAccess === true && fullAccessArg
        ? Array.from(new Set([...(parsedAgentArgs ?? []), fullAccessArg]))
        : parsedAgentArgs;

    let links: string[];
    try {
      links = validateStartupLinks(startupLinks ?? []);
    } catch (error) {
      return reply.code(400).send({
        error: errorMessage(error),
      });
    }

    const typedPrompt =
      typeof body.initialPrompt === "string"
        ? body.initialPrompt.trim() || undefined
        : undefined;
    const initialPrompt = taskBriefing
      ? [typedPrompt, taskBriefing.text].filter(Boolean).join("\n\n")
      : typedPrompt;

    try {
      const worktreeLocation = await getWorktreeLocation(deps.pool);

      const releaseTask =
        taskBriefing && typeof body.taskId === "string"
          ? await deps.tasks!.reserveAgentCreation?.(body.taskId)
          : undefined;
      try {
        const agent = await deps.agentManager.createAgent(
          {
            name:
              (typeof body.name === "string" && body.name.trim()) ||
              taskBriefing?.name ||
              undefined,
            type: agentType,
            placement: requestedPlacement,
            cwd: typeof body.cwd === "string" ? body.cwd : "",
            projectId:
              typeof body.projectId === "string" ? body.projectId : undefined,
            repository,
            agentArgs: resolvedAgentArgs,
            model,
            effort,
            speed,
            fullAccess: fullAccess === true,
            useWorktree,
            createNewBranch,
            worktreeBranch:
              typeof body.worktreeBranch === "string"
                ? body.worktreeBranch
                : undefined,
            baseBranch:
              typeof body.baseBranch === "string" ? body.baseBranch : undefined,
            pullRequest:
              typeof body.pullRequest === "string"
                ? body.pullRequest
                : undefined,
            worktreeLocation,
            persona:
              typeof body.persona === "string" ? body.persona : undefined,
            parentAgentId:
              typeof body.parentAgentId === "string"
                ? body.parentAgentId
                : undefined,
            personaContext:
              typeof body.personaContext === "string"
                ? body.personaContext
                : undefined,
            initialPrompt,
            launchContext: {
              prompt: initialPrompt,
              links,
            },
            initialFiles: startupFiles,
            startupReferences: taskBriefing?.references,
          },
          {
            detachLaunch: !taskBriefing,
            // The task owns the agent before its engine can discover tools
            // or run a turn, so its first task_comment finds it a member.
            ...(taskBriefing && typeof body.taskId === "string"
              ? {
                  beforeLaunch: (agentId: string) =>
                    deps.tasks!.assignCreated(body.taskId as string, agentId),
                }
              : {}),
          }
        );
        deps.publishUiEvent({
          type: "agent.upsert",
          agent: deps.projectAgentForClient(agent),
        });
        return reply
          .code(201)
          .send({ agent: deps.projectAgentForClient(agent) });
      } finally {
        releaseTask?.();
      }
    } catch (error) {
      if (error instanceof TaskError)
        return reply
          .code(error.status)
          .send({ error: error.message, code: error.code });
      return deps.handleAgentError(reply, error);
    }
  });

  app.delete("/api/v1/agents/:id", async (request, reply) => {
    const params = request.params as { id?: unknown };
    const query = request.query as {
      cleanupWorktree?: unknown;
      checkoutState?: unknown;
    };

    if (typeof params.id !== "string") {
      return reply.code(400).send({ error: "Missing agent id." });
    }

    const validCleanupModes = ["auto", "keep", "force"] as const;
    type CleanupMode = (typeof validCleanupModes)[number];
    const cleanupWorktree: CleanupMode =
      typeof query.cleanupWorktree === "string" &&
      (validCleanupModes as readonly string[]).includes(query.cleanupWorktree)
        ? (query.cleanupWorktree as CleanupMode)
        : "auto";

    if (
      query.checkoutState !== undefined &&
      !isCheckoutStateId(query.checkoutState)
    )
      return reply.code(400).send({ error: "Invalid checkout state." });

    try {
      const agent = await deps.agentManager.beginArchive(
        params.id,
        cleanupWorktree
      );
      deps.publishUiEvent({
        type: "agent.upsert",
        agent: deps.projectAgentForClient(agent),
      });

      const agentId = params.id;
      const archivePromise = deps.agentManager.executeArchive(agentId, {
        onPhaseChange: (updated) => {
          deps.publishUiEvent({
            type: "agent.upsert",
            agent: deps.projectAgentForClient(updated),
          });
        },
        onComplete: (deletedIds) => {
          deps.onArchivedAgentsDeleted(deletedIds);
        },
        onError: (error) => {
          deps.onArchiveError(agentId, error);
        },
      });
      deps.trackArchivePromise(agentId, archivePromise);

      return reply.code(202).send({ status: "archiving" });
    } catch (error) {
      return deps.handleAgentError(reply, error);
    }
  });
}
