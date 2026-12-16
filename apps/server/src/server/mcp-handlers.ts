import {
  listLaunchRunners,
  resolveMcpRunnerTarget,
} from "../runners/mcp-launch-target.js";
import { validateAgentEffort } from "../shared/agent-effort.js";
import { validateAgentSpeed } from "../shared/agent-speed.js";
import path from "node:path";
import {
  createPublishedFilesDirectory,
  writePublishedFile,
  unlinkPublishedFile,
} from "./mcp-file-storage.js";

import type { FastifyBaseLogger } from "fastify";
import { usageLimitLabel } from "@dispatch/shared";
import type { Pool } from "pg";

import type { AgentManager, AgentRecord } from "../agents/manager.js";
import { AgentError } from "../agents/errors.js";
import { admitLaunch } from "../agents/launch-admission.js";
import { mcpCheckoutRoots } from "./mcp-checkout.js";
import { detectFileType } from "../files/file-type.js";
import { fileMetadataFromBuffer } from "../files/metadata.js";
import { removeImageVariants } from "../files/image-variants.js";
import type { WorktreeCleanupMode } from "../agents/types.js";
import {
  CLI_AGENT_TYPES,
  getEnabledAgentTypes,
} from "../agent-type-settings.js";
import {
  modelScopeFor,
  validateAgentModelChoice,
} from "../shared/agent-models.js";
import type { JobService } from "../jobs/service.js";
import type { TemplateService } from "../templates/service.js";
import { templateWorktreeConfig } from "../templates/worktree-config.js";
import { renderTemplatePromptFromFreeText } from "../templates/launch-prompt.js";
import type {
  NotifyInput,
  NotifyResult,
  SlackNotifier,
} from "../notifications/slack.js";
import {
  createLineageIndex,
  isFamily,
  relationTo,
  type AgentRelation,
} from "../agents/lineage.js";
import {
  assertValidStoredFileName,
  resolveFilesDir,
  timestampedFileName,
} from "../shared/files.js";
import type {
  ListedFileItem,
  SetWorkspaceResult,
} from "../shared/mcp/agent-lifecycle-tools.js";
import type {
  LaunchAgentInput,
  LaunchAgentResult,
} from "../shared/mcp/agent-launch-tools.js";
import type { FileResult, ShareFileInput } from "../shared/mcp/server.js";
import type {
  EnqueueAgentPrompt,
  PublishUiEvent,
  SendAgentPrompt,
} from "./mcp-handler-types.js";
import {
  launchPersonaScope,
  personaScopeFor,
} from "../personas/persona-scope.js";
import { ProjectStore } from "../projects/store.js";
import {
  savedLaunchTarget,
  targetPlacement,
  sessionLaunchTarget,
} from "../runners/host.js";
import { resolvePersona } from "../personas/resolve.js";
import type { Placement } from "@dispatch/runner-protocol/contract";
import { defaultRunnerPlacement } from "../runners/host.js";
import {
  PROJECT_IDENTITY_SQL,
  SESSION_REPOSITORY_SQL,
  projectIdentities,
  repositoryKey,
  type ProjectIdentity,
} from "../runners/host.js";
import { createPersonaHandlers } from "./mcp-persona-handlers.js";
import {
  activatePersonality,
  createPersonality,
  deletePersonality,
  getActivePersonalityId,
  listPersonalities,
  setActivePersonalityId,
  updatePersonality,
} from "../db/personalities.js";
import { errorMessage } from "../shared/lib/error-message.js";
import { getWorktreeLocation } from "../worktree-location-settings.js";

function buildLaunchedAgentInitialPrompt(
  launcherAgentId: string,
  prompt: string,
  child: boolean
): string {
  const header = child
    ? [
        `You were launched by Dispatch agent "${launcherAgentId}" via launch_agent.`,
        "You share its stream: to coordinate back, post with to set to that parent agent id; your posts land in the thread under your launch block.",
        // Stated up front because the tool call fails at the point of use
        // otherwise, halfway through work the agent has already planned around.
        "You are a child agent: you cannot launch child agents or persona reviews of your own. " +
          "If you need to hand work off, launch an independent agent with launch_agent's `child: false`.",
        "Your parent's files are readable: pass its id as ownerAgentId to list_files.",
      ]
    : [
        `You were launched by Dispatch agent "${launcherAgentId}" via launch_agent as an independent agent — you are not its child.`,
        "To coordinate back, post with to set to that agent id.",
      ];
  return [...header, "", prompt].join("\n");
}

type CreateMcpHandlersDeps = {
  pool: Pool;
  filesRoot: string;
  agentManager: AgentManager;
  jobService: JobService;
  // Only the template lookup is needed here — the full TemplateService can
  // launch agents, which the MCP handler layer has no business doing.
  templateService: Pick<TemplateService, "getTemplate">;
  slackNotifier: SlackNotifier;
  publishUiEvent: PublishUiEvent;
  projectAgentForClient: <T extends AgentRecord>(agent: T) => T;
  reportReviewerFailure?: (
    reviewerId: string,
    launcherId: string,
    text: string
  ) => Promise<void>;
  sendAgentPrompt: SendAgentPrompt;
  /**
   * Enqueue-and-settle delivery: the caller learns the real outcome once
   * the prompt reaches the engine instead of "enqueued".
   */
  enqueueAgentPrompt: EnqueueAgentPrompt;
  appLog: FastifyBaseLogger;
  /**
   * Claim an archive and run its teardown in the background. Archiving cannot
   * be awaited here: the target may be the caller, whose session the teardown
   * stops. Shared with the HTTP archive route's lifecycle runtime so the
   * teardown is still tracked at shutdown and still publishes UI events.
   */
  beginBackgroundArchive: (
    agentId: string,
    cleanupWorktree?: WorktreeCleanupMode,
    opts?: { startAfter?: () => Promise<void> }
  ) => Promise<AgentRecord>;
  /** Clock for relative labels ("resets in 4h"); tests pin it. */
  now?: () => number;
};

