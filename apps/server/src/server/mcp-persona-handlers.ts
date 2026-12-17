import {
  launchOutcomeUncertain,
  launchHostStarted,
} from "../agents/launch-failure.js";
import type { AgentSpeed, Effort } from "@dispatch/shared";
import { validateAgentEffort } from "../shared/agent-effort.js";
import { validateAgentSpeed } from "../shared/agent-speed.js";
import type { Pool } from "pg";

import type {
  AgentManager,
  AgentRecord,
  OwnerReviewAttempt,
} from "../agents/manager.js";
import { sessionLaunchTarget } from "../runners/host.js";
import {
  CLI_AGENT_TYPES,
  getEnabledAgentTypes,
  isCliAgentType,
} from "../agent-type-settings.js";
import { getBuiltInPersona } from "../personas/built-in.js";
import {
  supportsPersonaType,
  assemblePersonaPrompt,
  buildStandardFeedbackGuidance,
  MAX_PERSONA_PROMPT_BYTES,
  loadPersonaFromCheckout,
  type PersonaDefinition,
} from "../personas/loader.js";
import {
  launchOwnerReviewPlan,
  parseCodeowners,
  resolveCodeowners,
  type OwnerReviewResult,
} from "../personas/codeowners.js";
import { LEGACY_OWNERS_PATH, OWNERS_PATH } from "../personas/paths.js";
import {
  modelScopeFor,
  validateAgentModelChoice,
} from "../shared/agent-models.js";
import type { PublishUiEvent } from "./mcp-handler-types.js";

import { listPersonas, resolvePersona } from "../personas/resolve.js";
import { personaScopeFor } from "../personas/persona-scope.js";
import { readAgentCheckoutFile } from "./mcp-checkout.js";
import { PERSONA_CONTEXT_ARG } from "../agents/acp/persona-context.js";

const CODEX_FULL_ACCESS_ARG = "--dangerously-bypass-approvals-and-sandbox";
const CLAUDE_FULL_ACCESS_ARG = "--dangerously-skip-permissions";

export type CreatePersonaHandlersDeps = {
  ownerReviewWait?: (ms: number) => Promise<unknown>;
  reportReviewerFailure?: (
    reviewerId: string,
    launcherId: string,
    text: string
  ) => Promise<void>;
  pool: Pool;
  agentManager: AgentManager;
  publishUiEvent: PublishUiEvent;
  projectAgentForClient: (agent: AgentRecord) => AgentRecord;
};

export async function readSessionOwnerRules(
  manager: AgentManager,
  agent: AgentRecord
) {
  for (const path of [OWNERS_PATH, LEGACY_OWNERS_PATH]) {
    const content = await readAgentCheckoutFile(manager, agent, path);
    if (content !== null) return { path, content };
  }
  return null;
}

export type PersonaLaunchOptions = {
  persona: string;
  /** The briefing the launcher wrote: what was built, what to look at. */
  context: string;
  agentType?: (typeof CLI_AGENT_TYPES)[number];
  model?: string;
  effort?: Effort | null;
  speed?: AgentSpeed | null;
  /** Internal: use a definition already selected by the caller. */
  resolvedPersona?: PersonaDefinition;
  /** Display name; defaults to `<persona>-<parent suffix>`. */
  name?: string;
};

export type PreparedPersonaLaunch = {
  persona: PersonaDefinition;
  /** The persona's instructions and briefing, delivered with the first ACP message. */
  prompt: string;
  agentType: (typeof CLI_AGENT_TYPES)[number];
  model: string | undefined;
  effort: Effort | null;
  speed: Exclude<AgentSpeed, "standard"> | null;
  cwd: string;
  agentArgs: string[];
};

/**
 * Resolve review personas against the requester's worktree and assemble their
 * briefing. Task personas use the ordinary agent launch path.
 */
