import type { TaskService } from "../tasks/service.js";
import type { PublishUiEvent } from "../server/ui-events.js";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import * as z from "zod/v4";
import {
  inferProjectRepository,
  projectRepositoryUrl,
} from "../agents/remote/repository.js";
import type { AgentManager } from "../agents/manager.js";
import {
  detectAgentIcon,
  iconTarget,
  readAgentIcon,
} from "../agents/checkout-icon.js";
import { sessionRunner } from "../agents/checkout-runner.js";
import {
  runnerDirectory,
  type CheckoutCommandRunners,
} from "../runners/directory.js";
import { defaultRunnerPlacement } from "../runners/placement.js";
import {
  pathFromWire,
  displayPath,
  type Runner,
  type ListingTarget as Target,
} from "@dispatch/runner-protocol/contract";
import { ProjectStore } from "../projects/store.js";
import { parseInput } from "../shared/lib/parse-input.js";
import { resolveTilde } from "../shared/lib/resolve-tilde.js";
import { parseUserAvatar } from "../user-avatar-settings.js";
const appearance = z.object({
  name: z.string().trim().min(1).max(80),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  iconOverride: z
    .string()
    .nullable()
    .default(null)
    .refine(
      (value) =>
        value === null ||
        parseUserAvatar({ kind: "image", dataUrl: value }) !== null,
      "Choose a valid prepared icon image."
    ),
});
/** Folder inputs to this controller belong to its own runner (D7). */
export async function resolveProjectRoot(
  input: string,
  runners: CheckoutCommandRunners = {}
): Promise<string> {
  const expanded = resolveTilde(input);
  // Prefix rather than path.resolve: preserve the kernel's symlink/.. rules.
  const absolute =
    expanded && !path.isAbsolute(expanded)
      ? `${process.cwd()}${path.sep}${expanded}`
      : expanded;
  const result = await runnerDirectory(runners)
    .for(defaultRunnerPlacement())
    .call("path.resolve", { path: absolute, git: false, projectRoot: true });
  if (result.projectRootError !== undefined) {
    let message = result.projectRootError;
    const suffix = ` '${absolute}'`;
    // Node names realpath; Bun names its lstat. Keep the native label and
    // the path spelling main passed, despite anchoring the RPC request.
    if (
      absolute !== expanded &&
      /^[A-Z][A-Z0-9_]+: .*?, (?:realpath|lstat) '/.test(message) &&
      message.endsWith(suffix)
    )
      message = message.slice(0, -suffix.length) + ` '${expanded}'`;
    throw new Error(message);
  }
  if (result.projectRoot === null)
    throw new Error("Runner did not return a project root.");
  return displayPath(result.projectRoot);
}

const MAX_ICON_BYTES = 2 * 1024 * 1024;

function iconMime(icon: string) {
  const ext = path.extname(icon).toLowerCase();
  return ext === ".svg"
    ? "image/svg+xml"
    : ext === ".png"
      ? "image/png"
      : "image/x-icon";
}

/** The icon in a checkout as its runner reads it, with main's limits. */
async function readCheckoutIcon(runner: Runner, target: Target) {
  try {
    const icon = await detectAgentIcon(runner, target);
    if (!icon) return null;
    const bytes = await readAgentIcon(runner, target, icon);
    if (
      !Buffer.isBuffer(bytes) ||
      !bytes.length ||
      bytes.length > MAX_ICON_BYTES
    )
      return null;
    return { bytes, mime: iconMime(icon), path: icon };
  } catch {
    return null;
  }
}

type IconAgents = Pick<AgentManager, "getAgent" | "checkoutReadRunners">;

/**
 * A project's repository icon, read through its runner: a folder on the
 * runner that holds it; a project with no folder through its newest agent's
 * launch checkout on that agent's runner, the agent main's folder history
 * links a folder's icon through.
 */
async function readProjectIcon(
  pool: Pool,
  agents: IconAgents | undefined,
  project: { id?: string; repoRoot: string | null }
) {
  const runners = agents?.checkoutReadRunners() ?? {};
  if (project.repoRoot) {
    const folder = resolveTilde(project.repoRoot);
    return readCheckoutIcon(
      runnerDirectory(runners).for(defaultRunnerPlacement()),
      {
        path: pathFromWire(folder),
      }
    );
  }
  if (!agents || !project.id) return null;
  const newest = (
    await pool.query<{ id: string }>(
      "SELECT id FROM agents WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1",
      [project.id]
    )
  ).rows[0];
  const agent = newest && (await agents.getAgent(newest.id));
  if (!agent) return null;
  return readCheckoutIcon(sessionRunner(runners, agent), iconTarget(agent));
}

