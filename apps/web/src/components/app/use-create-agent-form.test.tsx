import { localAgentPlacement } from "@/test-utils/__fixtures__/agent-placement";
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { waitFor } from "@/test-utils/wait-for";
import { createStore, Provider as JotaiProvider } from "jotai";
import type { ClipboardEvent, FormEvent, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONTEXT_PROMPT_ID,
  CWD_HISTORY_KEY,
  LAST_USED_TYPE_KEY,
} from "@/components/app/create-agent-dialog-utils";
import type { Agent } from "@/components/app/types";
import type { AgentType } from "@/lib/agent-types";
import {
  createAgentEffortPrefAtom,
  createAgentLastCwdAtomFamily,
  createAgentModelPrefAtom,
  createAgentLocationPrefAtom,
  createPersonaPrefAtom,
  createBaseBranchPrefAtom,
  createFullAccessPrefAtom,
  createNewBranchPrefAtom,
  createUseWorktreePrefAtom,
} from "@/lib/store";

import { useCreateAgentForm } from "./use-create-agent-form";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const { api } = await import("@/lib/api");
const { toast } = await import("@/components/ui/toast");
const apiMock = vi.mocked(api);
const toastErrorMock = vi.mocked(toast.error);

const createdAgent = {
  id: "agt_new",
  name: "created",
  type: "claude",
  status: "creating",
  placement: localAgentPlacement,
  cwd: "/repo/app",
  worktreePath: null,
  worktreeBranch: null,
  agentArgs: [],
  model: null,
  fullAccess: false,
  filesDir: null,
  createdAt: "2026-07-31T00:00:00.000Z",
  updatedAt: "2026-07-31T00:00:00.000Z",
} as Agent;

let queryClient: QueryClient;
// Fresh jotai store per test so a setCreateNewBranch in one test can't leak
// into later tests using the same cwd. The store alone is not enough: the
// createNewBranch atom family caches atoms per cwd at module scope, and
// atomWithLocalStorage bakes its localStorage read into the atom at creation
// time — so the family is also purged in afterEach, or a test that seeds
// dispatch:createNewBranch:* in localStorage would be silently ignored.
let jotaiStore: ReturnType<typeof createStore>;
let createObjectURLMock: ReturnType<typeof vi.fn>;
let revokeObjectURLMock: ReturnType<typeof vi.fn>;

function wrapper({ children }: { children: ReactNode }) {
  return (
    <JotaiProvider store={jotaiStore}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </JotaiProvider>
  );
}

type SetupOverrides = Partial<{
  sourceAgentId: string;
  enabledAgentTypes: AgentType[];
  initialAgentType: AgentType | null;
  initialProjectId: string | null;
  task: { id: string; title: string; projectId: string } | null;
  resolveDefaultCwd: (runnerId?: string) => string;
  onCreated: (agent: Agent, agentType: AgentType) => Promise<void>;
}>;

type SetupProps = Required<Omit<SetupOverrides, "sourceAgentId">> &
  Pick<SetupOverrides, "sourceAgentId">;
async function setup(overrides: SetupOverrides = {}) {
  const onCreated = overrides.onCreated ?? vi.fn().mockResolvedValue(undefined);
  const view = renderHook((props: SetupProps) => useCreateAgentForm(props), {
    wrapper,
    initialProps: {
      sourceAgentId: undefined,
      enabledAgentTypes: ["claude", "codex"] as AgentType[],
      initialAgentType: null,
      initialProjectId: null,
      task: null,
      resolveDefaultCwd: () => "/repo/app",
      onCreated,
      ...overrides,
    } as SetupProps,
  });
  // Flush the mount-time queries (system defaults, cwd history) so their
  // resolutions don't fire outside act() mid-test. This relies on async act
  // yielding macrotasks — react-query v5 notifies via setTimeout(0), not
  // microtasks.
  await act(async () => {});
  await waitFor(() =>
    expect(view.result.current.launch.list.isPending).toBe(false)
  );
  return { ...view, onCreated };
}