function normalizePersonalityDuplicateName(error: unknown): never {
  if (errorMessage(error).includes("personalities_name_key")) {
    throw new Error("A personality with that name already exists.");
  }
  throw error;
}

/**
 * The set of agents a sender may address with post and
 * list_agents: every other agent (self excluded), scoped to the sender's git
 * repo root unless cross-repo messaging is enabled. Direct parent ↔ child
 * relationships always bypass repo-root scoping so spawned agents can
 * coordinate with their parent regardless of working directory, as does the
 * launcher ↔ launched pair for agents launched outside the lineage. This is the
 * single definition of that visibility boundary — both message delivery and
 * agent listing consult it, so they can never disagree about who is reachable.
 */
async function addressableAgents<
  T extends {
    id: string;
    cwd: string;
    workspacePath?: string | null;
    parentAgentId?: string | null;
    launchedByAgentId?: string | null;
    projectId?: string | null;
    placement?: Placement;
  },
>(
  all: T[],
  agentId: string,
  senderRepoRoot: string | null,
  crossRepo: boolean,
  project: (id: string | null | undefined) => Promise<ProjectIdentity | null>,
  repository: (agentId: string) => Promise<string | null>,
  repositoryRoot: (agent: T) => Promise<string | null>
): Promise<T[]> {
  const sender = all.find((a) => a.id === agentId);
  const senderParentId = sender?.parentAgentId ?? null;
  const senderLauncherId = sender?.launchedByAgentId ?? null;

  const result: T[] = [];
  for (const a of all) {
    if (a.id === agentId) continue;
    if (crossRepo) {
      result.push(a);
      continue;
    }
    // Direct parent ↔ child always visible. parentAgentId is trusted because
    // MCP-originated creation sets it server-side; the HTTP path is localhost-only.
    if (a.id === senderParentId || a.parentAgentId === agentId) {
      result.push(a);
      continue;
    }
    // A `child: false` launch has no parent but still needs to coordinate with
    // whoever launched it — the same reason the parent ↔ child bypass exists.
    if (a.id === senderLauncherId || a.launchedByAgentId === agentId) {
      result.push(a);
      continue;
    }
    // The same repository key (D5, D8) the sender's own scope came from.
    const aKey = await repositoryKey({
      placement: a.placement ?? defaultRunnerPlacement(),
      moved: Boolean(a.workspacePath),
      repositoryRoot: () =>
        // agent cwd not in a git repo — skip
        repositoryRoot(a).catch(() => null),
      project: () => project(a.projectId),
      repository: () => repository(a.id),
    });
    if (aKey !== null && aKey === senderRepoRoot) result.push(a);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Extracted handler functions
// ---------------------------------------------------------------------------

async function handleSendNotify(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  input: NotifyInput
): Promise<NotifyResult> {
  const agent = await deps.agentManager.getAgent(agentId);
  if (!agent) throw new Error("Agent not found.");
  return deps.slackNotifier.sendNotification(agent, input, (filePath) =>
    deps.agentManager.collectSessionFile(agent, filePath)
  );
}

type ReadableOwner = {
  id: string;
  name: string;
  filesDir: string | null;
};

/**
 * The agent whose files a read tool should return: the caller itself,
 * or — when `ownerAgentId` is given — its parent or one of its direct children
 * (see `isFamily`). Anything else is "not found": the tool neither confirms
 * nor denies the agent exists.
 *
 * Reads the table directly rather than through `agentManager.getAgent`, which
 * filters out archived rows. Files outlive an archive, and a parent that has
 * already archived a finished child still needs that child's screenshots to
 * write its report — so a family read works on an archived owner too.
 */
async function resolveReadableOwner(
  deps: CreateMcpHandlersDeps,
  requesterId: string,
  ownerAgentId: string | undefined
): Promise<ReadableOwner> {
  const ownerId = ownerAgentId ?? requesterId;
  const result = await deps.pool.query<{
    id: string;
    name: string;
    files_dir: string | null;
    parent_agent_id: string | null;
  }>(
    `SELECT id, name, files_dir, parent_agent_id
     FROM agents WHERE id = ANY($1::text[])`,
    [Array.from(new Set([requesterId, ownerId]))]
  );
  const byId = new Map(result.rows.map((row) => [row.id, row]));
  const requester = byId.get(requesterId);
  const owner = byId.get(ownerId);
  if (
    !requester ||
    !owner ||
    !isFamily(
      {
        id: requester.id,
        name: requester.name,
        parentAgentId: requester.parent_agent_id,
      },
      { id: owner.id, name: owner.name, parentAgentId: owner.parent_agent_id }
    )
  ) {
    throw new Error("Agent not found.");
  }
  return {
    id: owner.id,
    name: owner.name,
    filesDir: owner.files_dir,
  };
}

async function handleRenameSession(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  name: string
): Promise<{ id: string; name: string }> {
  const agent = await deps.agentManager.renameAgent(agentId, name);
  deps.publishUiEvent({
    type: "agent.upsert",
    agent: deps.projectAgentForClient(agent),
  });
  return { id: agent.id, name: agent.name };
}

async function handleSetWorkspace(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  input: { path: string | null; baseBranch?: string | null }
): Promise<SetWorkspaceResult> {
  const agent = await deps.agentManager.setWorkspace(agentId, input);
  return {
    workspacePath: agent.workspacePath ?? sessionLaunchTarget(agent).directory,
    moved: agent.workspacePath !== null,
    repoRoot: agent.gitContext?.repoRoot ?? null,
    branch: agent.gitContext?.branch ?? null,
    baseBranch: agent.workspacePath
      ? agent.workspaceBaseBranch
      : agent.baseBranch,
  };
}

async function handleJobComplete(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  report: unknown
): Promise<{ runId: string; status: string }> {
  const run = await deps.jobService.completeRunForAgent(agentId, report);
  return { runId: run.id, status: run.status };
}

async function handleJobFailed(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  report: unknown
): Promise<{ runId: string; status: string }> {
  const run = await deps.jobService.failRunForAgent(agentId, report);
  return { runId: run.id, status: run.status };
}

async function handleJobNeedsInput(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  question: string
): Promise<{ runId: string; status: string }> {
  const run = await deps.jobService.markNeedsInputForAgent(agentId, question);
  return { runId: run.id, status: run.status };
}

async function handleJobLog(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  input: {
    task: string;
    message: string;
    level: "debug" | "info" | "warn" | "error";
  }
): Promise<{ runId: string; status: string }> {
  const run = await deps.jobService.logForAgent(agentId, input);
  return { runId: run.id, status: run.status };
}

/**
 * The project a launch names, checked as the UI's create route checks it:
 * a project or a folder, a template of that project or of none, and a
 * child in its parent's project.
 */
async function projectLaunch(
  deps: CreateMcpHandlersDeps,
  parent: { projectId?: string | null },
  input: LaunchAgentInput,
  template: { projectId?: string | null } | null,
  child: boolean
) {
  const projectId = input.projectId!;
  const admission = admitLaunch({
    phase: "api",
    caller: "createAgent",
    projectTarget: false,
    cwd: input.cwd,
    projectId,
  });
  if (!admission.ok)
    throw new AgentError(
      `${admission.message} Pass projectId or cwd.`,
      admission.statusCode
    );
  if (template?.projectId && template.projectId !== projectId)
    throw new AgentError(
      `Template ${input.templateId} belongs to another project; pass that project's id or a template of project ${projectId}.`,
      400
    );
  const store = new ProjectStore(deps.pool);
  const project = await store.get(projectId);
  if (!project)
    throw new AgentError(
      `Project ${projectId} not found. list_projects names the projects.`,
      404
    );
  if (child && (parent.projectId ?? null) !== projectId)
    throw new AgentError(
      "A child stays in its parent's project; pass child: false to launch into another project.",
      400
    );
  return {
    id: project.id,
    folder: project.repoRoot,
    repository: async () => (await store.getRepository(project.id))?.url,
  };
}

/** A saved target's project and checkout; the cwd stays the template's. */
function savedTarget(target: Parameters<typeof savedLaunchTarget>[0]) {
  const { cwd: _cwd, ...rest } = savedLaunchTarget(target);
  return rest;
}

async function handleLaunchAgent(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  input: LaunchAgentInput
): Promise<LaunchAgentResult> {
  const parent = await deps.agentManager.getAgent(agentId);
  if (!parent) throw new Error("Parent agent not found.");
  const template = input.templateId
    ? await deps.templateService.getTemplate(input.templateId)
    : null;
  if (input.templateId && !template) {
    throw new Error(`Template ${input.templateId} not found.`);
  }
  const child = input.child !== false;
  const project = input.projectId
    ? await projectLaunch(deps, parent, input, template, child)
    : null;
  const { directory: parentCwd, location } = sessionLaunchTarget(parent);
  const { crossRunner, placement: explicitPlacement } =
    await resolveMcpRunnerTarget(deps.agentManager, parent, input);
  let admissionInput = {
    caller: child ? "mcpChild" : "mcpIndependent",
    sourceWorkdir: parentCwd,
    sourcePath: parent.workspacePath,
    cwd: input.cwd,
    template,
  } as const;
  let admission = admitLaunch({ phase: "mcpTarget", ...admissionInput });
  if (
    admission.ok &&
    input.cwd !== undefined &&
    admission.cwd !== parentCwd &&
    "projectId" in location &&
    !parent.workspacePath
  ) {
    // A session whose row records no folder and has not moved is in its
    // checkout, as its runner reports: naming that folder is its own.
    const roots = await mcpCheckoutRoots(deps.agentManager, parent);
    if (roots?.checkoutRoot) {
      admissionInput = { ...admissionInput, sourcePath: roots.checkoutRoot };
      admission = admitLaunch({ phase: "mcpTarget", ...admissionInput });
    }
  }
  if (!admission.ok)
    throw new AgentError(admission.message, admission.statusCode);
  const { cwd } = admission;
  // A folder the caller named, other than its own: a folder on the
  // caller's runner (D7), whatever its spelling.
  const launcherFolder =
    input.cwd !== undefined && cwd !== parentCwd ? cwd : undefined;
  const persona = input.persona ?? template?.persona ?? undefined;
  // A template launches at its saved location; a folder is a path on the
  // caller's machine.
  const templateTarget =
    input.cwd === undefined && template && (!project || template.projectId)
      ? template
      : null;
  const launchPlacement =
    explicitPlacement ??
    // A template keeps its saved runner, launched into a project or not.
    (input.cwd === undefined && template
      ? targetPlacement(template)
      : (parent.placement ?? defaultRunnerPlacement()));
  const selectedPersona = input.persona
    ? await resolvePersona(
        project && !templateTarget
          ? // As the manager reads the launch: the project's folder as a
            // working tree, else its repository.
            launchPersonaScope(deps.agentManager, {
              placement: launchPlacement,
              cwd: project.folder ?? undefined,
              repository: project.repository,
              source: "workspace",
            })
          : cwd === parentCwd
            ? personaScopeFor({ manager: deps.agentManager, agent: parent })
            : // The target's runner (D7): a folder on the caller's, else the
              // template project's repository read on that runner.
              launchPersonaScope(deps.agentManager, {
                placement: launchPlacement,
                cwd,
                source: "workspace",
                repository:
                  input.cwd === undefined && template?.projectId
                    ? async () =>
                        (
                          await new ProjectStore(deps.pool).getRepository(
                            template.projectId!
                          )
                        )?.url
                    : null,
              }),
        persona!
      )
    : null;
  if (selectedPersona && (selectedPersona.type ?? "review") === "review") {
    if (crossRunner)
      throw new Error(
        "Review personas must read the caller's checkout; omit runner or choose the caller's runner."
      );
    if (template)
      throw new Error(
        "Review personas cannot be combined with templateId. Launch the template directly or launch the review persona without a template."
      );
    if ((input.cwd && input.cwd !== parentCwd) || project) {
      throw new Error(
        "Review personas run in the parent workspace; omit cwd and projectId for a review launch."
      );
    }
    // A persona launch is an ordinary child launch with a profile applied:
    // the persona's instructions ride in the first ACP message, the caller's
    // prompt is its briefing, and it works in the parent's worktree.
    const launched = await createPersonaHandlers({
      pool: deps.pool,
      agentManager: deps.agentManager,
      publishUiEvent: deps.publishUiEvent,
      projectAgentForClient: deps.projectAgentForClient,
    }).launchPersonaAgent(agentId, {
      persona: input.persona!,
      resolvedPersona: selectedPersona,
      context: input.prompt,
      name: input.name,
      ...(input.type
        ? { agentType: input.type as (typeof CLI_AGENT_TYPES)[number] }
        : {}),
      ...(input.model ? { model: input.model } : {}),
      effort: input.effort,
      speed: input.speed,
    });
    return {
      personaType: "review",
      agentId: launched.agentId,
      name: launched.name,
      ...(launched.warnings ? { warnings: launched.warnings } : {}),
    };
  }
  // Depth cap: the sidebar renders a child as a row inside its parent's card,
  // and that row has nowhere to render children of its own — a grandchild would
  // simply stop being visible. So a child may only launch outside the lineage.
  if (child && parent.parentAgentId) {
    throw new AgentError(
      "This agent was itself launched as a child agent, and child agents cannot launch further children " +
        "(the UI only renders one level of sub agents). Pass child: false to launch an independent, " +
        "top-level agent instead.",
      409
    );
  }
  // An archive stops the parent moments from now and sweeps its children with
  // it — so a child launched after the archive was claimed would be torn down
  // the instant it started, or miss the cascade and be orphaned. True whoever
  // claimed that archive; the window is simply widest when the parent archived
  // itself and is still alive to make this very call.
  if (parent.status === "archiving") {
    throw new AgentError(
      "This agent is being archived; it cannot launch new agents.",
      409
    );
  }

  const agentType =
    input.type ?? template?.agentType ?? parent.type ?? "claude";
  if (
    !CLI_AGENT_TYPES.includes(agentType as (typeof CLI_AGENT_TYPES)[number])
  ) {
    throw new Error(
      `Unsupported agent type "${agentType}". Must be one of: ${CLI_AGENT_TYPES.join(", ")}.`
    );
  }

  const enabledAgentTypes = await getEnabledAgentTypes(deps.pool);
  if (
    !enabledAgentTypes.includes(agentType as (typeof CLI_AGENT_TYPES)[number])
  ) {
    throw new Error(`${agentType} agents are disabled in settings.`);
  }

  // A templateId means "launch this the way the template says to". Its prompt
  // is rendered the same way the web UI's launch form renders it, and its
  // worktree config fills in whatever the caller left unset; anything passed
  // explicitly at the call site still wins.
  const fromTemplate = templateWorktreeConfig(template);

  const useWorktree = input.useWorktree ?? fromTemplate.useWorktree;
  // Templates have no createNewBranch column, so the decision keys off where
  // the worktree came from: a template-supplied one follows the template's
  // branch policy and gets a fresh branch, matching how
  // TemplateService.launchTemplate leaves the field to the agent manager's
  // default. An explicit useWorktree with no template keeps the old default of
  // false so existing callers don't change behaviour.
  const worktreeFromTemplate = fromTemplate.useWorktree;
  const createNewBranch = input.createNewBranch ?? worktreeFromTemplate;
  const baseBranch = input.baseBranch ?? fromTemplate.baseBranch;
  const worktreeBranch = input.worktreeBranch ?? fromTemplate.worktreeBranch;
  if (agentType === "opencode" && !parent.fullAccess) {
    throw new Error(
      "Permission denied: a restricted agent cannot launch full-access OpenCode agents."
    );
  }
  const fullAccess =
    agentType === "opencode" ||
    (parent.fullAccess && (input.fullAccess ?? template?.fullAccess ?? true));

  // Placement is an instance-wide setting the web UI already honours; without
  // this the MCP path silently forced "sibling".
  const worktreeLocation = await getWorktreeLocation(deps.pool);

  // A named folder is on the caller's runner, so is its model catalog.
  const templateModel =
    template?.agentType === agentType ? template.model : undefined;
  const scope = await modelScopeFor(
    launchPlacement,
    agentType as (typeof CLI_AGENT_TYPES)[number],
    {
      model: input.model !== undefined ? input.model : templateModel,
      effort:
        input.effort !== undefined
          ? input.effort
          : template?.agentType === agentType
            ? template.effort
            : null,
    }
  );
  // The template's own model is a saved choice; any other is a new one.
  const model = validateAgentModelChoice(
    agentType as (typeof CLI_AGENT_TYPES)[number],
    (input.model !== undefined ? input.model : templateModel) ?? undefined,
    templateModel,
    scope
  );
  const effort = validateAgentEffort(
    agentType as (typeof CLI_AGENT_TYPES)[number],
    input.effort !== undefined
      ? input.effort
      : template?.agentType === agentType &&
          (template.model ?? undefined) === model
        ? template.effort
        : null,
    model,
    scope
  );
  const speed = validateAgentSpeed(
    agentType as (typeof CLI_AGENT_TYPES)[number],
    input.speed
  );

  // Launching a template is a request for the template's own instructions —
  // without this the caller's short prompt was the agent's entire prompt and
  // every one of the template's instructions was silently dropped.
  let prompt = input.prompt;
  let unfilled: string[] = [];
  let unknownArgs: string[] = [];
  if (template?.prompt) {
    const rendered = renderTemplatePromptFromFreeText(
      { ...template, prompt: template.prompt },
      input.prompt,
      input.templateArgs
    );
    prompt = rendered.prompt;
    unfilled = rendered.unfilled;
    unknownArgs = rendered.unknownArgs;
  }

  const templateAdmission = admitLaunch({
    phase: "mcpTemplate",
    ...admissionInput,
  });
  if (!templateAdmission.ok) throw new Error(templateAdmission.message);

  const agent = await deps.agentManager.createAgent({
    name: input.name,
    type: agentType as (typeof CLI_AGENT_TYPES)[number],
    // As the UI launches a project: no folder, the project names it.
    cwd: project && !templateTarget ? "" : cwd,
    // As the UI launches a template: its project on its runner, if any.
    ...(templateTarget && savedTarget({ ...templateTarget, useWorktree })),
    ...(project && { projectId: project.id, fromProject: true }),
    placement: launchPlacement,
    fullAccess,
    model,
    effort,
    speed,
    useWorktree,
    createNewBranch,
    baseBranch,
    worktreeBranch,
    worktreeLocation,
    ...(child ? { parentAgentId: agentId } : {}),
    launchedByAgentId: agentId,
    ...(launcherFolder !== undefined && { launcherFolder }),
    initialPrompt: buildLaunchedAgentInitialPrompt(agentId, prompt, child),
    // The feed shows the prompt as the launcher wrote it, not the rendered
    // template instructions or the launch header.
    launchContext: { prompt: input.prompt },
    templateId: input.templateId,
    persona,
    personaSource: "workspace",
  });

  deps.publishUiEvent({
    type: "agent.upsert",
    agent: deps.projectAgentForClient(agent),
  });

  // Empty args and misspelled keys are the quiet failure modes of this path, so
  // say so rather than letting the caller assume the template rendered in full.
  const notes: string[] = [];
  if (unknownArgs.length > 0) {
    notes.push(
      `Unrecognized templateArgs, nothing used them: ${unknownArgs.join(", ")}. get_template lists the template's promptArgs.`
    );
  }
  if (unfilled.length > 0) {
    notes.push(
      `Template args left empty: ${unfilled.join(", ")}. Pass templateArgs to fill them.`
    );
  }
  const note = notes.length > 0 ? notes.join(" ") : undefined;
  return {
    agentId: agent.id,
    name: agent.name,
    ...((input.persona ?? template?.persona)
      ? { personaType: "task" as const }
      : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Grace period after the response is on the wire before teardown begins,
 * covering the gap between the kernel accepting the bytes and the agent
 * process reading them. Only matters when an agent archives itself — it is the
 * one waiting on that response.
 */
const ARCHIVE_RESPONSE_SETTLE_MS = 750;

/** Backstop, so a transport that never ends the stream can't stall an archive. */
const ARCHIVE_RESPONSE_TIMEOUT_MS = 5_000;

async function handleArchiveAgent(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  input: {
    agentId: string;
    cleanupWorktree?: WorktreeCleanupMode;
    whenResponseFinished?: () => Promise<void>;
  }
): Promise<{ agentId: string; name: string; archiving: true }> {
  const target = await deps.agentManager.getAgent(input.agentId);
  if (!target) throw new AgentError("Agent not found.", 404);
  // launchedByAgentId rather than parentAgentId alone: a `child: false` launch
  // has no parent, but the launcher still owns the session it created.
  if (
    target.id !== agentId &&
    target.parentAgentId !== agentId &&
    target.launchedByAgentId !== agentId
  ) {
    throw new AgentError(
      "You can only archive yourself or an agent you launched via launch_agent.",
      403
    );
  }

  // A job agent leaves by reporting its outcome, not by being archived: the
  // run is auto-archived once it reaches a terminal state. Archiving around
  // that reports the run as crashed and pages whoever the job notifies. Only
  // agent-initiated archives are blocked — the UI and the job runner still need
  // to be able to archive a job agent that has genuinely gone wrong.
  const activeRun = await deps.jobService.getActiveRunForAgent(target.id);
  if (activeRun) {
    throw new AgentError(
      `Agent "${target.name}" has an active job run (${activeRun.id}). ` +
        "A job agent ends its run by reporting the outcome — job_complete, job_failed, or job_needs_input — " +
        "and is archived automatically once the run reaches a terminal state.",
      409
    );
  }

  // Teardown runs in the background rather than being awaited: when the target
  // is the caller, awaiting it would mean killing the session that is waiting
  // for this response. Holding teardown until the response is written costs a
  // child archive nothing, so both targets take the same path.
  const archiving = await deps.beginBackgroundArchive(
    target.id,
    input.cleanupWorktree ?? "auto",
    {
      startAfter: async () => {
        const delay = (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, ms));
        if (input.whenResponseFinished) {
          await Promise.race([
            input.whenResponseFinished(),
            delay(ARCHIVE_RESPONSE_TIMEOUT_MS),
          ]);
        }
        await delay(ARCHIVE_RESPONSE_SETTLE_MS);
      },
    }
  );

  return { agentId: target.id, name: archiving.name, archiving: true };
}

async function handleShareFile(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  opts: ShareFileInput
): Promise<FileResult> {
  const agent = await deps.agentManager.getAgent(agentId);
  if (!agent) throw new Error("Agent not found.");

  if (opts.update) assertValidStoredFileName(opts.update);
  const buffer = await deps.agentManager.collectSessionFile(
    agent,
    opts.filePath
  );
  // Typed against the name it will be stored and shown under.
  const type = detectFileType(
    buffer,
    opts.update ?? opts.name ?? path.basename(opts.filePath)
  );
  if (!type.ok) throw new Error(type.error);

  const isText = type.media === "text";
  const validSources = ["screenshot", "stream", "simulator", "text"];
  const source = isText
    ? "text"
    : opts.source && validSources.includes(opts.source)
      ? opts.source
      : "screenshot";

  const filesDir = resolveFilesDir(agentId, agent.filesDir, deps.filesRoot);
  await createPublishedFilesDirectory(filesDir);

  // Derived from the bytes we are about to write, not from the file on disk.
  // The dimensions and the bytes are the same object, so the row cannot come to
  // describe a shape its file does not have — there is nothing here for a
  // transaction to keep in sync.
  const metadata = fileMetadataFromBuffer(buffer);

  if (opts.update) {
    const existing = await deps.pool.query<{ file_name: string }>(
      `SELECT file_name FROM files WHERE agent_id = $1 AND file_name = $2`,
      [agentId, opts.update]
    );
    if (existing.rows.length === 0) {
      throw new Error("No file found with the given fileName for this agent.");
    }

    const fileName = existing.rows[0].file_name;
    assertValidStoredFileName(fileName);
    const filePath = path.join(filesDir, fileName);
    const resolvedFilesDir = path.resolve(filesDir);
    if (!path.resolve(filePath).startsWith(resolvedFilesDir + path.sep)) {
      throw new Error("Invalid file path.");
    }

    // Write the bytes, then describe them. The other order would let a failed
    // write leave the row describing bytes that never landed; this way a
    // failure between the two leaves the row lagging its file until the next
    // replacement, which costs one image a stale reserved box and nothing else.
    await writePublishedFile(filePath, buffer);
    await deps.pool.query(
      `UPDATE files SET size_bytes = $1, description = $2, updated_at = NOW(),
              metadata = $5, mime_type = $6
       WHERE agent_id = $3 AND file_name = $4`,
      [
        buffer.length,
        opts.description,
        agentId,
        fileName,
        metadata,
        type.mimeType,
      ]
    );

    deps.publishUiEvent({ type: "files.changed", agentId });
    return {
      fileName,
      url: `/api/v1/agents/${agentId}/files/${encodeURIComponent(fileName)}`,
      sizeBytes: buffer.length,
      source,
      description: opts.description,
    };
  }

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "-")
    .replace("Z", "");
  const baseName = opts.name ?? path.basename(opts.filePath);
  const ext0 = path.extname(baseName).toLowerCase();
  const fallbackExt =
    ext0 === ".mp4" ? ".mp4" : isText ? ext0 || ".txt" : ".png";
  const safeName =
    baseName.replace(/ /g, "-").replace(/[^A-Za-z0-9._-]/g, "") ||
    `shared-${timestamp}${fallbackExt}`;
  const fileName = timestampedFileName(safeName);

  await writePublishedFile(path.join(filesDir, fileName), buffer);
  await deps.pool.query(
    `INSERT INTO files (agent_id, file_name, source, size_bytes, description,
                        metadata, mime_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      agentId,
      fileName,
      source,
      buffer.length,
      opts.description,
      metadata,
      type.mimeType,
    ]
  );

  deps.publishUiEvent({ type: "files.changed", agentId });
  return {
    fileName,
    url: `/api/v1/agents/${agentId}/files/${encodeURIComponent(fileName)}`,
    sizeBytes: buffer.length,
    source,
    description: opts.description,
  };
}

async function handleListAgentsForAgent(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  senderRepoRoot: string | null
): Promise<
  Array<{
    id: string;
    name: string;
    status: string;
    parentAgentId: string | null;
    parentName: string | null;
    launchedByAgentId?: string;
    launchedByName?: string;
    relation: AgentRelation;
    /** Set while the provider's usage limit holds the agent; status stays running. */
    blocked?: { reason: "usage_limit"; resetsAt: string | null; label: string };
  }>
> {
  // Listing stays scoped to the caller's repo and lineage; posting is not.
  const crossRepo = false;

  const allAgents = await deps.agentManager.listAgents();
  const agents = await addressableAgents(
    allAgents,
    agentId,
    senderRepoRoot,
    crossRepo,
    projectIdentities(
      async (id) =>
        (await deps.pool.query<ProjectIdentity>(PROJECT_IDENTITY_SQL, [id]))
          .rows[0] ?? null
    ),
    async (id) =>
      (
        await deps.pool.query<{ url: string | null }>(SESSION_REPOSITORY_SQL, [
          id,
        ])
      ).rows[0]?.url ?? null,
    async (agent) => {
      const reply = await deps.agentManager.inspectCheckout(agent, {
        kind: "roots",
      });
      return reply.kind === "roots" ? reply.repositoryRoot : null;
    }
  );
  // Two different scopes, deliberately.
  //
  // `relation` is computed against every agent, because a grandchild must not
  // flatten into a child just because the intermediate sits in another repo —
  // and a relation names nobody.
  //
  // `parentAgentId`/`parentName` identify a specific agent, so they are
  // resolved against the addressable set only. Naming the out-of-repo parent of
  // a visible agent would hand the caller an identity it is not allowed to
  // address; an unaddressable parent is reported as null instead.
  const lineage = createLineageIndex(allAgents);
  // Self is excluded from the addressable set but is obviously not a secret
  // from itself, so the caller's own children still name their parent.
  const visibleNamesById = new Map(agents.map((a) => [a.id, a.name]));
  const self = lineage.get(agentId);
  if (self) visibleNamesById.set(self.id, self.name);

  const result: Array<{
    id: string;
    name: string;
    status: string;
    parentAgentId: string | null;
    parentName: string | null;
    launchedByAgentId?: string;
    launchedByName?: string;
    relation: AgentRelation;
    /** Set while the provider's usage limit holds the agent; status stays running. */
    blocked?: { reason: "usage_limit"; resetsAt: string | null; label: string };
  }> = [];
  for (const a of agents) {
    const rawParentId = a.parentAgentId ?? null;
    const parentName = rawParentId
      ? (visibleNamesById.get(rawParentId) ?? null)
      : null;
    const visibleParentId = parentName === null ? null : rawParentId;
    // Only reported when it says something parentAgentId does not: for a child
    // the launcher *is* the parent, and repeating it is noise in every row.
    const rawLauncherId = a.launchedByAgentId ?? null;
    const launcherName =
      rawLauncherId && rawLauncherId !== rawParentId
        ? (visibleNamesById.get(rawLauncherId) ?? null)
        : null;
    result.push({
      id: a.id,
      name: a.name,
      status: a.status,
      parentAgentId: visibleParentId,
      parentName,
      ...(launcherName && rawLauncherId
        ? { launchedByAgentId: rawLauncherId, launchedByName: launcherName }
        : {}),
      relation: relationTo(lineage, agentId, a.id),
      ...(a.usageLimit
        ? {
            blocked: {
              reason: "usage_limit" as const,
              resetsAt: a.usageLimit.resetsAt,
              label: usageLimitLabel(
                a.usageLimit.resetsAt,
                deps.now?.() ?? Date.now()
              ),
            },
          }
        : {}),
    });
  }
  return result;
}

async function handleListFiles(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  opts: { source?: string; ownerAgentId?: string }
): Promise<ListedFileItem[]> {
  const owner = await resolveReadableOwner(deps, agentId, opts.ownerAgentId);

  const filesDir = resolveFilesDir(owner.id, owner.filesDir, deps.filesRoot);
  const whereClause = opts.source
    ? `WHERE agent_id = $1 AND source = $2`
    : `WHERE agent_id = $1`;
  const params: (string | number)[] = opts.source
    ? [owner.id, opts.source]
    : [owner.id];

  const result = await deps.pool.query<{
    file_name: string;
    source: string;
    description: string | null;
    size_bytes: number;
    created_at: Date;
  }>(
    `SELECT file_name, source, description, size_bytes, created_at
     FROM files ${whereClause}
     ORDER BY created_at DESC LIMIT 100`,
    params
  );

  if (!result.rows.length) return [];
  const recipient = await deps.agentManager.getAgent(agentId);
  if (!recipient) throw new Error("Agent not found.");

  const files: ListedFileItem[] = [];
  for (const row of result.rows) {
    let filePath: string;
    try {
      filePath = await deps.agentManager.deliverSessionFile(
        recipient,
        path.join(filesDir, row.file_name),
        row.file_name,
        "reference"
      );
    } catch (err) {
      deps.appLog.warn(
        { err, agentId, ownerAgentId: owner.id, fileName: row.file_name },
        "Shared file is unavailable"
      );
      continue;
    }
    files.push({
      ownerAgentId: owner.id,
      fileName: row.file_name,
      filePath,
      source: row.source,
      description: row.description ?? null,
      sizeBytes: row.size_bytes,
      createdAt: row.created_at.toISOString(),
    });
  }
  return files;
}

async function handleDeleteFile(
  deps: CreateMcpHandlersDeps,
  agentId: string,
  fileName: string
): Promise<void> {
  const agent = await deps.agentManager.getAgent(agentId);
  if (!agent) throw new Error("Agent not found.");

  const result = await deps.pool.query<{ file_name: string }>(
    "SELECT file_name FROM files WHERE agent_id = $1 AND file_name = $2",
    [agentId, fileName]
  );
  if (result.rows.length === 0) {
    throw new Error("No file found with the given fileName for this agent.");
  }

  const storedFileName = result.rows[0].file_name;
  const filesDir = resolveFilesDir(agentId, agent.filesDir, deps.filesRoot);
  const filePath = path.join(filesDir, storedFileName);
  const resolvedFilesDir = path.resolve(filesDir);
  if (!path.resolve(filePath).startsWith(resolvedFilesDir + path.sep)) {
    throw new Error("Invalid file path.");
  }

  await unlinkPublishedFile(filePath);
  await removeImageVariants(filePath);

  await deps.pool.query(
    "DELETE FROM files WHERE agent_id = $1 AND file_name = $2",
    [agentId, storedFileName]
  );
  deps.publishUiEvent({ type: "files.changed", agentId });
}

// ---------------------------------------------------------------------------
// Thin delegation layer
// ---------------------------------------------------------------------------

export function createMcpHandlers(deps: CreateMcpHandlersDeps) {
  const personaHandlers = createPersonaHandlers({
    reportReviewerFailure: deps.reportReviewerFailure,
    pool: deps.pool,
    agentManager: deps.agentManager,
    publishUiEvent: deps.publishUiEvent,
    projectAgentForClient: deps.projectAgentForClient,
  });

  return {
    listPersonas: personaHandlers.listPersonas,
    launchPersonaAgent: personaHandlers.launchPersonaAgent,
    launchOwnerReviews: personaHandlers.launchOwnerReviews,

    listPersonalities: async () => {
      const [personalities, activeId] = await Promise.all([
        listPersonalities(deps.pool),
        getActivePersonalityId(deps.pool),
      ]);
      return { personalities, activeId };
    },

    createPersonality: async (input: { name: string; prompt: string }) => {
      try {
        return await createPersonality(deps.pool, input);
      } catch (error) {
        return normalizePersonalityDuplicateName(error);
      }
    },

    updatePersonality: (
      id: string,
      input: { name?: string; prompt?: string }
    ) =>
      updatePersonality(deps.pool, id, input)
        .catch(normalizePersonalityDuplicateName)
        .then((personality) => {
          if (!personality) throw new Error("Personality not found.");
          return personality;
        }),

    deletePersonality: (id: string) =>
      deletePersonality(deps.pool, id).then((deleted) => {
        if (!deleted) throw new Error("Personality not found.");
      }),

    setActivePersonality: async (id: string) => {
      if (!(await activatePersonality(deps.pool, id))) {
        throw new Error("Personality not found.");
      }
    },

    clearActivePersonality: () => setActivePersonalityId(deps.pool, null),

    sendNotify: (agentId: string, input: NotifyInput) =>
      handleSendNotify(deps, agentId, input),

    renameSession: (agentId: string, name: string) =>
      handleRenameSession(deps, agentId, name),

    setWorkspace: (
      agentId: string,
      input: { path: string | null; baseBranch?: string | null }
    ) => handleSetWorkspace(deps, agentId, input),

    jobComplete: (agentId: string, report: unknown) =>
      handleJobComplete(deps, agentId, report),

    jobFailed: (agentId: string, report: unknown) =>
      handleJobFailed(deps, agentId, report),

    jobNeedsInput: (agentId: string, question: string) =>
      handleJobNeedsInput(deps, agentId, question),

    jobLog: (
      agentId: string,
      input: {
        task: string;
        message: string;
        level: "debug" | "info" | "warn" | "error";
      }
    ) => handleJobLog(deps, agentId, input),

    listLaunchRunners: () => listLaunchRunners(deps.agentManager),

    listLaunchProjects: () => new ProjectStore(deps.pool).listLaunchTargets(),

    launchAgent: (agentId: string, input: LaunchAgentInput) =>
      handleLaunchAgent(deps, agentId, input),

    archiveAgent: (
      agentId: string,
      input: {
        agentId: string;
        cleanupWorktree?: WorktreeCleanupMode;
        whenResponseFinished?: () => Promise<void>;
      }
    ) => handleArchiveAgent(deps, agentId, input),

    shareFile: (agentId: string, opts: ShareFileInput) =>
      handleShareFile(deps, agentId, opts),

    listAgentsForAgent: (agentId: string, senderRepoRoot: string | null) =>
      handleListAgentsForAgent(deps, agentId, senderRepoRoot),

    listFiles: (
      agentId: string,
      opts: { source?: string; ownerAgentId?: string }
    ) => handleListFiles(deps, agentId, opts),

    deleteFile: (agentId: string, fileName: string) =>
      handleDeleteFile(deps, agentId, fileName),
  };
}
