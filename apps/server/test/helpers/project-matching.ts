import { displayPath } from "@dispatch/runner-protocol/contract";
// App matching over project roots reported through the public host.
import { realpath } from "node:fs/promises";
import { resolveTilde } from "../../src/shared/lib/resolve-tilde.js";
import { runnerDirectory, controllerPlacement } from "./runner-host-public.js";
import { testCheckoutRunners } from "./public-checkout-runner.js";
import { matchProjectIdentity } from "../../src/projects/matching.js";

type Project = {
  id: string;
  name: string;
  repoRoot: string | null;
  extraRoots?: string[];
};

/** Match canonical checkouts (including linked worktrees) or contained folders. */
export async function matchingProjects(
  cwd: string,
  projects: Project[]
): Promise<Project[]> {
  if (!projects.length) return [];
  const directory = await realpath(resolveTilde(cwd));
  const observation = await runnerDirectory(testCheckoutRunners())
    .for(controllerPlacement())
    .call("path.resolve", { path: directory, projectRoot: true });
  const root =
    observation.projectRoot === null
      ? directory
      : displayPath(observation.projectRoot);
  return matchProjectIdentity(directory, root, projects, (root) =>
    realpath(root).catch(() => null)
  );
}
