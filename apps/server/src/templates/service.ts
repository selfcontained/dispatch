import { resolveSavedDirectory } from "../runners/saved-directory.js";
import { defaultRunnerId, defaultRunnerPlacement } from "../runners/host.js";
import { sameRunner } from "@dispatch/runner-protocol/contract";
import { runnerIdForPlacement } from "../runners/host.js";
import {
  resolveSavedTarget,
  requestedRunnerPlacement,
  savedLaunchTarget,
  storedLocation,
  targetPlacement,
} from "../runners/host.js";
import type { Effort } from "@dispatch/shared";
import { validateAgentEffort } from "../shared/agent-effort.js";
import { ProjectStore } from "../projects/store.js";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import type { SeedFileInput } from "../agents/file-seed.js";
import type { AgentManager } from "../agents/manager.js";
import type { AgentRecord } from "../agents/types.js";
import type { AgentType } from "../agent-type-settings.js";
import {
  savedPersonaScope,
  type SavedPersonaScope,
} from "../personas/persona-scope.js";
import { resolvePersona } from "../personas/resolve.js";
import { sanitizeAgentName } from "../shared/lib/agent-strings.js";
import { renderTemplatePrompt } from "./launch-prompt.js";
import {
  applyAgentConfigDefaults,
  assertModelSelectable,
  modelScopeFor,
  resolveAgentModelForUpdate,
} from "../shared/agent-models.js";
import {
  TemplateStore,
  type AddTemplateInput,
  type TemplateRecord,
} from "./store.js";
import { resolveTemplateLaunch } from "./resolve-launch.js";
import { templateWorktreeConfig } from "./worktree-config.js";
import { assertAccessCeiling } from "../shared/access-ceiling.js";

export type LaunchTemplateInput = {
  /** Internal validated task snapshot; never accepted from HTTP/MCP input. */
  resolvedTemplate?: TemplateRecord;
  name?: string;
  templateId: string;
  args?: Record<string, string>;
  directory?: string;
  agentType?: AgentType;
  /** Per-launch override. Undefined keeps the template's saved model; null
   * forces the CLI default. */
  model?: string | null;
  effort?: Effort | null;
  startupFiles?: SeedFileInput[];
  /** Raw startup links, recorded as link attachments on the launch post. */
  startupLinks?: string[];
  /** Text appended after the rendered prompt, before any self-improve footer. */
  appendix?: string;
  /** Files the appendix names by path, handed to the session at start. */
  startupReferences?: Array<{ source: string; name: string }>;
  /**
   * The project the agent joins. A project template always launches into its
   * own; a projectless one launches into this one when given.
   */
  projectId?: string | null;
};

export type LaunchResult = {
  agent: AgentRecord;
  templateId: string;
  templateName: string;
};

export class TemplateService {
  readonly store: TemplateStore;
  readonly projects: ProjectStore;

  constructor(
    pool: Pool,
    private readonly agentManager: AgentManager,
    private readonly logger: FastifyBaseLogger
  ) {
    this.store = new TemplateStore(pool);
    this.projects = new ProjectStore(pool);
  }

  private async resolveDirectory(
    directory: string,
    target: { runner?: string }
  ): Promise<string> {
    if (!directory) return directory;
    const placement =
      requestedRunnerPlacement(target) ?? defaultRunnerPlacement();
    if (directory.startsWith("/"))
      return resolveSavedDirectory(directory, placement, {});
    const runners = this.agentManager.checkoutReadRunners();
    return resolveSavedDirectory(directory, placement, runners);
  }

  async addTemplate(
    input: AddTemplateInput,
    callerFullAccess?: boolean,
    personaScope: SavedPersonaScope = savedPersonaScope(this.agentManager),
    /** Internal, from the record being copied; never from HTTP/MCP input. */
    savedModel?: string | null
  ): Promise<TemplateRecord> {
    if (input.agentType === "opencode") input = { ...input, fullAccess: true };
    assertAccessCeiling(input.fullAccess ?? false, callerFullAccess);
    let projectRoot: string | undefined;
    if (input.projectId) {
      const project = await this.projects.get(input.projectId);
      if (!project) throw new Error("Project not found.");
      projectRoot = project.repoRoot ?? undefined;
    }
    input = {
      ...input,
      directory: await this.resolveDirectory(input.directory, input),
    };
    const target = resolveSavedTarget(input.directory, {
      ...input,
      projectId: input.projectId,
      projectRoot,
    });
    if (input.directory === "" && !input.projectId)
      throw new Error("Template directory is required.");
    if (input.persona)
      await resolvePersona(
        personaScope({
          cwd: target.directory,
          projectRoot,
          placement: targetPlacement(target),
          repository: input.projectId
            ? async () =>
                (await this.projects.getRepository(input.projectId!))?.url
            : null,
        }),
        input.persona,
        "task"
      );
    const scope = await modelScopeFor(
      targetPlacement(target),
      input.agentType ?? "claude",
      { model: input.model, effort: input.effort }
    );
    const template = await this.store.createTemplate(
      {
        projectId: input.projectId ?? null,
        name: input.name.trim(),
        directory: target.directory,
        description: input.description ?? null,
        prompt: input.prompt ?? null,
        ...applyAgentConfigDefaults(input, savedModel, scope),
        effort: validateAgentEffort(
          input.agentType ?? "claude",
          input.effort,
          input.model,
          scope
        ),
        callable: input.callable ?? true,
        allowFiles: input.allowFiles ?? true,
        selfImprove: input.selfImprove ?? false,
      },
      target[storedLocation]
    );
    this.logger.info(
      { templateId: template.id, name: template.name },
      "Template added"
    );
    return template;
  }