function submitEvent(): FormEvent<HTMLFormElement> {
  return { preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>;
}

// path-info fixtures matching what PathInput forwards via onPathInfoChange
// (apps/v1/system/path-info's {exists, isDirectory, isGitRepo} shape).
const REPO_INFO = { exists: true, isDirectory: true, isGitRepo: true };
const NON_REPO_DIR_INFO = { exists: true, isDirectory: true, isGitRepo: false };

/** The POST /api/v1/agents call, or undefined if none was made. */
function agentsPost(): [string, RequestInit] | undefined {
  return apiMock.mock.calls.find(([path]) => path === "/api/v1/agents") as
    | [string, RequestInit]
    | undefined;
}

function agentsPostJson(): Record<string, unknown> {
  const call = agentsPost();
  expect(call).toBeDefined();
  expect(call![1].method).toBe("POST");
  return JSON.parse(call![1].body as string);
}

function file(name: string, type: string, lastModified = 1): File {
  return new File(["content"], name, { type, lastModified });
}

function pasteEvent(options: {
  targetId?: string;
  files?: File[];
  text?: string;
}): ClipboardEvent<HTMLElement> {
  const target = document.createElement("textarea");
  if (options.targetId) target.id = options.targetId;
  return {
    target,
    preventDefault: vi.fn(),
    clipboardData: {
      items: (options.files ?? []).map((f) => ({
        kind: "file",
        getAsFile: () => f,
      })),
      getData: () => options.text ?? "",
    },
  } as unknown as ClipboardEvent<HTMLElement>;
}

const controller = {
  key: "opaque-controller",
  name: "Local",
  status: "online",
  location: { folders: true },
  dataUrl: "/fixture/controller",
  pathInfoUrl: "/api/v1/system/path-info?runner=fixture-default",
  pathCompletionsUrl: "/api/v1/system/path-completions?runner=fixture-default",
  launchFields: {},
  selectionFields: { runner: "controller" },
};
const repositoryTarget = {
  key: "opaque-repository",
  name: "Fixture",
  status: "offline",
  location: {
    folders: false,
    projects: [
      {
        id: "project-a",
        repoRoot: "/repo/a",
        repository: "https://github.com/org/repo",
      },
    ],
  },
  dataUrl: "/fixture/repository",
  launchFields: { runner: "fixture" },
  selectionFields: { runner: "fixture" },
};

beforeEach(() => {
  window.localStorage.clear();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  jotaiStore = createStore();
  apiMock.mockImplementation(async (path: string) => {
    if (path === "/api/v1/launch-targets") return { targets: [controller] };
    if (path === "/api/runners")
      return {
        runners: [
          {
            id: "controller",
            name: "Local",
            builtIn: true,
            isDefault: true,
            status: "online",
          },
        ],
      };
    if (path.startsWith("/fixture/")) {
      const q = new URL(path, "http://fixture").searchParams;
      return {
        agentTypes: ["claude", "codex"],
        catalog: queryClient.getQueryData(["agent-models"]) ?? { models: {} },
        engineOptions: [],
        branchesUrl: "/fixture/branches",
        personasUrl: "/api/v1/personas?fixture",
        defaults: {
          baseBranch: path.startsWith(repositoryTarget.dataUrl) ? "" : "main",
          preferenceKey: path.startsWith(repositoryTarget.dataUrl)
            ? q.get("projectId")
            : q.get("directory"),
        },
      };
    }
    if (path.startsWith("/api/v1/personas?")) return { personas: [] };
    if (path.startsWith("/api/v1/history/projects")) return { projects: [] };
    if (path === "/api/v1/system/defaults") return { homeDir: "/home/srv" };
    if (path === "/api/v1/projects") return [];
    if (path === "/api/v1/system/engines") return { engines: [] };
    if (path.includes("/path-info?")) return REPO_INFO;
    if (path === "/api/v1/agents") return { agent: createdAgent };
    throw new Error(`unexpected api call: ${path}`);
  });
  createObjectURLMock = vi.fn(
    (f: File) => `blob:${(f as File & { name: string }).name}`
  );
  revokeObjectURLMock = vi.fn();
  URL.createObjectURL = createObjectURLMock as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURLMock as typeof URL.revokeObjectURL;
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  // restoreAllMocks alone stops resetting module-factory vi.fn() mocks in
  // vitest 3 — reset explicitly so call history and implementations never
  // leak across tests.
  apiMock.mockReset();
  toastErrorMock.mockReset();
  vi.mocked(toast.success).mockReset();
  // Drop cached per-cwd atoms so each test's atomWithLocalStorage initial
  // read happens against that test's localStorage state.
  createNewBranchPrefAtom.setShouldRemove(() => true);
  createNewBranchPrefAtom.setShouldRemove(null);
  createPersonaPrefAtom.setShouldRemove(() => true);
  createPersonaPrefAtom.setShouldRemove(null);
  for (const family of [
    createAgentEffortPrefAtom,
    createAgentLastCwdAtomFamily,
    createAgentModelPrefAtom,
    createBaseBranchPrefAtom,
    createFullAccessPrefAtom,
    createUseWorktreePrefAtom,
  ]) {
    family.setShouldRemove(() => true);
    family.setShouldRemove(null);
  }
});

describe("launch location preference", () => {
  const projects = [
    { id: "project-a", repoRoot: "/repo/a" },
    { id: "project-b", repoRoot: "/repo/b" },
  ];
  beforeEach(() => {
    queryClient.setQueryDefaults(["projects"], { staleTime: Infinity });
    queryClient.setQueryData(["projects"], projects);
    queryClient.setQueryDefaults(["runner-project-origin"], {
      staleTime: Infinity,
    });
    queryClient.setQueryData(["runner-project-origin", "project-a"], {
      url: "https://github.com/org/repo",
    });
    queryClient.setQueryData(["runner-project-origin", "project-b"], {
      url: null,
    });
  });

  it.each(["release", "main"])(
    "uses target data and keeps the explicit branch %s without forcing a worktree",
    async (branch) => {
      const fallback = apiMock.getMockImplementation()!;
      apiMock.mockImplementation((url, opts) =>
        url === "/api/v1/launch-targets"
          ? Promise.resolve({ targets: [controller, repositoryTarget] })
          : fallback(url, opts)
      );
      const { result } = await setup({ initialProjectId: "project-a" });
      act(() => result.current.chooseTarget("opaque-repository"));
      await waitFor(() =>
        expect(result.current.targetData.isSuccess).toBe(true)
      );
      expect(result.current.locationReady).toBe(true);
      expect(result.current.worktreeAvailable).toBe(true);
      expect(result.current.createBaseBranch).toBe("");
      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(agentsPostJson()).not.toHaveProperty("baseBranch");
      apiMock.mockClear();
      act(() => {
        result.current.setCreateBaseBranch(branch);
        result.current.setCreateUseWorktree(true);
      });
      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(agentsPostJson()).toMatchObject({
        runner: "fixture",
        projectId: "project-a",
        baseBranch: branch,
        useWorktree: true,
      });
      act(() => result.current.setCreateUseWorktree(false));
      apiMock.mockClear();
      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(agentsPostJson()).toMatchObject({
        runner: "fixture",
        useWorktree: false,
      });
      expect(agentsPostJson()).not.toHaveProperty("baseBranch");
      act(() => result.current.setCreateProjectId("project-b"));
      expect(result.current.locationReady).toBe(false);
    }
  );

  it("allows a folder choice but reopens with the latest concrete scope", async () => {
    const first = await setup({ initialProjectId: "project-a" });
    expect(first.result.current.createProjectId).toBe("project-a");
    expect(first.result.current.createCwd).toBe("/repo/a");
    act(() => first.result.current.setCreateProjectId(null));
    first.unmount();
    const reopened = await setup({ initialProjectId: "project-b" });
    expect(reopened.result.current.createProjectId).toBe("project-b");
    expect(reopened.result.current.createCwd).toBe("/repo/b");
    expect(reopened.result.current.lastProjectId).toBe("project-a");
    expect(
      JSON.parse(localStorage.getItem("dispatch:createAgentLocation")!)
    ).toEqual({ mode: "folder", projectId: "project-a" });
  });

  it("uses scope ahead of remembered project and viewed-agent directory on reopen", async () => {
    const first = await setup({ initialProjectId: "project-a" });
    act(() => first.result.current.setCreateProjectId("project-b"));
    first.unmount();
    const reopened = await setup({ initialProjectId: "project-a" });
    expect(reopened.result.current.createProjectId).toBe("project-a");
    expect(reopened.result.current.createCwd).toBe("/repo/a");
    await act(async () => reopened.result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toMatchObject({ projectId: "project-a" });
    expect(agentsPostJson()).not.toHaveProperty("cwd");
  });

  it.each(["project", "folder"] as const)(
    "All projects recalls remembered %s mode",
    async (mode) => {
      jotaiStore.set(createAgentLocationPrefAtom, {
        mode,
        projectId: "project-b",
      });
      const { result } = await setup();
      expect(result.current.createProjectId).toBe(
        mode === "project" ? "project-b" : null
      );
      expect(result.current.createCwd).toBe(
        mode === "project" ? "/repo/b" : "/repo/app"
      );
    }
  );

  it("keeps a manual project or folder choice through scope and preference rerenders", async () => {
    const { result, rerender, onCreated } = await setup({
      initialProjectId: "project-a",
    });
    act(() => result.current.setCreateProjectId("project-b"));
    const props = {
      enabledAgentTypes: ["claude", "codex"] as AgentType[],
      initialAgentType: null,
      initialProjectId: "project-a",
      task: null,
      resolveDefaultCwd: () => "/viewed/c",
      onCreated,
    };
    act(() =>
      jotaiStore.set(createAgentLocationPrefAtom, {
        mode: "project",
        projectId: "project-a",
      })
    );
    rerender(props);
    expect(result.current.createProjectId).toBe("project-b");
    expect(result.current.createCwd).toBe("/repo/b");
    act(() => result.current.setCreateProjectId(null));
    act(() => result.current.setCreateCwd("/manual/folder"));
    rerender({ ...props, initialProjectId: "project-b" });
    expect(result.current.createProjectId).toBeNull();
    expect(result.current.createCwd).toBe("/manual/folder");
  });

  it("keeps scope through delayed projects and preference hydration, loading cwd-keyed defaults", async () => {
    queryClient.removeQueries({ queryKey: ["projects"] });
    let resolveProjects!: (value: typeof projects) => void;
    const pendingProjects = new Promise<typeof projects>((resolve) => {
      resolveProjects = resolve;
    });
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((path, options) =>
      path === "/api/v1/projects" ? pendingProjects : fallback(path, options)
    );
    jotaiStore.set(createPersonaPrefAtom("/repo/a"), "builder-a");
    jotaiStore.set(createBaseBranchPrefAtom("/repo/a"), "release-a");
    const { result } = await setup({
      initialProjectId: "project-a",
      resolveDefaultCwd: () => "/viewed/c",
    });
    expect(result.current.locationReady).toBe(false);
    act(() =>
      jotaiStore.set(createAgentLocationPrefAtom, {
        mode: "project",
        projectId: "project-b",
      })
    );
    expect(result.current.createProjectId).toBe("project-a");
    await act(async () => resolveProjects(projects));
    await waitFor(() => expect(result.current.locationReady).toBe(true));
    expect(result.current.createCwd).toBe("/repo/a");
    expect(result.current.createPersona).toBe("builder-a");
    expect(result.current.createBaseBranch).toBe("release-a");
    act(() => result.current.setCreateProjectId("project-b"));
    expect(result.current.createCwd).toBe("/repo/b");
    expect(result.current.createPersona).toBeNull();
    expect(result.current.createBaseBranch).toBe("");
  });

  it("preserves a manual choice made before project data and preferences arrive", async () => {
    queryClient.removeQueries({ queryKey: ["projects"] });
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((path, options) =>
      path === "/api/v1/projects"
        ? new Promise(() => {})
        : fallback(path, options)
    );
    const { result } = await setup({ initialProjectId: "project-a" });
    act(() => result.current.setCreateProjectId("project-b"));
    act(() => {
      jotaiStore.set(createAgentLocationPrefAtom, {
        mode: "folder",
        projectId: "project-a",
      });
      queryClient.setQueryData(["projects"], projects);
    });
    await waitFor(() => expect(result.current.locationReady).toBe(true));
    expect(result.current.createProjectId).toBe("project-b");
    expect(result.current.createCwd).toBe("/repo/b");
  });

  it("falls back safely when the explicit scope is unavailable, ahead of remembered membership", async () => {
    jotaiStore.set(createAgentLocationPrefAtom, {
      mode: "project",
      projectId: "project-b",
    });
    const { result } = await setup({ initialProjectId: "deleted" });
    expect(result.current.createProjectId).toBeNull();
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toMatchObject({ cwd: "/repo/app" });
    expect(agentsPostJson()).not.toHaveProperty("projectId");
  });

  it("keeps the task project ahead of sidebar scope, preference, and picker overrides", async () => {
    jotaiStore.set(createAgentLocationPrefAtom, {
      mode: "project",
      projectId: "project-a",
    });
    const { result } = await setup({
      initialProjectId: "project-a",
      task: { id: "task-b", title: "Task B", projectId: "project-b" },
    });
    act(() => result.current.setCreateProjectId("project-a"));
    expect(result.current.createProjectId).toBe("project-b");
    expect(result.current.createCwd).toBe("/repo/b");
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toMatchObject({
      projectId: "project-b",
      taskId: "task-b",
    });
  });

  it("falls back to a folder for deleted projects without submitting stale membership", async () => {
    jotaiStore.set(createAgentLocationPrefAtom, {
      mode: "project",
      projectId: "deleted",
    });
    const { result } = await setup();
    expect(result.current.createProjectId).toBeNull();
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toMatchObject({ cwd: "/repo/app" });
    expect(agentsPostJson()).not.toHaveProperty("projectId");
  });

  it.each([false, true])(
    "blocks submission until project data arrives (unavailable: %s) and never submits stale membership",
    async (unavailable) => {
      queryClient.removeQueries({ queryKey: ["projects"] });
      const fallback = apiMock.getMockImplementation()!;
      apiMock.mockImplementation((path, options) =>
        path === "/api/v1/projects"
          ? new Promise(() => {})
          : fallback(path, options)
      );
      const { result } = await setup({ initialProjectId: "project-a" });
      expect(result.current.locationReady).toBe(false);
      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(agentsPost()).toBeUndefined();
      act(() =>
        queryClient.setQueryData(["projects"], unavailable ? [] : projects)
      );
      await waitFor(() => expect(result.current.locationReady).toBe(true));
      await act(async () => result.current.handleSubmit(submitEvent()));
      if (unavailable) {
        expect(agentsPostJson()).not.toHaveProperty("projectId");
        expect(agentsPostJson()).toMatchObject({ cwd: "/repo/app" });
      } else {
        expect(agentsPostJson()).toMatchObject({ projectId: "project-a" });
        expect(agentsPostJson()).not.toHaveProperty("cwd");
      }
    }
  );
});

describe("agent type seeding", () => {
  it("uses initialAgentType when it is enabled", async () => {
    const { result } = await setup({ initialAgentType: "codex" });
    expect(result.current.createType).toBe("codex");
  });

  it("falls back to the first enabled type when the preferred type is disabled", async () => {
    const { result } = await setup({
      enabledAgentTypes: ["claude"],
      initialAgentType: "codex",
    });
    expect(result.current.createType).toBe("claude");
  });

  it("uses the stored last-used type when no initial type is given", async () => {
    window.localStorage.setItem(LAST_USED_TYPE_KEY, "codex");
    const { result } = await setup();
    expect(result.current.createType).toBe("codex");
  });

  it("re-snaps the type when it drops out of the enabled list", async () => {
    const { result, rerender, onCreated } = await setup({
      initialAgentType: "codex",
    });
    expect(result.current.createType).toBe("codex");

    act(() => {
      queryClient.setQueriesData<{ agentTypes: AgentType[] }>(
        { queryKey: ["agent-models", "launch-target"] },
        (old) => (old ? { ...old, agentTypes: ["claude"] } : old)
      );
    });
    rerender({
      sourceAgentId: undefined as unknown as string,
      enabledAgentTypes: ["claude"] as AgentType[],
      initialAgentType: "codex",
      initialProjectId: null,
      task: null,
      resolveDefaultCwd: () => "/repo/app",
      onCreated,
    });
    expect(result.current.createType).toBe("claude");
  });
});

describe("cwd seeding", () => {
  it("uses the trimmed resolveDefaultCwd value for the selected runner", async () => {
    const resolveDefaultCwd = vi.fn((runnerId?: string) =>
      runnerId === "controller" ? "  /repo/spaced  " : ""
    );
    const { result } = await setup({ resolveDefaultCwd });
    expect(result.current.createCwd).toBe("/repo/spaced");
    expect(resolveDefaultCwd).toHaveBeenCalledWith("controller");
  });

  it("keeps main’s accepted directory inputs unchanged", async () => {
    const locator = "/srv/linux/checkout";
    window.localStorage.setItem(
      `dispatch:lastUsedAgentCwd:${controller.key}`,
      JSON.stringify(locator)
    );
    const { result } = await setup({ resolveDefaultCwd: () => locator });
    expect(result.current.createCwd).toBe(locator);
    act(() => result.current.setCreateCwd(locator));
    expect(result.current.locationReady).toBe(true);
    act(() => result.current.setCreateCwd("/local/folder"));
    expect(result.current.locationReady).toBe(true);
  });

  it("Local with nothing remembered shows home, ignores legacy unkeyed and other runners' folders, and recalls its own saved folder", async () => {
    window.localStorage.setItem(
      "dispatch:lastUsedAgentCwd",
      "/var/lib/dispatch-runner/runner/sessions/agt_ubu/checkout"
    );
    window.localStorage.setItem(
      `dispatch:lastUsedAgentCwd:${repositoryTarget.key}`,
      JSON.stringify(
        "/var/lib/dispatch-runner/runner/sessions/agt_ubu/checkout"
      )
    );
    const bare = await setup({ resolveDefaultCwd: () => "" });
    await waitFor(() =>
      expect(bare.result.current.createCwd).toBe("/home/srv")
    );
    bare.unmount();

    window.localStorage.setItem(
      `dispatch:lastUsedAgentCwd:${controller.key}`,
      JSON.stringify("/last/used/local")
    );
    createAgentLastCwdAtomFamily.setShouldRemove(() => true);
    createAgentLastCwdAtomFamily.setShouldRemove(null);
    const stored = await setup({ resolveDefaultCwd: () => "" });
    expect(stored.result.current.createCwd).toBe("/last/used/local");
  });

  it("waits for delayed /api/runners resolution before latching so Local shows home", async () => {
    const prodLocal = {
      ...controller,
      key: "prod-local-key",
      launchFields: { runner: "rnr_local" },
      selectionFields: { runner: "rnr_local" },
    };
    const remoteFolderRunner = {
      ...controller,
      key: "prod-remote-folder-key",
      name: "Mac Mini",
      dataUrl: "/fixture/mac-mini",
      launchFields: { runner: "rnr_remote" },
      selectionFields: { runner: "rnr_remote" },
    };
    let resolveRunners!: (value: { runners: object[] }) => void;
    const pendingRunners = new Promise<{ runners: object[] }>((resolve) => {
      resolveRunners = resolve;
    });
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({ targets: [prodLocal, remoteFolderRunner] })
        : url === "/api/runners"
          ? pendingRunners
          : fallback(url, opts)
    );

    const { result } = await setup({ resolveDefaultCwd: () => "" });
    expect(result.current.createCwd).toBe("");

    await act(async () => {
      resolveRunners({
        runners: [
          { id: "rnr_local", name: "Local", builtIn: true, isDefault: true },
          {
            id: "rnr_remote",
            name: "Mac Mini",
            builtIn: false,
            isDefault: false,
          },
        ],
      });
    });
    await waitFor(() => expect(result.current.createCwd).toBe("/home/srv"));

    act(() => result.current.chooseTarget(remoteFolderRunner.key));
    expect(result.current.createCwd).toBe("");

    act(() => result.current.chooseTarget(prodLocal.key));
    expect(result.current.createCwd).toBe("/home/srv");
  });

  it("fills Local home when /api/runners fails first and later succeeds", async () => {
    const prodLocal = {
      ...controller,
      key: "prod-local-retry-key",
      launchFields: { runner: "rnr_local" },
      selectionFields: { runner: "rnr_local" },
    };
    let shouldFail = true;
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) => {
      if (url === "/api/v1/launch-targets")
        return Promise.resolve({ targets: [prodLocal] });
      if (url === "/api/runners") {
        if (shouldFail) return Promise.reject(new Error("runners offline"));
        return Promise.resolve({
          runners: [
            { id: "rnr_local", name: "Local", builtIn: true, isDefault: true },
          ],
        });
      }
      return fallback(url, opts);
    });

    const { result } = await setup({ resolveDefaultCwd: () => "" });
    expect(result.current.createCwd).toBe("");

    shouldFail = false;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["runners"] });
    });
    await waitFor(() => expect(result.current.createCwd).toBe("/home/srv"));
  });

  it("switches to each runner's own remembered folder or stays empty", async () => {
    const secondFolderRunner = {
      ...controller,
      key: "opaque-runner-b",
      name: "Runner B",
      dataUrl: "/fixture/runner-b",
      selectionFields: { runner: "runner-b" },
      launchFields: { runner: "runner-b" },
    };
    const thirdFolderRunner = {
      ...controller,
      key: "opaque-runner-c",
      name: "Runner C",
      dataUrl: "/fixture/runner-c",
      selectionFields: { runner: "runner-c" },
      launchFields: { runner: "runner-c" },
    };
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({
            targets: [controller, secondFolderRunner, thirdFolderRunner],
          })
        : fallback(url, opts)
    );
    window.localStorage.setItem(
      `dispatch:lastUsedAgentCwd:${controller.key}`,
      JSON.stringify("/local/repo")
    );
    window.localStorage.setItem(
      `dispatch:lastUsedAgentCwd:${thirdFolderRunner.key}`,
      JSON.stringify("/runner-c/repo")
    );

    const { result } = await setup({ resolveDefaultCwd: () => "" });
    expect(result.current.createCwd).toBe("/local/repo");

    act(() => result.current.chooseTarget(secondFolderRunner.key));
    expect(result.current.createCwd).toBe("");

    act(() => result.current.chooseTarget(thirdFolderRunner.key));
    expect(result.current.createCwd).toBe("/runner-c/repo");

    act(() => result.current.chooseTarget(controller.key));
    expect(result.current.createCwd).toBe("/local/repo");
  });

  it("restores Local's remembered folder when switching from a projected remote agent", async () => {
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({ targets: [controller, repositoryTarget] })
        : url.startsWith("/api/v1/launch-targets/saved/agent/")
          ? Promise.resolve({
              targetKey: repositoryTarget.key,
              projectId: "project-a",
              directory: "",
            })
          : fallback(url, opts)
    );
    jotaiStore.set(createAgentLastCwdAtomFamily(controller.key), "/local/repo");

    const { result } = await setup({
      sourceAgentId: "agt_ubu",
      resolveDefaultCwd: () =>
        "/var/lib/dispatch-runner/runner/sessions/agt_ubu/checkout",
    });
    await waitFor(() =>
      expect(result.current.launch.key).toBe(repositoryTarget.key)
    );
    expect(result.current.createProjectId).toBe("project-a");

    act(() => result.current.chooseTarget(controller.key));
    expect(result.current.createProjectId).toBeNull();
    expect(result.current.createCwd).toBe("/local/repo");
  });

  it("latches the resolved default folder for an open dialog when resolver data changes", async () => {
    let resolvedForLocal = "/repo/one";
    const { result, rerender, onCreated } = await setup({
      resolveDefaultCwd: (runnerId) =>
        runnerId === "controller" ? resolvedForLocal : "",
    });
    expect(result.current.createCwd).toBe("/repo/one");

    act(() => {
      result.current.setCreateWorktreeBranch("feat/keep-branch");
      result.current.setCreateName("in-progress");
    });

    resolvedForLocal = "/repo/two";
    rerender({
      sourceAgentId: undefined,
      enabledAgentTypes: ["claude", "codex"] as AgentType[],
      initialAgentType: null,
      initialProjectId: null,
      task: null,
      resolveDefaultCwd: (runnerId) =>
        runnerId === "controller" ? resolvedForLocal : "",
      onCreated,
    });
    act(() => result.current.setCreateName("still-typing"));

    expect(result.current.createCwd).toBe("/repo/one");
    expect(result.current.createWorktreeBranch).toBe("feat/keep-branch");
  });

  it("restores a runner's agent-derived folder when switching away and back with no saved key", async () => {
    const secondFolderRunner = {
      ...controller,
      key: "opaque-runner-b",
      name: "Runner B",
      dataUrl: "/fixture/runner-b",
      selectionFields: { runner: "runner-b" },
      launchFields: { runner: "runner-b" },
    };
    const emptyFolderRunner = {
      ...controller,
      key: "opaque-runner-empty",
      name: "Empty Runner",
      dataUrl: "/fixture/runner-empty",
      selectionFields: { runner: "runner-empty" },
      launchFields: { runner: "runner-empty" },
    };
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({
            targets: [
              controller,
              repositoryTarget,
              secondFolderRunner,
              emptyFolderRunner,
            ],
          })
        : fallback(url, opts)
    );
    const resolveDefaultCwd = (runnerId?: string) =>
      runnerId === "controller"
        ? "/local/from-agent"
        : runnerId === "runner-b"
          ? "/runner-b/from-agent"
          : "";

    const { result } = await setup({ resolveDefaultCwd });
    expect(result.current.createCwd).toBe("/local/from-agent");

    act(() => result.current.chooseTarget(repositoryTarget.key));
    expect(result.current.createCwd).toBe("");

    act(() => result.current.chooseTarget(controller.key));
    expect(result.current.createCwd).toBe("/local/from-agent");

    act(() => result.current.chooseTarget(secondFolderRunner.key));
    expect(result.current.createCwd).toBe("/runner-b/from-agent");

    act(() => result.current.chooseTarget(emptyFolderRunner.key));
    expect(result.current.createCwd).toBe("");
  });

  it("restores a Local source agent's projected directory when switching away and back even when another folder is saved", async () => {
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({ targets: [controller, repositoryTarget] })
        : url.startsWith("/api/v1/launch-targets/saved/agent/")
          ? Promise.resolve({
              targetKey: controller.key,
              projectId: null,
              directory: "/local/source-agent",
            })
          : fallback(url, opts)
    );
    jotaiStore.set(
      createAgentLastCwdAtomFamily(controller.key),
      "/local/last-used"
    );
    const { result } = await setup({
      sourceAgentId: "agt_local",
      resolveDefaultCwd: () => "/ignored/unscoped",
    });
    await waitFor(() =>
      expect(result.current.createCwd).toBe("/local/source-agent")
    );

    act(() => result.current.chooseTarget(repositoryTarget.key));
    expect(result.current.createCwd).toBe("");

    act(() => result.current.chooseTarget(controller.key));
    expect(result.current.createCwd).toBe("/local/source-agent");
  });

  it("keeps Local's remembered folder when launching a repository project on another runner", async () => {
    const project = {
      id: "project-a",
      repoRoot: null,
      repository: "https://github.com/org/repo",
    };
    queryClient.setQueryData(["projects"], [project]);
    queryClient.setQueryDefaults(["projects"], { staleTime: Infinity });
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({
            targets: [
              controller,
              {
                ...repositoryTarget,
                status: "online",
                location: { folders: false, projects: [project] },
              },
            ],
          })
        : url === "/api/v1/projects"
          ? Promise.resolve([project])
          : fallback(url, opts)
    );
    jotaiStore.set(createAgentLastCwdAtomFamily(controller.key), "/local/repo");

    const { result } = await setup({ resolveDefaultCwd: () => "" });
    expect(result.current.createCwd).toBe("/local/repo");

    act(() => {
      result.current.chooseTarget(repositoryTarget.key);
      result.current.setCreateProjectId(project.id);
    });
    await waitFor(() => expect(result.current.locationReady).toBe(true));
    await act(async () => result.current.handleSubmit(submitEvent()));

    expect(jotaiStore.get(createAgentLastCwdAtomFamily(controller.key))).toBe(
      "/local/repo"
    );
    expect(
      jotaiStore.get(createAgentLastCwdAtomFamily(repositoryTarget.key))
    ).toBe("");
  });
});