export function createPersonaHandlers(deps: CreatePersonaHandlersDeps) {
  const { pool, agentManager, publishUiEvent, projectAgentForClient } = deps;

  async function preparePersonaLaunch(
    parent: AgentRecord,
    opts: PersonaLaunchOptions
  ): Promise<PreparedPersonaLaunch> {
    const cwd = sessionLaunchTarget(parent).directory;
    const fallbackReviewType = isCliAgentType(parent.reviewAgentType)
      ? parent.reviewAgentType
      : null;
    const fallbackParentType = isCliAgentType(parent.type)
      ? parent.type
      : "codex";
    const agentType: (typeof CLI_AGENT_TYPES)[number] =
      opts.agentType ?? fallbackReviewType ?? fallbackParentType;
    if (!CLI_AGENT_TYPES.includes(agentType)) {
      throw new Error(`Unsupported agent type "${agentType}".`);
    }
    if (agentType === "opencode" && !parent.fullAccess)
      throw new Error(
        "Permission denied: a restricted agent cannot launch full-access OpenCode agents."
      );
    const enabledAgentTypes = await getEnabledAgentTypes(pool);
    if (!enabledAgentTypes.includes(agentType)) {
      throw new Error(`${agentType} agents are disabled in settings.`);
    }
    const scope = await modelScopeFor(parent.placement, agentType, {
      model: opts.model,
      effort: opts.effort,
    });
    const model = validateAgentModelChoice(
      agentType,
      opts.model,
      undefined,
      scope
    );
    const effort = validateAgentEffort(agentType, opts.effort, model, scope);
    const speed = validateAgentSpeed(agentType, opts.speed);

    const persona =
      opts.resolvedPersona ??
      (await resolvePersona(
        personaScopeFor({ manager: agentManager, agent: parent }),
        opts.persona,
        "review"
      ));
    if (!supportsPersonaType(persona, "review"))
      throw new Error(
        `Persona "${opts.persona}" is not available for review launches.`
      );
    const prompt = assemblePersonaPrompt(persona, opts.context);

    const agentArgs: string[] = [
      "--append-system-prompt",
      buildStandardFeedbackGuidance(parent.id),
      PERSONA_CONTEXT_ARG,
      prompt,
    ];
    if (parent.fullAccess && agentType === "claude")
      agentArgs.push(CLAUDE_FULL_ACCESS_ARG);
    if (parent.fullAccess && agentType === "codex")
      agentArgs.push(CODEX_FULL_ACCESS_ARG);
    return {
      persona,
      prompt,
      agentType,
      model,
      effort,
      speed,
      cwd,
      agentArgs,
    };
  }

  /**
   * Launch a reviewer in the requester's worktree and shared stream, beside
   * the requester when it is a child. The launcher remains the feedback
   * recipient even when display lineage uses its parent.
   */
  async function launchPersonaAgent(
    parentId: string,
    opts: PersonaLaunchOptions
  ) {
    const parent = await agentManager.getAgent(parentId);
    if (!parent) throw new Error("Parent agent not found.");
    return launchReviewer(parent, opts);
  }

  const ownerAnnouncements = new Map<string, Promise<void>>();

  async function handleOwnerReviewFailure(
    failedId: string,
    error: unknown,
    attempt: OwnerReviewAttempt
  ): Promise<void> {
    const report = (text: string) =>
      deps.reportReviewerFailure?.(
        failedId,
        attempt.launcherId,
        `Reviewer ${attempt.persona} (${failedId}): ${text}`
      );
    const unknown = launchOutcomeUncertain(error);
    const hostStarted = launchHostStarted(error);
    if (attempt.attempt === 1) {
      if (attempt.replaces) await ownerAnnouncements.get(attempt.replaces);
      await report(
        `${hostStarted ? "Assignment failed after host startup" : unknown ? "Startup outcome unknown" : "Startup failed"}${attempt.replaces ? ` replacing ${attempt.replaces}` : ""}. One retry was attempted. No further retry.`
      );
      return;
    }
    if (hostStarted) {
      await report("Host started, assignment failed. Retry skipped.");
      return;
    }
    if (unknown) {
      await report(
        "Startup outcome unknown. Retry skipped until the original host is confirmed absent."
      );
      return;
    }
    const failed = await agentManager.getAgent(failedId);
    if (
      !failed ||
      failed.status !== "error" ||
      failed.role !== "review" ||
      failed.launchedByAgentId !== attempt.launcherId ||
      failed.persona !== attempt.persona
    ) {
      await report("Startup failed. Retry skipped: reviewer identity changed.");
      return;
    }
    if (!(await getEnabledAgentTypes(pool)).includes(failed.type)) {
      await report("Startup failed. Retry skipped: engine disabled.");
      return;
    }
    const announcement = Promise.withResolvers<void>();
    ownerAnnouncements.set(failedId, announcement.promise);
    let outcome: string;
    try {
      const replacement = await agentManager.createAgent(
        {
          name: failed.name,
          type: failed.type,
          cwd: attempt.expectedWorkspace,
          model: failed.model ?? undefined,
          effort: failed.effort ?? null,
          speed: failed.speed ?? null,
          agentArgs: failed.agentArgs,
          fullAccess: failed.fullAccess,
          useWorktree: false,
          persona: attempt.persona,
          role: "review",
          parentAgentId: failed.parentAgentId ?? attempt.launcherId,
          launchedByAgentId: attempt.launcherId,
          projectId: failed.projectId,
          personaContext: failed.personaContext ?? "",
          initialPrompt: buildPersonaKickoffPrompt(attempt.launcherId),
          launchContext: { prompt: failed.personaContext ?? "" },
        },
        {
          detachLaunch: true,
          useWorktreeOf: attempt.launcherId,
          expectedWorkspace: attempt.expectedWorkspace,
          ownerReview: { ...attempt, attempt: 1, replaces: failedId },
        }
      );
      outcome = `Retry ${replacement.status === "running" ? "started" : replacement.status === "error" ? "failed" : "queued"} as ${replacement.id}.`;
    } catch {
      outcome = "Retry could not be queued.";
    }
    try {
      await report(`Startup failed. One retry was attempted. ${outcome}`);
    } finally {
      announcement.resolve();
      ownerAnnouncements.delete(failedId);
    }
  }

  async function launchReviewer(
    parent: AgentRecord,
    opts: PersonaLaunchOptions,
    reportLateFailure = false
  ): Promise<{
    agentId: string;
    name: string;
    persona: string;
    warnings?: string[];
  }> {
    const parentId = parent.id;
    // Lineage stays flat for display. The requester owns the checkout,
    // provenance and feedback even when it has a display parent.
    const displayParentId = parent.parentAgentId ?? parentId;
    if (parent.parentAgentId) {
      const displayParent = await agentManager.getAgent(displayParentId);
      if (!displayParent || displayParent.projectId !== parent.projectId)
        throw new Error(
          "Review display parent must belong to the requester's project."
        );
    }
    const prepared = await preparePersonaLaunch(parent, opts);
    const input: Parameters<AgentManager["createAgent"]>[0] = {
      name: opts.name ?? `${opts.persona}-${parentId.slice(-6)}`,
      type: prepared.agentType,
      cwd: prepared.cwd,
      model: prepared.model,
      effort: prepared.effort,
      speed: prepared.speed,
      agentArgs: prepared.agentArgs,
      fullAccess: parent.fullAccess,
      useWorktree: false,
      persona: opts.persona,
      role: "review",
      parentAgentId: displayParentId,
      launchedByAgentId: parentId,
      projectId: parent.projectId,
      personaContext: opts.context,
      initialPrompt: buildPersonaKickoffPrompt(parentId),
      launchContext: { prompt: opts.context },
    };
    const agent = await agentManager.createAgent(input, {
      detachLaunch: true,
      useWorktreeOf: parentId,
      ...(reportLateFailure
        ? {
            ownerReview: {
              launcherId: parentId,
              persona: opts.persona,
              expectedWorkspace: prepared.cwd,
              attempt: 0 as const,
            },
          }
        : {}),
    });
    const fresh = await agentManager.getAgent(agent.id);
    publishUiEvent({
      type: "agent.upsert",
      agent: projectAgentForClient(fresh ?? agent),
    });
    return {
      agentId: agent.id,
      name: agent.name,
      persona: opts.persona,
      ...(Buffer.byteLength(prepared.prompt, "utf8") > MAX_PERSONA_PROMPT_BYTES
        ? {
            warnings: [
              "Persona launch context exceeds 64KiB; the complete context will be delivered through a private file that the reviewer is instructed to read. No content is trimmed.",
            ],
          }
        : {}),
    };
  }

  async function launchOwnerReviews(
    parentId: string,
    opts: {
      context: string;
      agentType?: (typeof CLI_AGENT_TYPES)[number];
      model?: string;
      effort?: Effort | null;
      dryRun?: boolean;
      personas?: string[];
      base?: string;
    }
  ): Promise<OwnerReviewResult> {
    const parent = await agentManager.getAgent(parentId);
    if (!parent) throw new Error("Parent agent not found.");
    const changes = await inspectReviewChanges(parent, opts.base);
    const readCheckoutFile = (path: string) =>
      readAgentCheckoutFile(agentManager, parent, path);
    const owners = await readSessionOwnerRules(agentManager, parent);
    if (!owners)
      throw new Error(
        `No ${OWNERS_PATH} found in this workspace. Add ownership rules before launching owner reviews.`
      );
    const config = parseCodeowners(owners.content, owners.path);
    const resolvedPlan = resolveCodeowners(
      config,
      changes.files,
      changes.baseRef
    );
    let plan = resolvedPlan;
    let omittedOwners: OwnerReviewResult["omittedOwners"];
    if (opts.personas !== undefined) {
      if (!opts.personas.length)
        throw new Error("personas must contain at least one owner persona.");
      const requested = new Set(opts.personas);
      for (const slug of requested) {
        if (!resolvedPlan.owners.some((owner) => owner.persona === slug))
          throw new Error(
            `Persona "${slug}" is not in the resolved owner plan. Available owners: ${resolvedPlan.owners.map((owner) => owner.persona).join(", ") || "(none)"}.`
          );
      }
      omittedOwners = resolvedPlan.owners.filter(
        (owner) => !requested.has(owner.persona)
      );
      plan = {
        ...resolvedPlan,
        owners: resolvedPlan.owners.filter((owner) =>
          requested.has(owner.persona)
        ),
      };
    }
    const selection = omittedOwners === undefined ? {} : { omittedOwners };
    // Resolve the whole selection before launching any agent. Ownership is
    // local to this checkout, even though manual persona launches can fall back.
    const selectedPersonas = new Map<string, PersonaDefinition>();
    const validateOwners =
      opts.dryRun && opts.personas === undefined ? [] : plan.owners;
    for (const owner of validateOwners) {
      const persona =
        (await loadPersonaFromCheckout(owner.persona, readCheckoutFile)) ??
        getBuiltInPersona(owner.persona);
      if (!persona)
        throw new Error(
          `Owner persona "${owner.persona}" not found in this workspace or built-ins.`
        );
      if (!supportsPersonaType(persona, "review"))
        throw new Error(
          `Owner persona "${owner.persona}" is not available for review launches.`
        );
      if (!persona.body.trim())
        throw new Error(
          `Owner persona "${owner.persona}" has no instructions.`
        );
      selectedPersonas.set(owner.persona, persona);
    }
    const author = await agentManager.getAgent(parentId);
    if (!author) throw new Error("Parent agent not found.");
    if (opts.dryRun)
      return {
        ...plan,
        ...selection,
        launched: [],
        failures: [],
      };
    const result = await launchOwnerReviewPlan(
      plan,
      opts.context,
      (persona, context) => {
        return launchReviewer(
          author,
          {
            persona,
            context,
            agentType: opts.agentType,
            model: opts.model,
            effort: opts.effort,
            resolvedPersona: selectedPersonas.get(persona)!,
          },
          true
        );
      },
      deps.ownerReviewWait
    );
    return { ...result, ...selection };
  }

  async function inspectReviewChanges(agent: AgentRecord, base?: string) {
    const reply = await agentManager.inspectCheckout(agent, {
      kind: "changes",
      baseBranch: base ?? (await agentManager.comparisonBase(agent, "review")),
      ...(base === undefined ? { preferPrBase: true } : {}),
    });
    if (reply.kind !== "changes")
      throw new Error("Runner did not return checkout changes.");
    if (
      base !== undefined &&
      reply.baseRef.replace(/^origin\//, "") !== base.replace(/^origin\//, "")
    )
      throw new Error(`Explicit review base "${base}" could not be resolved.`);
    return reply;
  }

  async function listSessionPersonas(agentId: string) {
    const agent = await agentManager.getAgent(agentId);
    if (!agent) throw new Error("Agent not found.");
    const {
      personas: loaded,
      warnings,
      refreshing,
    } = await listPersonas(personaScopeFor({ manager: agentManager, agent }));
    if (refreshing)
      warnings.push(
        "Default-branch persona catalog is refreshing in the background. This list contains currently available definitions; list again shortly for newly merged personas."
      );
    const personas = loaded.map(({ slug, name, description, type }) => ({
      type: type ?? "review",
      slug,
      name,
      description,
    }));
    return { personas, warnings };
  }

  if (deps.reportReviewerFailure)
    agentManager.setOwnerReviewFailureHandler(handleOwnerReviewFailure);

  return {
    preparePersonaLaunch,
    launchPersonaAgent,
    launchOwnerReviews,
    listPersonas: listSessionPersonas,
  };
}

/** The first turn a persona agent receives: begin, and where to report. */
export function buildPersonaKickoffPrompt(parentAgentId: string): string {
  return [
    "Begin now. Your persona instructions and the launcher's briefing are already in your context. Inspect the relevant material according to that scope.",
    `When you are done, post your result to the agent that launched you: post with to: "${parentAgentId}". A reviewer posts one \`review\` block (summary, findings); any other persona posts what its instructions say.`,
    "Later replies in that thread arrive as new prompts; answer in the thread (post with replyTo).",
  ].join("\n");
}
