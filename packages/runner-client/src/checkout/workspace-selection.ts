import path from "node:path";
import {
  displayPath,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";

// Main also trims a trailing backslash on POSIX.
function normalizedDirectory(value: string) {
  const resolved = path.resolve(value);
  return resolved.replace(/[\\/]+$/, "") || resolved;
}

/** Project the in-process path probe into main's workspace selection result. */
export async function selectWorkspaceFromResolution(
  home: string,
  requested: string,
  resolvePath: (
    raw: string,
    options: Omit<Req<"path.resolve">, "path">
  ) => Promise<Res<"path.resolve">>,
  invalidWorkspace: (message: string) => Error
) {
  const found = await resolvePath(requested, { canonical: [home] }).catch(
    () => null
  );
  if (!found?.exists) throw invalidWorkspace(requested + " does not exist.");
  if (!found.isDirectory)
    throw invalidWorkspace(requested + " is not a directory.");
  const canonical = found.canonicalPath
    ? displayPath(found.canonicalPath)
    : requested;
  const directory = normalizedDirectory(canonical);
  // A literal final backslash in a POSIX name changes the directory main probes.
  const facts =
    directory === canonical ? found : await resolvePath(directory, {});
  if (facts.gitFailed)
    throw invalidWorkspace("Could not read git state in " + directory + ".");
  const workspace = facts.git ? displayPath(facts.git.worktreePath) : directory;
  const canonicalHome = found.canonical?.[0];
  return {
    path: workspace,
    moved:
      workspace !==
      normalizedDirectory(canonicalHome ? displayPath(canonicalHome) : home),
    repoRoot: facts.git ? displayPath(facts.git.repoRoot) : null,
  };
}