describe("startup files and links", () => {
  it("dedupes files by key and creates previews only for images", async () => {
    const img = file("shot.png", "image/png");
    const txt = file("notes.txt", "text/plain");
    const { result } = await setup();

    act(() => result.current.appendStartupFiles([img, txt]));
    expect(result.current.startupFiles).toEqual([img, txt]);
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(createObjectURLMock).toHaveBeenCalledWith(img);

    // Same name/size/lastModified — must not duplicate or re-create a URL.
    act(() =>
      result.current.appendStartupFiles([file("shot.png", "image/png")])
    );
    expect(result.current.startupFiles).toHaveLength(2);
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
  });

  it("revokes the preview when a file is removed", async () => {
    const img = file("shot.png", "image/png");
    const other = file("keep.png", "image/png");
    const { result } = await setup();
    act(() => result.current.appendStartupFiles([img, other]));

    act(() => result.current.handleRemoveStartupFile(img));
    expect(result.current.startupFiles).toEqual([other]);
    expect(revokeObjectURLMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:shot.png");
  });

  it("revokes all remaining previews on unmount", async () => {
    const { result, unmount } = await setup();
    act(() =>
      result.current.appendStartupFiles([
        file("a.png", "image/png"),
        file("b.png", "image/png"),
      ])
    );

    unmount();
    expect(revokeObjectURLMock).toHaveBeenCalledTimes(2);
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:a.png");
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:b.png");
  });
});

describe("handleStartupPaste", () => {
  it("ignores pastes outside the context prompt", async () => {
    const { result } = await setup();
    const event = pasteEvent({ files: [file("shot.png", "image/png")] });

    act(() => result.current.handleStartupPaste(event));
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(result.current.startupFiles).toEqual([]);
  });

  it("consumes pasted files before considering text", async () => {
    const img = file("shot.png", "image/png");
    const { result } = await setup();
    const event = pasteEvent({
      targetId: CONTEXT_PROMPT_ID,
      files: [img],
      text: "https://example.com",
    });

    act(() => result.current.handleStartupPaste(event));
    expect(event.preventDefault).toHaveBeenCalled();
    expect(result.current.startupFiles).toEqual([img]);
    expect(result.current.startupLinks).toEqual([]);
  });

  it("captures pasted URLs as links, deduped", async () => {
    const { result } = await setup();
    const event = pasteEvent({
      targetId: CONTEXT_PROMPT_ID,
      text: "example.com/docs",
    });

    act(() => result.current.handleStartupPaste(event));
    expect(event.preventDefault).toHaveBeenCalled();
    expect(result.current.startupLinks).toEqual(["https://example.com/docs"]);

    const again = pasteEvent({
      targetId: CONTEXT_PROMPT_ID,
      text: "example.com/docs",
    });
    act(() => result.current.handleStartupPaste(again));
    expect(result.current.startupLinks).toEqual(["https://example.com/docs"]);
  });

  it("leaves plain text pastes to the textarea", async () => {
    const { result } = await setup();
    const event = pasteEvent({
      targetId: CONTEXT_PROMPT_ID,
      text: "just some notes",
    });

    act(() => result.current.handleStartupPaste(event));
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(result.current.startupLinks).toEqual([]);
    expect(result.current.initialPrompt).toBe("");
  });
});

describe("handleClipboardText", () => {
  it("replaces an empty prompt and appends to a non-empty one", async () => {
    const { result } = await setup();

    act(() => result.current.handleClipboardText("first block"));
    expect(result.current.initialPrompt).toBe("first block");

    act(() => result.current.handleClipboardText("second block"));
    expect(result.current.initialPrompt).toBe("first block\n\nsecond block");
  });
});

describe("handleSubmit", () => {
  it("does nothing when the cwd is blank", async () => {
    const { result } = await setup();
    act(() => result.current.setCreateCwd("   "));

    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPost()).toBeUndefined();
    expect(result.current.creating).toBe(false);
  });

  it("keeps the new branch preference when worktree creation is disabled", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));

    expect(result.current.createNewBranch).toBe(true);
    act(() => result.current.setCreateUseWorktree(false));

    expect(result.current.createUseWorktree).toBe(false);
    expect(result.current.createNewBranch).toBe(true);
  });

  it("sends the default JSON payload and omits context-only fields on the config step", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));
    act(() => result.current.setCreateName("  my agent  "));
    // Prompt typed but still on the config step — must not be sent.
    act(() => result.current.setInitialPrompt("draft prompt"));

    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toEqual({
      name: "my agent",
      cwd: "/repo/app",
      type: "claude",
      fullAccess: true,
      useWorktree: true,
      createNewBranch: true,
    });
  });

  it("forces useWorktree off when the cwd is not a git repo", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(NON_REPO_DIR_INFO));
    act(() => result.current.setCreateBaseBranch("develop"));
    act(() => result.current.setCreateWorktreeBranch("feat/x"));

    await act(async () => result.current.handleSubmit(submitEvent()));
    const body = agentsPostJson();
    expect(body.useWorktree).toBe(false);
    expect(body).not.toHaveProperty("createNewBranch");
    expect(body).not.toHaveProperty("worktreeBranch");
    expect(body).not.toHaveProperty("baseBranch");
  });

  it.each([undefined, "", "main"])(
    "omits an implicit base and preserves an explicit branch for %j",
    async (base) => {
      const { result } = await setup();
      await waitFor(() =>
        expect(result.current.targetData.isSuccess).toBe(true)
      );
      act(() => result.current.handlePathInfoChange(REPO_INFO));
      if (base !== undefined)
        act(() => result.current.setCreateBaseBranch(base));
      expect(result.current.createBaseBranch).toBe(base ?? "main");

      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(agentsPostJson().baseBranch).toBe(base || undefined);
    }
  );

  it("preserves a branch chosen before target defaults resolve", async () => {
    const fallback = apiMock.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    apiMock.mockImplementation(async (url, init) => {
      if (url.startsWith("/fixture/controller?")) await pending;
      return fallback(url, init);
    });
    const { result } = await setup();
    await waitFor(() => expect(result.current.launch.target).toBeDefined());
    expect(result.current.targetData.data).toBeUndefined();
    act(() => {
      result.current.handlePathInfoChange(REPO_INFO);
      result.current.setCreateBaseBranch("main");
    });
    await act(async () => {
      release();
    });
    await waitFor(() => expect(result.current.targetData.isSuccess).toBe(true));
    expect(result.current.createBaseBranch).toBe("main");
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson().baseBranch).toBe("main");
  });

  it.each([false, true])(
    "keeps main's custom base string in the payload (multipart=%j)",
    async (multipart) => {
      const { result } = await setup();
      act(() => {
        result.current.handlePathInfoChange(REPO_INFO);
        result.current.setCreateBaseBranch(" develop ");
        if (multipart) {
          result.current.enterContextStep();
          result.current.handleAddLink("https://example.com");
        }
      });
      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(
        multipart
          ? (agentsPost()![1].body as FormData).get("baseBranch")
          : agentsPostJson().baseBranch
      ).toBe(" develop ");
    }
  );

  it("sends branch fields when a worktree is requested off main", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));
    act(() => result.current.setCreateBaseBranch("develop"));
    act(() => result.current.setCreateWorktreeBranch("  feat/x  "));

    await act(async () => result.current.handleSubmit(submitEvent()));
    const body = agentsPostJson();
    expect(body.useWorktree).toBe(true);
    expect(body.createNewBranch).toBe(true);
    expect(body.worktreeBranch).toBe("feat/x");
    expect(body.baseBranch).toBe("develop");
  });

  it("drops the worktree branch when not creating a new branch", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));
    act(() => result.current.setCreateNewBranch(false));
    act(() => result.current.setCreateWorktreeBranch("feat/x"));

    await act(async () => result.current.handleSubmit(submitEvent()));
    const body = agentsPostJson();
    expect(body.createNewBranch).toBe(false);
    expect(body).not.toHaveProperty("worktreeBranch");
  });

  it("sends the trimmed prompt on the context step, omitting it when blank", async () => {
    const { result } = await setup();
    act(() => result.current.enterContextStep());
    act(() => result.current.setInitialPrompt("  do things  "));

    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson().initialPrompt).toBe("do things");

    apiMock.mockClear();
    apiMock.mockImplementation(async () => ({ agent: createdAgent }));
    act(() => result.current.setInitialPrompt("   "));
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).not.toHaveProperty("initialPrompt");
  });

  it("switches to FormData when context files or links exist, skipping empty fields", async () => {
    const img = file("shot.png", "image/png");
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));
    act(() => result.current.enterContextStep());
    act(() => result.current.appendStartupFiles([img]));
    act(() => result.current.handleAddLink("https://example.com"));
    act(() => result.current.setInitialPrompt("look at these"));

    await act(async () => result.current.handleSubmit(submitEvent()));
    const call = agentsPost();
    expect(call).toBeDefined();
    expect(call![1].method).toBe("POST");
    const body = call![1].body as FormData;
    expect(body).toBeInstanceOf(FormData);
    // Empty name is skipped; booleans are stringified.
    expect(body.get("name")).toBeNull();
    expect(body.get("fullAccess")).toBe("true");
    expect(body.get("useWorktree")).toBe("true");
    expect(body.get("createNewBranch")).toBe("true");
    expect(body.get("worktreeBranch")).toBeNull();
    expect(body.get("baseBranch")).toBeNull();
    expect(body.get("cwd")).toBe("/repo/app");
    expect(body.get("initialPrompt")).toBe("look at these");
    expect(body.get("startupLinks")).toBe(
      JSON.stringify(["https://example.com"])
    );
    expect(body.getAll("startupFiles")).toEqual([img]);
  });

  it("stays JSON on the config step even when files are attached", async () => {
    const { result } = await setup();
    act(() =>
      result.current.appendStartupFiles([file("shot.png", "image/png")])
    );

    await act(async () => result.current.handleSubmit(submitEvent()));
    const call = agentsPost();
    expect(call).toBeDefined();
    expect(typeof call![1].body).toBe("string");
  });

  it("omits a persisted model until the catalog confirms it", async () => {
    jotaiStore.set(createAgentModelPrefAtom("claude:/repo/app"), "retired");
    const { result } = await setup({ initialAgentType: "claude" });

    await act(async () => result.current.handleSubmit(submitEvent()));

    expect(agentsPostJson().model).toBeUndefined();
  });

  it("retains the stored model through an empty catalog and restores it when it returns", async () => {
    const pref = createAgentModelPrefAtom("claude:/repo/app");
    jotaiStore.set(pref, "saved-model");
    queryClient.setQueryData(["agent-models"], { models: { claude: [] } });
    const { result } = await setup({ initialAgentType: "claude" });
    expect(jotaiStore.get(pref)).toBe("saved-model");
    act(() => {
      queryClient.setQueryData(["agent-models"], {
        models: { claude: [{ id: "saved-model", label: "Saved model" }] },
      });
    });
    await waitFor(() => expect(result.current.modelOptions).toHaveLength(1));
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson().model).toBe("saved-model");
  });

  describe("effort preference", () => {
    beforeEach(() => {
      queryClient.setQueryDefaults(["agent-models"], { staleTime: Infinity });
      queryClient.setQueryData(["agent-models"], {
        models: {
          claude: [
            {
              id: "opus",
              label: "Opus",
              effort: [
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
            {
              id: "sonnet",
              label: "Sonnet",
              effort: [{ value: "low", name: "Low" }],
            },
          ],
        },
        defaults: { claude: "opus" },
      });
    });

    it("recalls the last effort when the form reopens and submits it", async () => {
      const first = await setup({ initialAgentType: "claude" });
      act(() => first.result.current.setCreateEffort("high"));
      first.unmount();

      const reopened = await setup({ initialAgentType: "claude" });
      expect(reopened.result.current.createEffort).toBe("high");
      // Runner metadata, unlike the old local catalog, arrives separately.
      await waitFor(() =>
        expect(reopened.result.current.workloadEffort).toEqual(
          expect.arrayContaining([expect.objectContaining({ value: "high" })])
        )
      );
      await act(async () =>
        reopened.result.current.handleSubmit(submitEvent())
      );
      expect(agentsPostJson().effort).toBe("high");
    });

    it("remembers effort per model", async () => {
      const { result } = await setup({ initialAgentType: "claude" });
      act(() => result.current.setCreateModel("opus"));
      act(() => result.current.setCreateEffort("high"));
      act(() => result.current.setCreateModel("sonnet"));
      expect(result.current.createEffort).toBeNull();
      act(() => result.current.setCreateEffort("low"));
      act(() => result.current.setCreateModel("opus"));
      expect(result.current.createEffort).toBe("high");
      act(() => result.current.setCreateModel("sonnet"));
      expect(result.current.createEffort).toBe("low");
    });

    it("does not submit an unvalidated remembered effort while runner metadata loads", async () => {
      const fallback = apiMock.getMockImplementation()!;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      apiMock.mockImplementation(async (url, init) => {
        if (url.startsWith("/fixture/controller?")) await pending;
        return fallback(url, init);
      });
      jotaiStore.set(
        createAgentEffortPrefAtom("claude:/repo/app:default"),
        "xhigh"
      );
      const { result } = await setup({ initialAgentType: "claude" });
      try {
        await waitFor(() => expect(result.current.launch.target).toBeDefined());
        expect(result.current.targetData.info).toBeUndefined();
        await act(async () => result.current.handleSubmit(submitEvent()));
        expect(agentsPostJson().effort).toBeUndefined();
      } finally {
        await act(async () => {
          release();
        });
      }
    });

    it("resets a remembered effort the model no longer offers", async () => {
      jotaiStore.set(
        createAgentEffortPrefAtom("claude:/repo/app:default"),
        "xhigh"
      );
      const { result } = await setup({ initialAgentType: "claude" });

      await waitFor(() => expect(result.current.createEffort).toBeNull());
      await act(async () => result.current.handleSubmit(submitEvent()));
      expect(agentsPostJson().effort).toBeUndefined();
    });
  });

  it("records last-used values and hands the created agent to onCreated", async () => {
    const { result, onCreated } = await setup({
      initialAgentType: "codex",
      initialProjectId: null,
      resolveDefaultCwd: () => "/repo/created",
    });

    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(
      JSON.parse(
        window.localStorage.getItem(
          `dispatch:lastUsedAgentCwd:${controller.key}`
        ) ?? "null"
      )
    ).toBe("/repo/created");
    expect(window.localStorage.getItem("dispatch:lastUsedAgentCwd")).toBeNull();
    expect(window.localStorage.getItem(LAST_USED_TYPE_KEY)).toBe("codex");
    expect(
      JSON.parse(window.localStorage.getItem(CWD_HISTORY_KEY) ?? "[]")[0]
    ).toBe("/repo/created");
    expect(onCreated).toHaveBeenCalledWith(createdAgent, "codex");
    expect(result.current.creating).toBe(false);
  });

  it("keeps an API failure for the dialog and resets the creating flag", async () => {
    const { result, onCreated } = await setup();
    const read = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path, options) => {
      if (path === "/api/v1/agents") throw new Error("boom");
      return read(path, options);
    });

    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(result.current.submitError).toEqual(new Error("boom"));
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem(`dispatch:lastUsedAgentCwd:${controller.key}`)
    ).toBeNull();
    expect(result.current.creating).toBe(false);
  });

  it("keeps a non-Error failure too", async () => {
    const { result } = await setup();
    const read = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path, options) => {
      if (path === "/api/v1/agents") throw "string failure";
      return read(path, options);
    });

    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(result.current.submitError).toBe("string failure");
  });
});

