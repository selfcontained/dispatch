/** Files/Git in the test fixture are data; no runner, host or engine process is launched. */
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Pool } from "pg";
import {
  RunnerCallError,
  pathFromWire,
  displayPath,
  type Res,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./fake-runner.js";
import { sessionFileBlob, sessionFileBytesBlob } from "./runner-host-public.js";
const exec = promisify(execFile);
export type ManagerMemoryState = {
  retired: Set<string>;
  launches: Map<string, string>;
};
export function managerMemoryRunner(
  pool: Pool,
  prepared: Map<string, Res<"workspace.prepare">>,
  state: ManagerMemoryState
) {
  const fake = fakeRunner({ now: () => 0 });
  const git = async (dir: string, ...args: string[]) => {
    try {
      return (
        await exec("git", ["-C", dir, ...args], { encoding: "utf8" })
      ).stdout.trim();
    } catch {
      return null;
    }
  };
  const context = async (dir: string): Promise<Res<"git.context">> => {
    const lines = await git(
      dir,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--absolute-git-dir",
      "--show-toplevel"
    );
    if (!lines) return null;
    const [common, gitDir, checkout] = lines.split("\n");
    if (!checkout) return null;
    const branch = await git(dir, "symbolic-ref", "--short", "-q", "HEAD");
    return {
      repoRoot: pathFromWire(
        path.basename(common!) === ".git" ? path.dirname(common!) : common!
      ),
      worktreePath: pathFromWire(checkout),
      worktreeName: path.basename(checkout),
      isWorktree: gitDir !== common,
      branch: branch ?? "HEAD",
    };
  };
  const row = async (id: string) =>
    (
      await pool.query<{
        cwd: string;
        worktreePath: string | null;
        workspacePath: string | null;
        launchCwd: string | null;
        preparation: { pending?: boolean } | null;
      }>(
        `SELECT cwd,worktree_path AS "worktreePath",workspace_path AS "workspacePath",launch_cwd AS "launchCwd",runner_preparation AS "preparation" FROM agents WHERE id=$1`,
        [id]
      )
    ).rows[0];
  const binding = async (id: string) => {
    if (state.retired.has(id))
      throw new RunnerCallError({
        code: "not_found",
        message: "Retired fixture binding",
      });
    const existing = prepared.get(id);
    if (existing) return existing;
    const agent = await row(id);
    if (!agent?.cwd)
      throw new RunnerCallError({
        code: "not_found",
        message: "Unknown fixture session",
      });
    const launch = agent.launchCwd ?? agent.worktreePath ?? agent.cwd;
    state.launches.set(id, launch);
    const selected = agent.workspacePath ?? agent.worktreePath ?? agent.cwd;
    const result = {
      path: pathFromWire(selected),
      moved: selected !== launch,
      origin: null,
      git: await context(selected),
    };
    if (!agent.preparation || agent.worktreePath) prepared.set(id, result);
    return result;
  };
  const directory = async (target: Req<"checkout.read">["target"]) => {
    if ("path" in target) return displayPath(target.path);
    if ("session" in target) {
      const id = String(target.session),
        selected = await binding(id);
      if (target.checkout === "icon")
        return displayPath(
          (await context(state.launches.get(id) ?? displayPath(selected.path)))
            ?.repoRoot ?? selected.path
        );
      if (
        "checkout" in target &&
        (target.checkout === "launch" || target.checkout === "owned")
      )
        return state.launches.get(id) ?? displayPath(selected.path);
      if (target.checkout === "moved" && !selected.moved)
        throw new RunnerCallError({
          code: "not_found",
          message: "No moved fixture checkout",
        });
      return displayPath(selected.path);
    }
    throw new Error("Script repository targets explicitly");
  };
  const failure = (error: unknown, boundRead = false): never => {
    const e = error as NodeJS.ErrnoException;
    throw new RunnerCallError({
      code: "failed",
      message: e.message,
      details: {
        ...(boundRead && { source: "bound-file-read" }),
        ...(e.code && { code: e.code }),
        ...(typeof e.path === "string" && { path: e.path }),
        ...(e.syscall && { syscall: e.syscall }),
      },
    });
  };
  fake.on("workspace.prepare", async (request, ctx) => {
    ctx.emit({ phase: "workspace" });
    if (!("directory" in request.source))
      throw new Error("Script non-directory preparation explicitly");
    const folder = displayPath(request.source.directory);
    await access(folder);
    state.retired.delete(String(request.session));
    state.launches.set(String(request.session), folder);
    const result = {
      path: request.source.directory,
      moved: false,
      origin: null,
      git: await context(folder),
    };
    prepared.set(String(request.session), result);
    return result;
  });
  fake.on("workspace.resume", async (request) => {
    const id = String(request.session);
    if (state.retired.has(id)) return null;
    const agent = await row(id);
    if (
      !prepared.has(id) &&
      (!agent || (agent.preparation && !agent.worktreePath))
    )
      return null;
    return binding(id);
  });
  fake.on("workspace.describe", async (request) =>
    binding(String(request.session))
  );
  fake.on("workspace.select", async (request) => {
    const id = String(request.session);
    const previous = await binding(id);
    const launch = state.launches.get(id) ?? displayPath(previous.path);
    state.launches.set(id, launch);
    const selected =
      request.path === null
        ? launch
        : await realpath(displayPath(request.path));
    if (!(await stat(selected)).isDirectory())
      throw new RunnerCallError({
        code: "not_found",
        message: "Not a fixture directory",
      });
    const next = {
      ...previous,
      path: pathFromWire(selected),
      moved: selected !== launch,
      git: await context(selected),
    };
    prepared.set(id, next);
    return next;
  });
  fake.on("session.retire", async (request) => {
    if (!request.checkoutPending) {
      prepared.delete(String(request.session));
      state.retired.add(String(request.session));
    }
    return {};
  });
  fake.on("session.stop", async () => ({}));
  fake.on("git.context", async (request) =>
    context(await directory(request.target))
  );
  fake.on("git.roots", async (request) => {
    const value = await context(await directory(request.target));
    return {
      repositoryRoot: value?.repoRoot ?? null,
      checkoutRoot: value?.worktreePath ?? null,
    };
  });
  fake.on("git.defaultBranch", async () => ({
    branch: "main",
    currentBranch: "main",
  }));
  const projectRoot = async (folder: string) => {
    if (!path.isAbsolute(folder))
      return {
        projectRootError: "Working directory must be an absolute path.",
      };
    if (!(await stat(folder).catch(() => null))?.isDirectory())
      return {
        projectRootError:
          "Working directory does not exist or is not a directory.",
      };
    try {
      const result = await exec(
        "git",
        [
          "-C",
          folder,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ],
        { encoding: "utf8" }
      );
      const common = result.stdout.trim();
      return {
        projectRoot: pathFromWire(
          path.basename(common) === ".git" ? path.dirname(common) : common
        ),
      };
    } catch (error) {
      if (
        String((error as { stderr?: string }).stderr).includes(
          "not a git repository"
        )
      )
        return { projectRoot: pathFromWire(folder) };
      return { projectRootError: (error as Error).message };
    }
  };
  fake.on("path.resolve", async (request) => {
    const resolved = request.path,
      canonical = await realpath(resolved).catch(() => null),
      info = canonical ? await stat(canonical).catch(() => null) : null;
    const value =
      canonical && info?.isDirectory() && request.git !== false
        ? await context(canonical)
        : null;
    return {
      resolvedPath: pathFromWire(resolved),
      canonicalPath: canonical ? pathFromWire(canonical) : null,
      exists: !!info,
      isDirectory: info?.isDirectory() ?? false,
      isGitRepo: !!value,
      privacyRestricted: false,
      git: value,
      projectRoot:
        request.projectRoot && canonical
          ? (value?.repoRoot ?? pathFromWire(canonical))
          : null,
      ...(request.projectRoot && (await projectRoot(canonical ?? resolved))),
      ...(request.canonical && {
        canonical: await Promise.all(
          request.canonical.map(async (dir) => {
            const canonical = await realpath(dir).catch(() => null);
            return canonical ? pathFromWire(canonical) : null;
          })
        ),
      }),
    };
  });
  fake.on("checkout.defaultFiles", async (request) => {
    const folder = await directory(request.target);
    if (await git(folder, "remote", "get-url", "origin"))
      throw new Error("Script origin default-branch file replies explicitly");
    return {
      hasOrigin: false,
      files: [],
      warnings: [],
      refreshing: false,
      updatedAt: null,
      truncated: false,
    };
  });
  fake.on("checkout.read", async (request) => {
    const folder = await directory(request.target),
      file = path.resolve(folder, request.path);
    try {
      if (request.mode === "command-manifest")
        throw new Error("Script command manifests explicitly");
      let bytes = await readFile(file);
      if (request.encoding === "utf8")
        bytes = Buffer.from(bytes.toString("utf8"));
      if (request.maxBytes !== null && bytes.length > request.maxBytes)
        throw new RunnerCallError({
          code: "too_large",
          message: "Fixture read exceeds requested byte limit",
        });
      return {
        ...("bindRoot" in request &&
          request.bindRoot && {
            root: pathFromWire(folder),
            rootIdentity: createHash("sha256").update(folder).digest("hex"),
          }),
        data: bytes.toString(request.encoding),
        digest: createHash("sha256").update(bytes).digest("hex"),
      };
    } catch (error) {
      if (error instanceof RunnerCallError) throw error;
      if (
        request.mode !== "native" &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return null;
      return failure(error, "bindRoot" in request && request.bindRoot);
    }
  });
  fake.on("checkout.list", async (request) => {
    const folder = path.resolve(await directory(request.target), request.path);
    try {
      const entries = await readdir(folder, { withFileTypes: true });
      if (request.mode === "native")
        return {
          entries: [],
          names: entries.map((entry) => entry.name),
          truncated: false,
        };
      return {
        entries: entries
          .filter((entry) => !request.filesOnly || entry.isFile())
          .map((entry) => ({
            name: entry.name,
            path: path.posix.join(request.path, entry.name),
            kind: entry.isFile()
              ? ("file" as const)
              : entry.isDirectory()
                ? ("directory" as const)
                : ("link" as const),
          })),
        truncated: false,
      };
    } catch (error) {
      return failure(error);
    }
  });
  fake.on("checkout.access", async (request) => {
    const file = path.resolve(await directory(request.target), request.path);
    try {
      await access(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return failure(error);
    }
  });
  fake.on("files.get", async (request) => {
    const bytes = await readFile(request.path);
    return {
      name: path.basename(request.path),
      size: bytes.length,
      digest: createHash("sha256").update(bytes).digest("hex"),
      blob: sessionFileBytesBlob(bytes),
    };
  });
  fake.on("files.put", async (request) => {
    const file = sessionFileBlob(request.blob);
    if (file.purpose === "prompt") await access(file.path);
    return { path: pathFromWire(file.path) };
  });
  return { ...fake, state, context };
}
