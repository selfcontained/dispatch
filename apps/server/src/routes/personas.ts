import { supportsDirectory } from "../runners/directory.js";
import type { Placement } from "@dispatch/runner-protocol/contract";
import { pathFromWire } from "@dispatch/runner-protocol/contract";
import { runnerDirectory } from "../runners/directory.js";
import { defaultRunnerPlacement } from "../runners/placement.js";
import type { Effort } from "@dispatch/shared";
import { validateAgentEffort } from "../shared/agent-effort.js";
import { listPersonas } from "../personas/resolve.js";
import {
  launchPersonaScope,
  personaCheckoutRoot,
  personaScopeFor,
} from "../personas/persona-scope.js";
import { requestedRunnerPlacement } from "../runners/saved-location.js";
import type { ProjectStore } from "../projects/store.js";
import { errorMessage } from "../shared/lib/error-message.js";
import type { FastifyInstance, FastifyReply } from "fastify";

import type { AgentManager } from "../agents/manager.js";
import { StreamServiceError, type StreamService } from "../chat/service.js";
import { CLI_AGENT_TYPES } from "../agent-type-settings.js";
import {
  modelScopeFor,
  validateAgentModelChoice,
} from "../shared/agent-models.js";
import { readSessionOwnerRules } from "../server/mcp-persona-handlers.js";
import { hasCodeowners } from "../personas/codeowners.js";

type PersonaRouteDeps = {
  agentManager: AgentManager;
  projects: Pick<ProjectStore, "get" | "getRepository">;
  /**
   * The request reaches the agent as a post in its stream: the agent
   * launches the persona itself, with its own briefing of the work.
   */
  streams: Pick<StreamService, "promptAgent">;
  handleAgentError: (reply: FastifyReply, error: unknown) => FastifyReply;
};

/**
 * What the agent is asked to do. The agent has the context a reviewer
 * needs (what changed, where to look, what to be careful about); a launch
 * made by the server with a generic note loses all of that.
 */
export function personaLaunchRequest(input: {
  personas: string[];
  /** Also route reviewers by .agents/owners.json and the changed files. */
  codeowners?: boolean;
  agentType: string;
  model?: string;
  effort?: Effort | null;
  note?: string;
}): string {
  const modelArgs = input.model ? [`model: "${input.model}"`] : [];
  if (input.effort) modelArgs.push(`effort: "${input.effort}"`);
  const lines = input.personas.map((persona) => {
    const args = [
      `persona: "${persona}"`,
      `type: "${input.agentType}"`,
      ...modelArgs,
    ];
    return `- launch_agent({ ${args.join(", ")}, prompt: <your briefing> })`;
  });
  if (input.codeowners) {
    // The owner tool names the runtime `agentType` where launch_agent says
    // `type`. Owner reviews receive their matched file scope.
    const args = [`agentType: "${input.agentType}"`, ...modelArgs];
    lines.unshift(
      `- launch_owner_reviews({ ${args.join(", ")}, context: <your briefing> }) — the code owners for your changed files, selected from .agents/owners.json`
    );
  }
  const subject = input.codeowners
    ? input.personas.length === 0
      ? "the code owners"
      : input.personas.length === 1
        ? `the code owners and the ${input.personas[0]} persona`
        : "the code owners and these personas"
    : input.personas.length === 1
      ? `the ${input.personas[0]} persona`
      : "these personas";
  return [
    `Please launch ${subject} on your current work:`,
    ...lines,
    // A hand-picked persona may also be an owner; neither tool knows about
    // the other's launches, so the agent has to keep them from overlapping.
    ...(input.codeowners && input.personas.length > 0
      ? [
          "Run launch_owner_reviews first and read its `launched` list; skip the launch_agent line for any persona it already launched (a persona in `failures` is still yours to launch).",
        ]
      : []),
    "Write the briefing yourself: the review target and purpose, the material that matters, what to scrutinize, and what is out of scope. For code-change reviews, include the relevant base branch so reviewers can inspect diffs locally. Each reviewer posts one review back to you; answer every finding under it, and its reviewer resolves it.",
    ...(input.note?.trim() ? ["", `From the user: ${input.note.trim()}`] : []),
  ].join("\n");
}