describe("worktree checkbox state vs. cwd repo-ness", () => {
  it("recalls each directory's settings without overwriting them on a switch", async () => {
    window.localStorage.setItem("dispatch:fullAccess:/repo/app", "true");
    window.localStorage.setItem("dispatch:baseBranch:/repo/app", "develop");
    window.localStorage.setItem("dispatch:useWorktree:/repo/app", "false");
    window.localStorage.setItem("dispatch:fullAccess:/repo/other", "false");
    window.localStorage.setItem("dispatch:baseBranch:/repo/other", "release");
    const { result } = await setup();
    expect(result.current.createFullAccess).toBe(true);
    expect(result.current.createBaseBranch).toBe("develop");
    expect(result.current.createUseWorktree).toBe(false);

    act(() => result.current.setCreateCwd("/repo/other"));
    expect(result.current.createFullAccess).toBe(false);
    expect(result.current.createBaseBranch).toBe("release");
    expect(result.current.createUseWorktree).toBe(true);
    expect(window.localStorage.getItem("dispatch:baseBranch:/repo/app")).toBe(
      "develop"
    );

    act(() => result.current.setCreateCwd("/repo/app"));
    expect(result.current.createFullAccess).toBe(true);
    expect(result.current.createBaseBranch).toBe("develop");
    expect(result.current.createUseWorktree).toBe(false);
  });
  it("keeps saved option state untouched while repo availability is unknown", async () => {
    const { result } = await setup();

    expect(result.current.worktreeAvailable).toBe(false);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);

    act(() => result.current.handlePathInfoChange(null));

    expect(result.current.worktreeAvailable).toBe(false);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);
  });

  it("marks worktrees available only after the current cwd is confirmed as a repo", async () => {
    const { result } = await setup();
    await waitFor(() =>
      expect(result.current.pathInfoUrl).toContain("runner=fixture-default")
    );
    act(() => result.current.handlePathInfoChange(REPO_INFO));

    expect(result.current.worktreeAvailable).toBe(true);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);
  });

  it("does not change either saved option when the current cwd is not a repo", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(NON_REPO_DIR_INFO));

    expect(result.current.worktreeAvailable).toBe(false);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);
    expect(
      window.localStorage.getItem("dispatch:createNewBranch:/repo/app")
    ).toBeNull();
  });

  it("keeps option state through repo availability changes", async () => {
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));
    act(() => result.current.handlePathInfoChange(NON_REPO_DIR_INFO));
    expect(result.current.worktreeAvailable).toBe(false);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);

    act(() => result.current.handlePathInfoChange(REPO_INFO));

    expect(result.current.worktreeAvailable).toBe(true);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);
  });

  it("does not apply stale validation to a new cwd", async () => {
    window.localStorage.setItem("dispatch:createNewBranch:/repo/other", "true");
    const { result } = await setup();
    act(() => result.current.handlePathInfoChange(REPO_INFO));

    act(() => result.current.setCreateCwd("/repo/other"));

    expect(result.current.worktreeAvailable).toBe(false);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);
    expect(
      window.localStorage.getItem("dispatch:createNewBranch:/repo/other")
    ).toBe("true");

    act(() => result.current.handlePathInfoChange(REPO_INFO));

    expect(result.current.worktreeAvailable).toBe(true);
    expect(result.current.createUseWorktree).toBe(true);
    expect(result.current.createNewBranch).toBe(true);
  });
});