export async function registerProjectRoutes(
  app: FastifyInstance,
  {
    pool,
    publishUiEvent,
    taskService,
    agents,
  }: {
    pool: Pool;
    /** Reads a folderless project's icon through its newest agent. */
    agents?: IconAgents;
    publishUiEvent: PublishUiEvent;
    taskService: Pick<
      TaskService,
      "taskIdsForProject" | "cleanupProjectAttachments"
    >;
  }
) {
  const store = new ProjectStore(pool);
  app.get("/api/v1/projects/merge-reports", async () => {
    const result =
      await pool.query(`SELECT key AS id, value::jsonb->>'summary' AS summary,
      value::jsonb ? 'dismissed' AS dismissed FROM settings WHERE key LIKE 'project-merge:%' ORDER BY updated_at, key`);
    return result.rows;
  });
  app.post<{ Params: { id: string } }>(
    "/api/v1/projects/merge-reports/:id/dismiss",
    async (request, reply) => {
      await pool.query(
        `UPDATE settings SET value = (value::jsonb || '{"dismissed":true}'::jsonb)::text
      WHERE key = $1 AND key LIKE 'project-merge:%'`,
        [request.params.id]
      );
      return reply.code(204).send();
    }
  );
  const snapshotRepositoryIcon = async (project: {
    id: string;
    repoRoot: string | null;
    iconOverride: string | null;
  }) => {
    if (project.iconOverride) return;
    const icon = await readProjectIcon(pool, agents, project);
    if (icon)
      await pool.query(
        "UPDATE projects SET icon_data=$2, icon_mime=$3 WHERE id=$1",
        [project.id, icon.bytes, icon.mime]
      );
  };
  app.get<{ Querystring: { repository?: string } }>(
    "/api/v1/projects",
    async (request, reply) => {
      const projects = await store.list();
      if (request.query.repository === undefined) return projects;
      let repository: string;
      try {
        repository = projectRepositoryUrl(request.query.repository);
      } catch {
        return reply
          .code(400)
          .send({ error: "Choose a valid HTTPS repository URL." });
      }
      const matches = await Promise.all(
        projects.map(async (project) =>
          (await store.getRepository(project.id))?.url === repository
            ? project
            : null
        )
      );
      return matches.filter((project) => project !== null);
    }
  );
  app.get<{ Params: { id: string } }>(
    "/api/v1/projects/:id",
    async (request, reply) => {
      return (
        (await store.get(request.params.id)) ??
        reply.code(404).send({ error: "Project not found." })
      );
    }
  );
  app.get<{ Params: { id: string } }>(
    "/api/v1/projects/:id/repository",
    async (request, reply) => {
      return (
        (await store.getRepository(request.params.id)) ??
        reply.code(404).send({ error: "Project not found." })
      );
    }
  );
  app.get<{ Querystring: { repoRoot?: string; projectId?: string } }>(
    "/api/v1/projects/icon-preview",
    async (request, reply) => {
      const saved = request.query.projectId
        ? await store.get(request.query.projectId)
        : null;
      if (!saved && !request.query.repoRoot?.trim())
        return { dataUrl: null, path: null, source: null };
      // Preview the same canonical checkout that Create will persist. Invalid
      // in-progress input simply has no preview; saved offline icons still work.
      const root =
        saved?.repoRoot ??
        (await resolveProjectRoot(
          request.query.repoRoot!,
          agents?.checkoutReadRunners() ?? {}
        ).catch(() => null));
      const icon =
        saved || root
          ? await readProjectIcon(pool, agents, saved ?? { repoRoot: root })
          : null;
      if (icon)
        return {
          dataUrl: `data:${icon.mime};base64,${icon.bytes.toString("base64")}`,
          path: icon.path,
          source: "repository",
        };
      if (saved) {
        const cached = (
          await pool.query(
            "SELECT icon_data, icon_mime FROM projects WHERE id=$1",
            [saved.id]
          )
        ).rows[0];
        if (cached?.icon_data && cached.icon_mime)
          return {
            dataUrl: `data:${cached.icon_mime};base64,${cached.icon_data.toString("base64")}`,
            path: null,
            source: "saved",
          };
      }
      return { dataUrl: null, path: null, source: null };
    }
  );
  app.post("/api/v1/projects", async (request, reply) => {
    const byRepository =
      request.body != null &&
      typeof request.body === "object" &&
      "repository" in request.body;
    const input = parseInput(
      byRepository
        ? appearance.extend({
            repoRoot: z.undefined(),
            repository: z.string().trim().min(1),
          })
        : appearance.extend({
            repoRoot: z.string().min(1),
            repository: z.undefined(),
          }),
      request.body,
      reply
    );
    if (!input) return;
    try {
      const repoRoot = input.repoRoot
        ? await resolveProjectRoot(
            input.repoRoot,
            agents?.checkoutReadRunners() ?? {}
          )
        : null;
      const repository =
        input.repository !== undefined
          ? projectRepositoryUrl(input.repository)
          : repoRoot &&
            (await inferProjectRepository(
              repoRoot,
              agents?.checkoutReadRunners() ?? {}
            ));
      const result = await store.create({ ...input, repoRoot, repository });
      await snapshotRepositoryIcon(result);
      publishUiEvent({ type: "project.changed" });
      return result;
    } catch (error) {
      const { code, constraint } = error as {
        code?: string;
        constraint?: string;
      };
      return reply.code(code === "23505" ? 409 : 400).send({
        error:
          code === "23505"
            ? constraint === "projects_repository_key"
              ? "This repository already has a project."
              : "This folder already has a project."
            : input.repository !== undefined
              ? "Choose a valid HTTPS repository URL."
              : "Choose an existing folder.",
      });
    }
  });
  app.patch<{ Params: { id: string } }>(
    "/api/v1/projects/:id",
    async (request, reply) => {
      const input = parseInput(
        appearance.extend({ repoRoot: z.string().optional() }),
        request.body,
        reply
      );
      if (!input) return;
      const existing = await store.get(request.params.id);
      if (!existing)
        return reply.code(404).send({ error: "Project not found." });
      const folder = input.repoRoot?.trim() ? input.repoRoot : undefined;
      let repoRoot: string | undefined;
      if (folder && existing.repoRoot && folder !== existing.repoRoot)
        return reply
          .code(400)
          .send({ error: "This project already has a folder." });
      if (folder && !existing.repoRoot) {
        try {
          repoRoot = await resolveProjectRoot(
            folder,
            agents?.checkoutReadRunners() ?? {}
          );
        } catch {
          return reply.code(400).send({ error: "Choose an existing folder." });
        }
        const repository = await store.getRepository(existing.id);
        const origin = await inferProjectRepository(
          repoRoot,
          agents?.checkoutReadRunners() ?? {}
        );
        if (
          !repository?.url ||
          !origin ||
          projectRepositoryUrl(origin) !== projectRepositoryUrl(repository.url)
        )
          return reply.code(400).send({
            error: "Folder repository does not match this project.",
          });
      }
      let result;
      try {
        result = await store.update(request.params.id, { ...input, repoRoot });
      } catch (error) {
        if ((error as { code?: string }).code !== "23505") throw error;
        return reply
          .code(409)
          .send({ error: "This folder already has a project." });
      }
      if (!result && (await store.get(request.params.id)))
        return reply
          .code(409)
          .send({ error: "This project already has a folder." });
      if (result) {
        await snapshotRepositoryIcon(result);
        publishUiEvent({ type: "project.changed" });
      }
      return result ?? reply.code(404).send({ error: "Project not found." });
    }
  );
  app.delete<{ Params: { id: string } }>(
    "/api/v1/projects/:id",
    async (request, reply) => {
      const taskIds = await taskService.taskIdsForProject(request.params.id);
      if (!(await store.delete(request.params.id)))
        return reply.code(404).send({ error: "Project not found." });
      await taskService.cleanupProjectAttachments(taskIds);
      publishUiEvent({ type: "project.changed" });
      return { ok: true };
    }
  );
  app.get<{ Params: { id: string } }>(
    "/api/v1/projects/:id/icon",
    async (request, reply) => {
      const project = await store.get(request.params.id);
      if (!project) return reply.code(404).send();
      reply.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'"
      );
      reply.header("X-Content-Type-Options", "nosniff");
      if (project.iconOverride?.startsWith("data:")) {
        const avatar = parseUserAvatar({
          kind: "image",
          dataUrl: project.iconOverride,
        });
        if (avatar?.kind === "image") {
          const [prefix, encoded] = avatar.dataUrl.split(",");
          return reply
            .header("Cache-Control", "private, max-age=86400")
            .type(prefix!.slice(5).split(";")[0]!)
            .send(Buffer.from(encoded!, "base64"));
        }
      }
      // Keep a durable copy: repo files can disappear during branch switches or
      // when a checkout is unavailable. Project identity should not disappear.
      const cached = (
        await pool.query<{
          icon_data: Buffer | null;
          icon_mime: string | null;
        }>("SELECT icon_data, icon_mime FROM projects WHERE id=$1", [
          project.id,
        ])
      ).rows[0];
      if (cached?.icon_data && cached.icon_mime) {
        return reply
          .header("Cache-Control", "private, max-age=86400")
          .type(cached.icon_mime)
          .send(cached.icon_data);
      }
      const icon = await readProjectIcon(pool, agents, project);
      if (!icon) return reply.code(404).send();
      await pool.query(
        "UPDATE projects SET icon_data=$2, icon_mime=$3 WHERE id=$1",
        [project.id, icon.bytes, icon.mime]
      );
      return reply
        .header("Cache-Control", "private, max-age=86400")
        .type(icon.mime)
        .send(icon.bytes);
    }
  );
}
