import { validRepositorySearch } from "@dispatch/runner-protocol";
import {
  modelChoicesForRunner,
  getAgentModelAvailability,
  getReportedModelHistory,
  readStoredModelCatalog,
} from "../shared/agent-models.js";
import type { AgentType } from "../shared/agent-types.js";
import { identityKey } from "../runners/host.js";
import type { AgentManager } from "../agents/manager.js";
import { pathFromWire, type Req } from "@dispatch/runner-protocol/contract";
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { TemplateService } from "../templates/service.js";
import type { TaskService } from "../tasks/service.js";
import type { CheckoutDirectory } from "../runners/host.js";
import { placementForRunner, runnerIdForPlacement } from "../runners/host.js";
import { resolveSavedTarget, targetPlacement } from "../runners/host.js";
import type {
  RunnerAdministration,
  RunnerUpdateCoordinator,
} from "../runners/host.js";
import type { RunnerUpdateDetail, RunnerUpdateState } from "@dispatch/shared";
import { computeRunnerUpdateState } from "./runner-update-state.js";

type Target = {
  key: string;
  revision: string;
  name: string;
  id: string;
  isDefault: boolean;
  location: {
    folders: boolean;
    repositories: boolean;
    repositorySearchUrl?: string;
  };
  sources: {
    directory: boolean;
    repository: boolean;
    defaultBaseBranch: string;
  };
  engineScope: import("@dispatch/shared").EngineScope;
  launchFields: Record<string, string>;
  modelReports: "availability" | "history";
  status: string;
  updateState: RunnerUpdateState;
  updateDetail?: RunnerUpdateDetail;
};
type Project = {
  id: string;
  repoRoot: string | null;
  [field: string]: unknown;
};
export type EngineOption = {
  id: string;
  installed?: boolean;
  install?: string;
  [field: string]: unknown;
};
type Model = { id: string; effort?: unknown };
type Catalog = {
  models: Record<string, Model[]>;
  defaults?: Record<string, string>;
  availability?: unknown;
};
const ROOT = "/api/v1/launch-targets";
const keyFor = (id: string) =>
  createHash("sha256").update(`dispatch-launch-target\0${id}`).digest("hex");
const query = (values: Record<string, string | undefined>) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values))
    if (value !== undefined) params.set(name, value);
  return params.toString();
};

/** Authenticated launch reads compose shared domain operations.
 * Keys and generated read URLs are opaque to clients; runner IDs travel only
 * in the server-provided launch fields, which forms submit without inspecting.
 */