describe("repo-specific launch personas", () => {
  it("remembers each directory independently, including no persona and remounts", async () => {
    const first = await setup();
    act(() => first.result.current.setCreatePersona("builder"));
    expect(first.result.current.createName).toBe("");
    act(() => first.result.current.setCreateCwd("/repo/other"));
    expect(first.result.current.createPersona).toBeNull();
    expect(first.result.current.createName).toBe("");
    act(() => first.result.current.setCreatePersona("builder"));
    expect(first.result.current.createName).toBe("");
    act(() => first.result.current.setCreateCwd("/repo/app"));
    expect(first.result.current.createPersona).toBe("builder");
    expect(first.result.current.createName).toBe("");
    act(() => first.result.current.setCreatePersona(null));
    expect(first.result.current.createName).toBe("");
    first.unmount();
    const second = await setup({ resolveDefaultCwd: () => "/repo/other" });
    expect(second.result.current.createPersona).toBe("builder");
    expect(second.result.current.createName).toBe("");
    act(() => second.result.current.setCreateCwd("/repo/app"));
    expect(second.result.current.createPersona).toBeNull();
  });

  it("leaves names independent of persona and directory changes", async () => {
    const { result } = await setup();
    act(() => result.current.setCreatePersona("builder"));
    expect(result.current.createName).toBe("");
    act(() => result.current.setCreatePersona("planner"));
    expect(result.current.createName).toBe("");
    act(() => result.current.setCreateName("My task"));
    act(() => result.current.setCreatePersona("builder"));
    act(() => result.current.setCreateCwd("/repo/other"));
    expect(result.current.createName).toBe("My task");
    act(() => result.current.setCreateName(""));
    expect(result.current.createName).toBe("");
    act(() => result.current.setCreatePersona("builder"));
    expect(result.current.createName).toBe("");
  });

  it("submits a restored persona without supplying a session name", async () => {
    window.localStorage.setItem(
      "dispatch:persona:/repo/app",
      JSON.stringify("builder")
    );
    const { result } = await setup();
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toMatchObject({
      persona: "builder",
      name: "",
    });
  });
});