  /** Copy the persisted record only; callers cannot supply draft configuration.
   * Creation owns validation, defaults, fresh identity and timestamps. No launch
   * or job/task/trigger relationship is part of creating a template.
   */
  async duplicateTemplate(
    id: string,
    name: string,
    callerFullAccess?: boolean
  ): Promise<TemplateRecord> {
    const source = await this.store.getTemplate(id);
    if (!source) throw new Error(`Template "${id}" not found.`);
    const {
      id: _id,
      createdAt: _createdAt,
      updatedAt: _updatedAt,
      ...config
    } = source;
    return this.addTemplate(
      {
        ...config,
        name,
        runner: runnerIdForPlacement(targetPlacement(source)),
      },
      callerFullAccess,
      undefined,
      source.model
    );
  }

  async updateTemplate(
    id: string,
    input: Partial<AddTemplateInput>,
    callerFullAccess?: boolean,
    personaScope: SavedPersonaScope = savedPersonaScope(this.agentManager)
  ): Promise<TemplateRecord> {
    const existing = await this.store.getTemplate(id);
    if (!existing) throw new Error(`Template "${id}" not found.`);
    if ((input.agentType ?? existing.agentType) === "opencode")
      input = { ...input, fullAccess: true };
    assertAccessCeiling(
      existing.fullAccess || input.fullAccess === true,
      callerFullAccess
    );
    const projectId =
      input.projectId === undefined ? existing.projectId : input.projectId;
    let projectRoot: string | undefined;
    if (projectId) {
      const project = await this.projects.get(projectId);
      if (!project) throw new Error("Project not found.");
      projectRoot = project.repoRoot ?? undefined;
    }
    if (input.directory !== undefined)
      input = {
        ...input,
        directory: await this.resolveDirectory(input.directory, {
          ...input,
          runner:
            input.runner ?? runnerIdForPlacement(targetPlacement(existing)),
        }),
      };
    const target = resolveSavedTarget(input.directory ?? existing.directory, {
      ...input,
      previous: existing,
      projectId,
      projectRoot,
    });
    if (input.directory === "" && !projectId)
      throw new Error("Template directory is required.");
    const targetChanged =
      Boolean(input.directory) ||
      projectId !== existing.projectId ||
      target.directory !== existing.directory ||
      !sameRunner(targetPlacement(target), targetPlacement(existing));
    const persona =
      input.persona !== undefined ? input.persona : existing.persona;
    if (
      persona &&
      (persona !== existing.persona ||
        projectId !== existing.projectId ||
        target.directory !== existing.directory ||
        !sameRunner(targetPlacement(target), targetPlacement(existing)))
    )
      await resolvePersona(
        personaScope({
          cwd: target.directory,
          projectRoot,
          placement: targetPlacement(target),
          repository: projectId
            ? async () => (await this.projects.getRepository(projectId))?.url
            : null,
        }),
        persona,
        "task"
      );
    const updates: Parameters<TemplateStore["updateTemplate"]>[1] = {};
    if (input.persona !== undefined) updates.persona = input.persona;
    if (input.projectId !== undefined) updates.projectId = input.projectId;
    if (input.name !== undefined) updates.name = input.name.trim();
    if (input.description !== undefined)
      updates.description = input.description;
    if (targetChanged) Object.assign(updates, target);
    if (input.prompt !== undefined) updates.prompt = input.prompt;
    const scope = await modelScopeFor(
      targetPlacement(target),
      input.agentType ?? existing.agentType,
      {
        model:
          input.model !== undefined
            ? input.model
            : input.agentType && input.agentType !== existing.agentType
              ? null
              : existing.model,
        effort:
          input.effort !== undefined
            ? input.effort
            : input.agentType && input.agentType !== existing.agentType
              ? null
              : existing.effort,
      }
    );
    const nextModel = resolveAgentModelForUpdate({
      inputAgentType: input.agentType,
      inputModel: input.model,
      existingAgentType: existing.agentType,
      existingModel: existing.model,
      scope,
    });
    const nextEffort = validateAgentEffort(
      input.agentType ?? existing.agentType,
      input.effort !== undefined
        ? input.effort
        : input.agentType && input.agentType !== existing.agentType
          ? null
          : existing.effort,
      nextModel,
      scope
    );
    if (input.effort !== undefined || nextEffort !== existing.effort)
      updates.effort = nextEffort;

    if (input.agentType !== undefined) updates.agentType = input.agentType;
    if (nextModel !== existing.model || input.model !== undefined)
      updates.model = nextModel;
    if (input.useWorktree !== undefined)
      updates.useWorktree = input.useWorktree;
    if (input.baseBranch !== undefined) updates.baseBranch = input.baseBranch;
    if (input.branchName !== undefined) updates.branchName = input.branchName;
    if (input.fullAccess !== undefined) updates.fullAccess = input.fullAccess;
    if (input.callable !== undefined) updates.callable = input.callable;
    if (input.allowFiles !== undefined) updates.allowFiles = input.allowFiles;
    if (input.selfImprove !== undefined)
      updates.selfImprove = input.selfImprove;

    const updated = await this.store.updateTemplate(id, updates);
    this.logger.info(
      { templateId: updated.id, name: updated.name },
      "Template updated"
    );
    return updated;
  }

