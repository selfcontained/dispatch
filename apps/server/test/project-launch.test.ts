import { expect, it, vi } from "vitest";
import { managerFixture } from "./helpers/agent-manager.js";
import {
  controllerPlacement,
  placementForRunner,
} from "./helpers/runner-host-public.js";

// A launch that names its project starts from the project, as the UI's
// project choice does, never from its launcher's folder or checkout.

const REPOSITORY = "https://github.com/org/repo";

function fixture(
  launcher: Record<string, unknown>,
  project: { repo_root: string | null; repository: string | null }
) {
  const query = vi.fn(async (sql: string) => ({
    rows: sql.includes("runner_preparation")
      ? [
          {
            runner_preparation: {
              source: { repository: REPOSITORY, checkout: { kind: "default" } },
              copyIgnored: [],
              installDependencies: false,
            },
          },
        ]
      : sql.includes("FROM projects WHERE id")
        ? [project]
        : [],
  }));
  return managerFixture({
    config: { agentRuntime: "acp" },
    getAgent: vi.fn(async () => launcher),
    pool: { query },
    resolveLaunchPath: vi.fn(() => {
      throw new Error("must not resolve the launcher's folder");
    }),
  });
}

it.each([
  ["Local", controllerPlacement()],
  ["a runner", placementForRunner("runner_fixture")],
])(
  "launches an independent agent on %s from a repository project, not the launcher's checkout",
  async (_label, placement) => {
    const launcher = {
      id: "agt_launcher",
      cwd: "/launcher",
      projectId: "proj_launcher",
      placement,
    };
    const manager = fixture(launcher, {
      repo_root: null,
      repository: REPOSITORY,
    });
    const input = {
      cwd: "",
      type: "codex",
      placement,
      projectId: "proj_repo",
      fromProject: true,
      launchedByAgentId: launcher.id,
    };
    const target = await manager.resolveCreateTarget(input, {});
    expect(target).toMatchObject({
      checkoutOwner: null,
      projectRepository: REPOSITORY,
      launcherDirectory: undefined,
    });
    // A managed checkout of the project's repository on either runner.
    expect(target.repositorySource || !target.directorySource).toBe(true);
    expect(input.projectId).toBe("proj_repo");
    expect(input.cwd).toBe("");
  }
);

it("borrows the launcher's checkout when the launch names no project", async () => {
  const placement = placementForRunner("runner_fixture");
  const launcher = {
    id: "agt_launcher",
    cwd: "/launcher",
    projectId: "proj_launcher",
    placement,
  };
  const manager = fixture(launcher, {
    repo_root: null,
    repository: REPOSITORY,
  });
  const target = await manager.resolveCreateTarget(
    {
      cwd: "",
      type: "codex",
      placement,
      launchedByAgentId: launcher.id,
    },
    {}
  );
  expect(target.checkoutOwner).toBe(launcher);
});

it("starts a same-project child at its Local project folder, not the parent's", async () => {
  const placement = controllerPlacement();
  const parent = {
    id: "agt_parent",
    cwd: "/parent-worktree",
    projectId: "proj_folder",
    placement,
  };
  const manager = fixture(parent, { repo_root: "/project", repository: null });
  const input = {
    cwd: "",
    type: "codex",
    placement,
    projectId: "proj_folder",
    fromProject: true,
    parentAgentId: parent.id,
    launchedByAgentId: parent.id,
  };
  const target = await manager.resolveCreateTarget(input, {});
  expect(target).toMatchObject({
    checkoutOwner: null,
    projectRoot: "/project",
    repositorySource: false,
  });
  expect(input.cwd).toBe("/project");
  expect(input.projectId).toBe("proj_folder");
});

it("gives a same-project child on a runner a fresh checkout of its project", async () => {
  const placement = placementForRunner("runner_fixture");
  const parent = {
    id: "agt_parent",
    cwd: "/parent",
    projectId: "proj_repo",
    placement,
  };
  const manager = fixture(parent, {
    repo_root: null,
    repository: REPOSITORY,
  });
  const input = {
    cwd: "",
    type: "codex",
    placement,
    projectId: "proj_repo",
    fromProject: true,
    parentAgentId: parent.id,
    launchedByAgentId: parent.id,
  };
  const target = await manager.resolveCreateTarget(input, {});
  expect(target).toMatchObject({
    checkoutOwner: null,
    directorySource: false,
    projectRepository: REPOSITORY,
  });
  expect(input.projectId).toBe("proj_repo");
});