describe("agent launch projection", () => {
  it.each([
    ["opaque-controller", "project-a", "/repo/a"],
    ["opaque-repository", "project-a", ""],
    ["opaque-repository", null, ""],
  ] as const)(
    "seeds %s from projected inputs (%s)",
    async (targetKey, projectId, directory) => {
      const fallback = apiMock.getMockImplementation()!;
      apiMock.mockImplementation((url, opts) =>
        url === "/api/v1/launch-targets"
          ? Promise.resolve({ targets: [controller, repositoryTarget] })
          : url.startsWith("/api/v1/launch-targets/saved/agent/")
            ? Promise.resolve({ targetKey, projectId, directory })
            : fallback(url, opts)
      );
      const { result } = await setup({
        sourceAgentId: "selected",
        resolveDefaultCwd: () => "/srv/fixture/checkout",
      });
      await waitFor(() => expect(result.current.launch.key).toBe(targetKey));
      await waitFor(() =>
        expect(result.current.createCwd).toBe(
          directory || (projectId ? "/repo/a" : "")
        )
      );
      if (targetKey === "opaque-repository") {
        expect(result.current.createProjectId).toBe(projectId);
        act(() => result.current.chooseTarget(controller.key));
        expect(result.current.createCwd).toBe("");
        expect(result.current.createProjectId).toBe(null);
      }
    }
  );
});