  async removeTemplate(id: string): Promise<TemplateRecord> {
    const hasJobs = await this.store.hasJobsReferencing(id);
    if (hasJobs) {
      throw new Error(
        `Cannot delete template — it is referenced by one or more jobs. Delete the jobs first.`
      );
    }
    const removed = await this.store.deleteTemplate(id);
    this.logger.info(
      { templateId: removed.id, name: removed.name },
      "Template removed"
    );
    return removed;
  }

  async listTemplates(filter?: {
    callable?: boolean;
    excludeJobBacked?: boolean;
  }): Promise<TemplateRecord[]> {
    return await this.store.listTemplates(filter);
  }

  async getTemplate(id: string): Promise<TemplateRecord | null> {
    return await this.store.getTemplate(id);
  }

  async getTemplateByName(
    directory: string,
    name: string,
    runner = defaultRunnerId()
  ): Promise<TemplateRecord | null> {
    return await this.store.getTemplateByDirectoryAndName(
      directory,
      name,
      runner
    );
  }

  async launchTemplate(input: LaunchTemplateInput): Promise<LaunchResult> {
    const stored =
      input.resolvedTemplate ??
      (await this.store.getTemplate(input.templateId));
    // A task's snapshot was checked when its choice was saved.
    if (stored && !input.resolvedTemplate) {
      const type = input.agentType ?? stored.agentType;
      assertModelSelectable(
        type,
        input.model,
        type === stored.agentType ? stored.model : null
      );
    }
    const template = stored
      ? await resolveTemplateLaunch(
          stored,
          input,
          input.directory && input.directory !== stored.directory
            ? defaultRunnerPlacement()
            : targetPlacement(stored)
        )
      : null;
    if (!template) {
      throw new Error(`Template ${input.templateId} not found.`);
    }

    const resolvedType = template.agentType;
    const resolvedModel = template.model ?? undefined;

    // A launch needs something to send or stand on: the saved prompt, the
    // caller's appendix (a task's briefing), or a persona's instructions.
    const hasPrompt = !!template.prompt?.trim();
    const hasAppendix = !!input.appendix?.trim();
    if (!hasPrompt && !hasAppendix && !template.persona) {
      throw new Error(
        `Template "${template.name}" has no prompt, persona, or task to launch with. Add a prompt or a persona, or launch it from a task (the task becomes its prompt).`
      );
    }
    if (
      !template.allowFiles &&
      ((input.startupFiles && input.startupFiles.length > 0) ||
        (input.startupLinks && input.startupLinks.length > 0))
    ) {
      throw new Error(
        `Template "${template.name}" does not allow file attachments.`
      );
    }

    // Without a saved prompt the appendix (a task's briefing) is the whole
    // prompt; with neither, the persona's instructions stand on their own.
    const finalPrompt = hasPrompt
      ? renderTemplatePrompt(
          { ...template, prompt: template.prompt ?? "" },
          input.args ?? {},
          input.appendix
        )
      : hasAppendix
        ? input.appendix
        : undefined;

    if (input.directory)
      input = {
        ...input,
        directory: await this.resolveDirectory(input.directory, {
          runner: runnerIdForPlacement(targetPlacement(template)),
        }),
      };
    if (
      template.projectId &&
      input.directory &&
      input.directory !== template.directory
    )
      throw new Error("Project template directory cannot be overridden.");
    const target =
      input.directory && input.directory !== template.directory
        ? {
            ...template,
            ...resolveSavedTarget(input.directory, {
              projectId: template.projectId,
            }),
          }
        : template;
    const launch = {
      name: input.name?.trim() || sanitizeAgentName(template.name),
      type: resolvedType,
      model: resolvedModel,
      effort: template.effort,
      persona: template.persona ?? undefined,
      ...savedLaunchTarget(target),
      initialPrompt: finalPrompt,
      launchContext: {
        links: input.startupLinks ?? [],
      },
      fullAccess: template.fullAccess,
      ...templateWorktreeConfig(template),
      initialFiles: input.startupFiles ?? [],
      startupReferences: input.startupReferences,
      templateId: template.id,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    };
    const agent = await this.agentManager.createAgent(launch);

    this.logger.info(
      {
        templateId: template.id,
        templateName: template.name,
        agentId: agent.id,
      },
      "Template launched"
    );

    return {
      agent,
      templateId: template.id,
      templateName: template.name,
    };
  }
}