export async function registerLaunchTargetRoutes(
  app: FastifyInstance,
  deps: {
    runners: Pick<CheckoutDirectory, "for" | "managementList">;
    runnerAdmin?: Pick<RunnerAdministration, "selfUpdate">;
    updates?: Pick<RunnerUpdateCoordinator, "view">;
    software?: {
      build: { version: string; revision: string | null };
      artifacts: Pick<
        import("../server/runner-artifacts.js").RunnerArtifactSource,
        "preparationFailed" | "blocked"
      >;
    };
    agents: Pick<AgentManager, "getAgent">;
    templates: Pick<TemplateService, "getTemplate" | "listTemplates">;
    tasks: Pick<TaskService, "store">;
    projects: {
      list(): Promise<Project[]>;
      get(id: string): Promise<Project | null>;
      getRepository(id: string): Promise<{ url: string | null } | null>;
    };
    enabledAgentTypes(): Promise<string[]>;
    inventory(
      scope: Target["engineScope"]
    ): Promise<{ entries: EngineOption[] | null }>;
    operate(
      input: unknown
    ): ReturnType<
      typeof import("./engine-management.js").executeEngineOperation
    >;
    history(query: Record<string, unknown>): Promise<{
      projects: string[];
      projectOptions: Array<{ path: string; iconUrl?: string }>;
    }>;
  }
) {
  async function projectRead<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if ((error as { statusCode?: number } | null)?.statusCode) throw error;
      throw Object.assign(new Error("Failed to load project data."), {
        statusCode: 500,
      });
    }
  }
  function requireProject<T>(value: T | null | undefined): T {
    if (value == null)
      throw Object.assign(new Error("Project not found."), { statusCode: 404 });
    return value;
  }
  async function targets(): Promise<Target[]> {
    const runners = await deps.runners.managementList();
    const blocked = deps.software?.artifacts.blocked();
    const softwareBlocked = Boolean(
      blocked || deps.software?.artifacts.preparationFailed()
    );
    return runners
      .filter((runner) => !("status" in runner) || runner.status !== "revoked")
      .map((entry) => {
        const runner = deps.runners.for(placementForRunner(entry.id));
        const sources = runner.describe().capabilities.sources ?? {
          directory: false,
          repository: true,
          defaultBaseBranch: "",
        };
        const status = "status" in entry ? entry.status : "online";
        const mode =
          (entry as { updateMode?: "self" | "with-dispatch" }).updateMode ??
          "self";
        const coordinatorView =
          mode !== "with-dispatch"
            ? deps.updates?.view(
                entry.id,
                status === "offline" ? entry.health : undefined
              )
            : undefined;
        const { updateState, updateDetail } = computeRunnerUpdateState({
          status,
          updateMode: mode,
          updateRequired:
            "updateRequired" in entry ? Boolean(entry.updateRequired) : false,
          connectionRefusal: entry.connectionRefusal,
          health: entry.health,
          update: coordinatorView,
          pendingAttemptId: deps.runnerAdmin?.selfUpdate?.(entry.id)?.advert
            .pendingAttemptId,
          targetVersion: deps.software?.build.version,
          softwareBlocked,
        });
        return {
          key: keyFor(entry.id),
          revision: createHash("sha256")
            .update(
              JSON.stringify([
                entry.status,
                updateState,
                runner.connection?.state,
                runner.connection?.epoch,
                runner.describe(),
              ])
            )
            .digest("hex"),
          id: entry.id,
          isDefault: entry.isDefault,
          name: entry.name,
          status,
          updateState,
          ...(updateDetail && { updateDetail }),
          engineScope: { runnerId: entry.id },
          launchFields: entry.launchFields,
          modelReports: runner.settings.modelReports,
          sources,
          location: {
            folders: sources.directory,
            repositories: sources.repository,
            ...(entry.repositoryPicker &&
              sources.repository && {
                repositorySearchUrl: `/api/v1/runners/${encodeURIComponent(entry.id)}/repository-search`,
              }),
          },
        };
      });
  }
  const fields = (target: Target) => target.launchFields;
  const publicTarget = (target: Target) => ({
    key: target.key,
    revision: target.revision,
    name: target.name,
    status: target.status,
    updateState: target.updateState,
    ...(target.updateDetail && { updateDetail: target.updateDetail }),
    location: target.location,
    dataUrl: `${ROOT}/${target.key}`,
    engineSettingsUrl: `/settings/runners?${query({ runner: target.id })}`,
    branchesUrl: `${ROOT}/${target.key}/branches`,
    historyUrl: `${ROOT}/${target.key}/history`,
    pathInfoUrl: `/api/v1/system/path-info?${query({ runner: target.id })}`,
    pathCompletionsUrl: `/api/v1/system/path-completions?${query({ runner: target.id })}`,
    defaultBaseBranch: target.sources.defaultBaseBranch,
    launchFields: fields(target),
    selectionFields: { runner: target.id },
  });
  async function selected(request: FastifyRequest) {
    const { key } = request.params as { key: string };
    const target = (await targets()).find((t) => t.key === key);
    if (!target)
      throw Object.assign(new Error("Runner not found."), { statusCode: 404 });
    return target;
  }
  async function project(id?: string) {
    return id
      ? requireProject(await projectRead(() => deps.projects.get(id)))
      : undefined;
  }
  app.get(ROOT, async (request) => {
    const choices = await targets();
    let projectError: string | undefined;
    let repositories: Array<Project & { repository: string | null }> = [];
    if (choices.length) {
      try {
        const projects = await projectRead(() => deps.projects.list());
        repositories = await Promise.all(
          projects.map(async (p) => {
            try {
              return {
                ...p,
                repository: requireProject(
                  await projectRead(() => deps.projects.getRepository(p.id))
                ).url,
              };
            } catch (error) {
              projectError = (error as Error).message;
              return { ...p, repository: null };
            }
          })
        );
      } catch (error) {
        projectError = (error as Error).message;
      }
    }
    return {
      targets: choices.map((t) => ({
        ...publicTarget(t),
        location: {
          ...t.location,
          projects: repositories.filter(
            (p) =>
              (p.repoRoot && t.location.folders) ||
              (p.repository && t.location.repositories)
          ),
          ...(projectError && { error: projectError }),
        },
      })),
    };
  });

  // Project identity is independent of the machine supplying GitHub access.
  app.get(
    `${ROOT}/repository-search`,
    { config: { validateSuppliedAuthorization: true } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { q } = request.query as { q?: string };
      if (!validRepositorySearch(q))
        return reply
          .code(400)
          .send({ error: "Enter a repository name or owner/name." });
      const candidates = (await targets())
        .filter(
          (target) =>
            target.status === "online" &&
            target.updateState === "current" &&
            target.location.repositorySearchUrl
        )
        .sort(
          (a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))
        );
      for (const target of candidates) {
        try {
          const runner = deps.runners.for(placementForRunner(target.id));
          const account = await runner.call("github.account", {});
          if (account.status !== "signed-in") continue;
          return await runner.call("github.repositories", { query: q });
        } catch {
          // An unavailable sign-in or carrier must not hide another runner's repos.
        }
      }
      return { repositories: [] };
    }
  );

  app.get(`${ROOT}/:key/history`, async (request) => {
    const target = await selected(request);
    if (!target.location.folders) return { projects: [], projectOptions: [] };
    const q = request.query as {
      search?: string;
      limit?: string;
      candidates?: string;
    };
    const history = await deps.history({
      ...(q.search !== undefined && { search: q.search }),
      ...(q.limit !== undefined && { limit: q.limit }),
      runnerId: target.id,
    });
    const projectOptions = history.projectOptions;
    const candidates: unknown = q.candidates ? JSON.parse(q.candidates) : [];
    const folders = Array.isArray(candidates)
      ? candidates.filter(
          (candidate): candidate is string =>
            typeof candidate === "string" &&
            identityKey(
              targetPlacement({ directory: candidate }),
              candidate
            ) !== null &&
            (!q.search ||
              candidate.toLowerCase().includes(q.search.toLowerCase()))
        )
      : [];
    return {
      projects: [
        ...new Set([
          ...projectOptions.map((option) => option.path),
          ...folders,
        ]),
      ],
      projectOptions,
    };
  });

  async function savedTarget(kind: string, id: string) {
    if (kind === "agent") {
      const agent = await deps.agents.getAgent(id);
      if (!agent)
        throw Object.assign(new Error("Agent not found."), { statusCode: 404 });
      const runner = runnerIdForPlacement(agent.placement);
      const target = (await targets()).find((t) => t.id === runner);
      if (!target)
        throw Object.assign(new Error("Runner not found."), {
          statusCode: 404,
        });
      const folder = agent.workspacePath
        ? agent.gitContext?.repoRoot?.trim() || agent.workspacePath.trim()
        : agent.launchCwd?.trim() ||
          agent.gitContext?.repoRoot?.trim() ||
          agent.cwd.trim();
      const reviewFolder =
        agent.workspacePath ?? agent.worktreePath ?? agent.cwd;
      return {
        targetKey: keyFor(runner),
        projectId: agent.projectId ?? null,
        directory: target?.location.folders ? folder : "",
        reviewPreferenceKey: target?.location.folders
          ? reviewFolder
          : JSON.stringify([keyFor(runner), agent.id]),
      };
    }
    let saved;
    let inherited = false;
    let projectId: string | null | undefined;
    if (kind === "template") saved = await deps.templates.getTemplate(id);
    else if (kind === "trigger") {
      const column = await deps.tasks.store.getColumn(id);
      if (!column)
        throw Object.assign(new Error("Column not found."), {
          statusCode: 404,
        });
      const template =
        column.trigger &&
        (await deps.templates.getTemplate(column.trigger.templateId));
      projectId = column.projectId;
      const p = await project(column.projectId);
      saved = column.trigger?.location
        ? resolveSavedTarget(template?.directory ?? p?.repoRoot ?? "", {
            ...column.trigger.location,
            projectId: column.projectId,
            projectRoot: p?.repoRoot ?? undefined,
          })
        : template;
      inherited = !column.trigger?.location;
    }
    if (!saved)
      throw Object.assign(new Error("Template not found."), {
        statusCode: 404,
      });
    const idOnServer = runnerIdForPlacement(targetPlacement(saved));
    const target = (await targets()).find((t) => t.id === idOnServer);
    return {
      targetKey: keyFor(idOnServer),
      inherited,
      projectId: projectId ?? saved.projectId ?? null,
      directory: target?.location.folders ? saved.directory : "",
      locationLabel: target?.location.folders
        ? saved.directory
        : ((await project(projectId ?? saved.projectId ?? undefined))?.name ??
          target?.name ??
          ""),
      launchFields: inherited
        ? {}
        : target
          ? fields(target)
          : { runner: idOnServer },
    };
  }

  app.get(`${ROOT}/saved/templates`, async () => {
    const templates = await deps.templates.listTemplates({
      excludeJobBacked: true,
    });
    const availableTargets = await targets().catch(() => []);
    const projects = new Map<string, Promise<Project | null>>();
    return Promise.all(
      templates.map(async (template) => {
        const runnerId = runnerIdForPlacement(targetPlacement(template));
        const target = availableTargets.find((entry) => entry.id === runnerId);
        let locationLabel = target?.location.folders
          ? template.directory
          : target?.name;
        if (target && !target.location.folders && template.projectId) {
          let pending = projects.get(template.projectId);
          if (!pending) {
            const projectId = template.projectId;
            pending = Promise.resolve()
              .then(() => deps.projects.get(projectId))
              .catch(() => null);
            projects.set(projectId, pending);
          }
          const related = await pending;
          if (typeof related?.name === "string") locationLabel = related.name;
        }
        return {
          ...template,
          ...(locationLabel !== undefined && { locationLabel }),
        };
      })
    );
  });
  app.get(`${ROOT}/saved/:kind/:id`, async (request) => {
    const { kind, id } = request.params as { kind: string; id: string };
    return savedTarget(kind, id);
  });

  app.get(`${ROOT}/:key/branches`, async (request, reply) => {
    const selectedTarget = await selected(request);
    const q = request.query as { directory?: string; projectId?: string };
    let target: Req<"git.branches">["target"];
    try {
      const p = await project(q.projectId);
      if (selectedTarget.location.folders && (!p || p.repoRoot)) {
        const directory = q.directory?.trim() || p?.repoRoot;
        if (!directory) throw new Error("cwd query parameter is required.");
        target = { path: pathFromWire(directory) };
      } else {
        if (!q.projectId || !selectedTarget.location.repositories)
          throw new Error("Choose a runner and repository.");
        const repository = requireProject(
          await projectRead(() => deps.projects.getRepository(q.projectId!))
        );
        if (!repository.url)
          throw new Error("Choose a valid HTTPS repository URL.");
        target = { repository: repository.url };
      }
    } catch (error) {
      return reply
        .code((error as { statusCode?: number }).statusCode ?? 400)
        .send({ error: (error as Error).message });
    }
    try {
      const runner = deps.runners.for(placementForRunner(selectedTarget.id));
      const result = await runner.call("git.branches", { target });
      return {
        ...result,
        branches: [...result.branches].sort((a, b) => {
          if (a === result.defaultBranch) return -1;
          if (b === result.defaultBranch) return 1;
          return a.localeCompare(b);
        }),
      };
    } catch (error) {
      request.log.error(
        {
          err: error,
          runnerId: selectedTarget.id,
          projectId: q.projectId,
          target,
        },
        "Failed to list remote branches."
      );
      return reply.code(500).send({ error: "Failed to list remote branches." });
    }
  });

  app.get(`${ROOT}/:key`, async (request) => {
    const target = await selected(request);
    const q = request.query as {
      directory?: string;
      projectId?: string;
      agentType?: string;
      model?: string;
    };
    const p = await project(q.projectId);
    const requestedDirectory = p ? (p.repoRoot ?? "") : (q.directory ?? "");
    const directory = requestedDirectory;
    const settings = { enabledAgentTypes: await deps.enabledAgentTypes() };
    let engine = q.agentType ?? settings.enabledAgentTypes[0] ?? "claude";
    const inventory = await deps.inventory(target.engineScope);
    const engines = inventory;
    const engineOptions = inventory.entries;
    const agentTypes = inventory.entries
      ? settings.enabledAgentTypes.filter((id) =>
          inventory.entries!.some((entry) => entry.id === id)
        )
      : settings.enabledAgentTypes;
    if (agentTypes.length && !agentTypes.includes(engine))
      engine = agentTypes[0]!;
    const { ack } = await deps.operate({
      scope: target.engineScope,
      operation: {
        type: "model_catalog",
        engine,
        ...(q.model && { model: q.model }),
      },
    });
    if (!ack.ok || ack.capability?.type !== "model_catalog")
      throw Object.assign(
        new Error(
          (!ack.ok ? ack.error : undefined) ??
            "The runner did not return the requested engine data."
        ),
        { statusCode: 503 }
      );
    const result = ack.capability.catalog;
    const catalog: Catalog = {
      models: { [engine]: result.models },
      defaults: result.defaultModel ? { [engine]: result.defaultModel } : {},
      availability: {
        [engine]: {
          ...modelChoicesForRunner(target.id, engine as AgentType),
          unseen:
            target.modelReports === "availability"
              ? getAgentModelAvailability(engine as AgentType).unseen
              : getReportedModelHistory(target.id, engine as AgentType).unseen,
        },
      },
    };
    // A catalog can already include every model's effort choices. Schedule a
    // separate probe only for a selection whose levels are missing or stale.
    const selectedModel = q.model ?? catalog.defaults?.[engine];
    if (selectedModel)
      readStoredModelCatalog(target.id, engine as AgentType, selectedModel);
    const located = resolveSavedTarget(directory, {
      runner: target.id,
      projectId: q.projectId,
      projectRoot: p?.repoRoot ?? undefined,
    });
    const branchQuery = query({
      directory: target.location.folders ? directory : undefined,
      projectId: q.projectId,
    });
    return {
      ...publicTarget(target),
      agentTypes,
      engines,
      engineOptions,
      catalog,
      effort: catalog.models[engine]?.find(
        (m) => m.id === (q.model ?? catalog.defaults?.[engine])
      )?.effort,
      directory: target.location.folders ? directory : "",
      branchesUrl: `${ROOT}/${target.key}/branches?${branchQuery}`,
      personasUrl: `/api/v1/personas?${query({ cwd: located.directory, runner: target.id, projectId: q.projectId, type: "task" })}`,
      defaults: {
        baseBranch: p && !p.repoRoot ? "" : target.sources.defaultBaseBranch,
        preferenceKey:
          target.location.folders && !(p && !p.repoRoot)
            ? directory.trim()
            : JSON.stringify([target.key, q.projectId ?? null]),
        launchFields: fields(target),
        templateFields: target.location.folders
          ? {}
          : { directory: located.directory },
      },
    };
  });
}