it("keeps main's saved-model payload while a new folder's location data loads", async () => {
  const destination = "/repo/location-switch-pin";
  window.localStorage.setItem(
    `dispatch:model:claude:${destination}`,
    JSON.stringify("retained")
  );
  queryClient.setQueryData(["agent-models"], {
    models: { claude: [{ id: "retained", label: "Retained" }] },
  });
  const fallback = apiMock.getMockImplementation()!;
  apiMock.mockImplementation((url, init) =>
    url.startsWith("/fixture/controller?") &&
    new URL(url, "http://fixture").searchParams.get("directory") === destination
      ? new Promise(() => {})
      : fallback(url, init)
  );
  const { result } = await setup();
  await waitFor(() =>
    expect(
      result.current.modelOptions.some((option) => option.id === "retained")
    ).toBe(true)
  );
  act(() => result.current.setCreateCwd(destination));
  expect(result.current.targetData.data).toBeUndefined();
  await act(async () => result.current.handleSubmit(submitEvent()));
  expect(agentsPostJson()).toMatchObject({
    cwd: destination,
    model: "retained",
  });
});

it.each(["pending", "failed"])(
  "never exposes a selected runner directory while its projection is %s",
  async (state) => {
    const fallback = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((url, opts) =>
      url === "/api/v1/launch-targets"
        ? Promise.resolve({ targets: [controller, repositoryTarget] })
        : url.startsWith("/api/v1/launch-targets/saved/agent/")
          ? state === "failed"
            ? Promise.reject(new Error("fixture projection failure"))
            : new Promise(() => {})
          : fallback(url, opts)
    );
    const { result } = await setup({
      sourceAgentId: "selected",
      resolveDefaultCwd: () => "/srv/fixture/checkout",
    });
    expect(result.current.createCwd).toBe("");
    expect(result.current.cwdHistory).toEqual([]);
    if (state === "failed")
      await waitFor(() =>
        expect(result.current.launch.projection.isError).toBe(true)
      );
    act(() => result.current.chooseTarget(controller.key));
    expect(result.current.createCwd).toBe("");
    expect(result.current.cwdHistory).toEqual([]);
  }
);

it("offers only server-validated folder history, including after a projection failure", async () => {
  window.localStorage.setItem(
    CWD_HISTORY_KEY,
    JSON.stringify(["/srv/fixture/checkout", "/repo/prior"])
  );
  const fallback = apiMock.getMockImplementation()!;
  apiMock.mockImplementation((url, opts) =>
    url === "/api/v1/launch-targets"
      ? Promise.resolve({
          targets: [{ ...controller, historyUrl: "/fixture-safe-history" }],
        })
      : url.startsWith("/fixture-safe-history?")
        ? Promise.resolve({ projects: ["/repo/prior"] })
        : url.startsWith("/api/v1/launch-targets/saved/agent/")
          ? Promise.reject(new Error("fixture projection failure"))
          : fallback(url, opts)
  );
  const { result } = await setup({
    sourceAgentId: "selected",
    resolveDefaultCwd: () => "/srv/fixture/checkout",
  });
  await waitFor(() =>
    expect(result.current.launch.projection.isError).toBe(true)
  );
  expect(result.current.createCwd).toBe("");
  act(() => result.current.chooseTarget(controller.key));
  await waitFor(() =>
    expect(result.current.cwdHistory).toEqual(["/repo/prior"])
  );
  expect(result.current.createCwd).toBe("");
  expect(
    apiMock.mock.calls.some(([url]) =>
      url.includes(encodeURIComponent("/srv/fixture/checkout"))
    )
  ).toBe(true);
});