const MAX_LAUNCH_NOTE_LENGTH = 2000;

const PERSONA_SLUG_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

// Each selected persona becomes a child agent, so the request is bounded
// independently of the body limit; slugs are resolved against files on disk
// by the launcher, not here.
const MAX_LAUNCH_PERSONAS = 20;

const PERSONAS_REQUIRED_ERROR =
  "persona (string), personas (non-empty array of strings), or codeowners: true is required.";

async function resolveOptionalWorktreeRoot(
  cwd: string,
  manager: Pick<AgentManager, "checkoutReadRunners">,
  placement: Placement
): Promise<string | null> {
  try {
    return await personaCheckoutRoot(
      cwd,
      manager.checkoutReadRunners(),
      placement
    );
  } catch {
    return null;
  }
}

export async function registerPersonaRoutes(
  app: FastifyInstance,
  deps: PersonaRouteDeps
): Promise<void> {
  app.get("/api/v1/personas", async (request, reply) => {
    const query = request.query as {
      agentId?: unknown;
      cwd?: unknown;
      runner?: unknown;
      projectId?: unknown;
      type?: unknown;
    };
    const type = query.type === "task" ? "task" : "review";
    try {
      if (typeof query.agentId === "string") {
        const agent = await deps.agentManager.getAgent(query.agentId);
        if (!agent) return reply.code(404).send({ error: "Agent not found." });
        const [{ personas, warnings, refreshing, updatedAt }, owners] =
          await Promise.all([
            listPersonas(
              personaScopeFor({ manager: deps.agentManager, agent }),
              type
            ),
            // Difference from main (recorded, T35): main's access() also offers
            // owner reviews for an owners.json that is a directory or unreadable,
            // and answers 400 on other access errors; this reads the file.
            readSessionOwnerRules(deps.agentManager, agent).catch(() => null),
          ]);
        // Main's answer for the agent's workspace folder, field for field.
        return {
          personas,
          codeowners: owners !== null,
          refreshing,
          updatedAt,
          ...(warnings.length ? { warnings } : {}),
        };
      }
      const cwd = typeof query.cwd === "string" ? query.cwd : undefined;
      const projectId =
        typeof query.projectId === "string" ? query.projectId : undefined;
      if (cwd === undefined && !projectId)
        return reply
          .code(400)
          .send({ error: "cwd or projectId query parameter is required." });
      const project = projectId ? await deps.projects.get(projectId) : null;
      if (projectId && !project)
        return reply.code(404).send({ error: "Project not found." });
      const placement =
        requestedRunnerPlacement(query) ?? defaultRunnerPlacement();
      const worktreeRoot =
        cwd &&
        supportsDirectory(placement, deps.agentManager.checkoutReadRunners())
          ? await resolveOptionalWorktreeRoot(cwd, deps.agentManager, placement)
          : null;
      const { personas, warnings, refreshing, updatedAt } = await listPersonas(
        launchPersonaScope(deps.agentManager, {
          placement,
          cwd,
          projectRoot: project?.repoRoot ?? undefined,
          repository: projectId
            ? async () => (await deps.projects.getRepository(projectId))?.url
            : null,
          source: type === "task" ? "catalog" : "workspace",
        }),
        type
      );
      // Owner reviews read the map from the checkout being reviewed, so only
      // the worktree decides whether the option is offered.
      const codeowners = worktreeRoot
        ? await hasCodeowners({
            access: (file) =>
              runnerDirectory(deps.agentManager.checkoutReadRunners())
                .for(placement)
                .call("checkout.access", {
                  target: { path: pathFromWire(worktreeRoot) },
                  path: file,
                }),
          })
        : false;
      return {
        personas,
        codeowners,
        refreshing,
        updatedAt,
        ...(warnings.length ? { warnings } : {}),
      };
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });

  app.post("/api/v1/agents/:id/launch-persona", async (request, reply) => {
    const params = request.params as { id?: string };
    const body = request.body as {
      persona?: unknown;
      personas?: unknown;
      codeowners?: unknown;
      agentType?: unknown;
      model?: unknown;
      effort?: unknown;
      note?: unknown;
    } | null;
    const agentId = params.id ?? "";

    if (!body) {
      return reply.code(400).send({ error: PERSONAS_REQUIRED_ERROR });
    }
    if (body.personas !== undefined && !Array.isArray(body.personas)) {
      return reply.code(400).send({ error: PERSONAS_REQUIRED_ERROR });
    }
    if (body.codeowners !== undefined && typeof body.codeowners !== "boolean") {
      return reply
        .code(400)
        .send({ error: "codeowners must be a boolean when provided." });
    }
    const codeowners = body.codeowners === true;

    // `persona` is the pre-multi-select field. Deprecated: it only covers a
    // browser tab still running an older bundle; remove after 0.33.
    const rawPersonas: unknown[] =
      body.personas ?? (body.persona !== undefined ? [body.persona] : []);
    if (
      (rawPersonas.length === 0 && !codeowners) ||
      rawPersonas.some(
        (entry) => typeof entry !== "string" || entry.trim().length === 0
      )
    ) {
      return reply.code(400).send({ error: PERSONAS_REQUIRED_ERROR });
    }
    const personas = Array.from(
      new Set((rawPersonas as string[]).map((entry) => entry.trim()))
    );
    if (personas.length > MAX_LAUNCH_PERSONAS) {
      return reply.code(400).send({
        error: `personas must contain at most ${MAX_LAUNCH_PERSONAS} unique slugs.`,
      });
    }
    if (personas.some((persona) => !PERSONA_SLUG_PATTERN.test(persona))) {
      return reply.code(400).send({
        error:
          "persona must be a slug containing only letters, digits, underscore, or hyphen.",
      });
    }
    if (
      typeof body.agentType !== "string" ||
      !CLI_AGENT_TYPES.includes(
        body.agentType as (typeof CLI_AGENT_TYPES)[number]
      )
    ) {
      return reply.code(400).send({
        error: `agentType must be one of: ${CLI_AGENT_TYPES.join(", ")}`,
      });
    }
    if (
      body.model !== undefined &&
      body.model !== null &&
      typeof body.model !== "string"
    ) {
      return reply
        .code(400)
        .send({ error: "model must be a string or null when provided." });
    }
    if (
      body.note !== undefined &&
      body.note !== null &&
      typeof body.note !== "string"
    ) {
      return reply
        .code(400)
        .send({ error: "note must be a string or null when provided." });
    }
    if (
      typeof body.note === "string" &&
      body.note.length > MAX_LAUNCH_NOTE_LENGTH
    ) {
      return reply.code(400).send({
        error: `note must be at most ${MAX_LAUNCH_NOTE_LENGTH} characters.`,
      });
    }
    try {
      const parent = await deps.agentManager.getAgent(agentId);
      if (!parent) return reply.code(404).send({ error: "Agent not found." });
      const agentType = body.agentType as (typeof CLI_AGENT_TYPES)[number];
      const scope = await modelScopeFor(parent.placement, agentType, {
        model: body.model,
        effort: body.effort,
      });
      let model: string | undefined;
      let effort: Effort | null;
      try {
        model = validateAgentModelChoice(
          agentType,
          typeof body.model === "string" ? body.model : undefined,
          undefined,
          scope
        );
        effort = validateAgentEffort(agentType, body.effort, model, scope);
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : "Invalid model.",
        });
      }
      const text = personaLaunchRequest({
        personas,
        codeowners,
        agentType,
        ...(model !== undefined ? { model } : {}),
        effort,
        ...(typeof body.note === "string" ? { note: body.note } : {}),
      });
      // Start the agent's turn with its own review instructions. The stream
      // shows the agent's response as a normal turn.
      const { held } = await deps.streams.promptAgent(agentId, {
        text,
        description: `Review requested: ${[
          ...(codeowners ? ["code owners"] : []),
          ...personas,
        ].join(", ")}`,
      });
      return { ok: true, held };
    } catch (error) {
      if (error instanceof StreamServiceError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      return deps.handleAgentError(reply, error);
    }
  });
}