it("takes folder list, counts and icons from the selected target response", async () => {
  const fallback = apiMock.getMockImplementation()!;
  apiMock.mockImplementation((url, opts) => {
    if (url === "/api/v1/launch-targets")
      return Promise.resolve({
        targets: [{ ...controller, historyUrl: "/fixture-target-history" }],
      });
    if (url.startsWith("/fixture-target-history?"))
      return Promise.resolve({
        projects: ["/work/alpha"],
        projectOptions: [
          {
            path: "/work/alpha",
            usageCount: 2,
            latestCreatedAt: "2026-01-01",
            iconUrl: "/local-alpha.png",
          },
        ],
      });
    if (url.startsWith("/api/v1/history/projects"))
      return Promise.resolve({
        projects: ["/work/alpha"],
        projectOptions: [
          {
            path: "/work/alpha",
            usageCount: 3,
            latestCreatedAt: "2026-01-02",
            iconUrl: "/runner-alpha.png",
          },
        ],
      });
    return fallback(url, opts);
  });
  const { result } = await setup();
  await waitFor(() =>
    expect(result.current.cwdHistory).toEqual(["/work/alpha"])
  );
  expect(result.current.cwdHistoryMetadata["/work/alpha"]).toEqual({
    usageCount: 2,
    iconUrl: "/local-alpha.png",
  });
  expect(
    apiMock.mock.calls.some(([url]) =>
      url.startsWith("/api/v1/history/projects")
    )
  ).toBe(false);
});

it.each([false, true])(
  "launches a repository-only project without a folder (Local: %s)",
  async (local) => {
    const original = apiMock.getMockImplementation()!;
    const target = {
      ...(local ? controller : repositoryTarget),
      location: {
        folders: local,
        projects: [
          {
            id: "repo-only",
            name: "Repo",
            repoRoot: null,
            repository: "https://github.com/org/repo",
          },
        ],
      },
    };
    apiMock.mockImplementation(async (path, init) => {
      if (path === "/api/v1/launch-targets") return { targets: [target] };
      if (path === "/api/v1/projects") return target.location.projects;
      return original(path, init);
    });
    const { result } = await setup();
    act(() => {
      result.current.setCreateProjectId("repo-only");
      result.current.setCreateCwd("");
    });
    await waitFor(() => expect(result.current.locationReady).toBe(true));
    await act(async () => {
      await result.current.handleSubmit(submitEvent());
    });
    expect(agentsPostJson()).toMatchObject({
      projectId: "repo-only",
      ...(local ? {} : { runner: "fixture" }),
    });
    expect(agentsPostJson()).not.toHaveProperty("cwd");
  }
);

it("keeps a source Local agent's repository-only project instead of turning its managed checkout into a Folder launch", async () => {
  const project = {
    id: "repository-project",
    repoRoot: null,
    repository: "https://github.com/source/repository",
  };
  queryClient.setQueryData(["projects"], [project]);
  queryClient.setQueryDefaults(["projects"], { staleTime: Infinity });
  const fallback = apiMock.getMockImplementation()!;
  apiMock.mockImplementation((url, init) =>
    url === "/api/v1/launch-targets"
      ? Promise.resolve({
          targets: [
            {
              ...controller,
              location: { folders: true, projects: [project] },
            },
          ],
        })
      : url.startsWith("/api/v1/launch-targets/saved/agent/")
        ? Promise.resolve({
            targetKey: controller.key,
            projectId: project.id,
            directory: "/managed/repository/worktree",
          })
        : fallback(url, init)
  );
  const { result } = await setup({ sourceAgentId: "source" });
  await waitFor(() => expect(result.current.createProjectId).toBe(project.id));
  expect(result.current.createCwd).toBe("");
  expect(result.current.worktreeAvailable).toBe(true);
  await act(async () => result.current.handleSubmit(submitEvent()));
  expect(agentsPostJson()).toMatchObject({ projectId: project.id });
  expect(agentsPostJson()).not.toHaveProperty("cwd");
});

it("still probes Git for a folder-backed project without a repository origin", async () => {
  const project = {
    id: "folder-no-origin",
    repoRoot: "/folder/no-origin",
    repository: null,
  };
  queryClient.setQueryData(["projects"], [project]);
  queryClient.setQueryDefaults(["projects"], { staleTime: Infinity });
  const fallback = apiMock.getMockImplementation()!;
  apiMock.mockImplementation((url, init) =>
    url === "/api/v1/launch-targets"
      ? Promise.resolve({
          targets: [
            {
              ...controller,
              location: { folders: true, projects: [project] },
            },
          ],
        })
      : url.includes("/path-info?path=")
        ? Promise.resolve(REPO_INFO)
        : fallback(url, init)
  );
  const { result } = await setup({ initialProjectId: project.id });
  await waitFor(() => expect(result.current.worktreeAvailable).toBe(true));
  expect(result.current.createCwd).toBe(project.repoRoot);
});

it.each([controller, repositoryTarget])(
  "keeps explicit type, model and effort through a project change on $name",
  async (target) => {
    const projects = [
      {
        id: "choice-a",
        repoRoot: null,
        repository: "https://github.com/org/a",
      },
      {
        id: "choice-b",
        repoRoot: null,
        repository: "https://github.com/org/b",
      },
    ];
    const catalog = {
      models: {
        claude: [
          {
            id: "haiku",
            label: "Haiku",
            effort: [{ value: "high", name: "High" }],
          },
          { id: "sonnet", label: "Sonnet" },
        ],
      },
      defaults: { claude: "sonnet" },
    };
    const fallback = apiMock.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    apiMock.mockImplementation(async (url, init) => {
      if (url === "/api/v1/launch-targets")
        return {
          targets: [
            { ...target, location: { ...target.location, projects } },
            {
              ...repositoryTarget,
              key: "second-host",
              dataUrl: "/fixture/second-host",
              location: { folders: false, projects },
            },
          ],
        };
      if (url === "/api/v1/projects") return projects;
      if (url.startsWith("/fixture/") && !url.includes("branches")) {
        const data = (await fallback(url, init)) as Record<string, unknown>;
        const projectId = new URL(url, "http://fixture").searchParams.get(
          "projectId"
        );
        if (projectId === "choice-b") await pending;
        return {
          ...data,
          catalog,
          defaults: { baseBranch: "", preferenceKey: projectId ?? "initial" },
        };
      }
      return fallback(url, init);
    });
    jotaiStore.set(createAgentModelPrefAtom("claude:choice-b"), "sonnet");
    const { result } = await setup({ initialProjectId: "choice-a" });
    await waitFor(() => expect(result.current.modelOptions).toHaveLength(2));
    act(() => {
      result.current.setCreateModel("haiku");
    });
    await waitFor(() => expect(result.current.workloadEffort).toBeDefined());
    act(() => {
      result.current.setCreateEffort("high");
      result.current.setCreateProjectId("choice-b");
    });
    expect(result.current.createModel).toBe("haiku");
    expect(result.current.createType).toBe("claude");
    expect(result.current.createEffort).toBe("high");
    await act(async () => {
      release();
    });
    await waitFor(() =>
      expect(result.current.targetData.data?.defaults.preferenceKey).toBe(
        "choice-b"
      )
    );
    act(() => result.current.chooseTarget("second-host"));
    expect(result.current.createModel).toBe("haiku");
    expect(result.current.createEffort).toBe("high");
    await waitFor(() => expect(result.current.targetData.isSuccess).toBe(true));
    expect(result.current.createModel).toBe("haiku");
    expect(result.current.createType).toBe("claude");
    expect(result.current.createEffort).toBe("high");
    act(() => result.current.setCreateEffort("high"));
    expect(
      jotaiStore.get(createAgentEffortPrefAtom("claude:choice-b:haiku"))
    ).toBe("high");
    await act(async () => result.current.handleSubmit(submitEvent()));
    expect(agentsPostJson()).toMatchObject({
      model: "haiku",
      effort: "high",
      type: "claude",
      projectId: "choice-b",
    });
  }
);

it("clears an explicit model only after the new target confirms it is unavailable", async () => {
  const fallback = apiMock.getMockImplementation()!;
  apiMock.mockImplementation(async (url, init) => {
    if (url === "/api/v1/launch-targets")
      return { targets: [controller, repositoryTarget] };
    if (url.startsWith("/fixture/")) {
      const data = (await fallback(url, init)) as Record<string, unknown>;
      return {
        ...data,
        catalog: {
          models: {
            claude: [
              {
                id: url.startsWith(controller.dataUrl) ? "haiku" : "sonnet",
                label: "Model",
              },
            ],
          },
        },
      };
    }
    return fallback(url, init);
  });
  const { result } = await setup();
  await waitFor(() => expect(result.current.modelOptions).toHaveLength(1));
  act(() => {
    result.current.setCreateModel("haiku");
    result.current.chooseTarget(repositoryTarget.key);
  });
  expect(result.current.createModel).toBe("haiku");
  await waitFor(() => expect(result.current.createModel).toBeNull());
});
