// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { waitFor } from "@/test-utils/wait-for";

async function advanceTimers(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
import { createStore, Provider } from "jotai";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { createAgentLastCwdAtomFamily } from "@/lib/store";
import { api } from "@/lib/api";
import { RunnerRepositoryPicker } from "./runner-repository-picker";
import { CreateAgentDialog } from "./create-agent-dialog";
import { describeDraft } from "./create-agent-dialog-utils";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

const types = ["codex", "claude", "opencode", "antigravity"] as const;
const catalog = {
  models: Object.fromEntries(
    types.map((type) => [
      type,
      [
        { id: `${type}-first`, label: `${type} First` },
        { id: `${type}-second`, label: `${type} Second` },
      ],
    ])
  ),
  defaults: Object.fromEntries(types.map((type) => [type, `${type}-second`])),
};

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  createAgentLastCwdAtomFamily.setShouldRemove(() => true);
  createAgentLastCwdAtomFamily.setShouldRemove(null);
  vi.resetAllMocks();
});

function mount(
  type: (typeof types)[number],
  response: object = catalog,
  withRunner = false,
  initialEntry = "/agents?project=p1",
  localPicker = false,
  task: { id: string; title: string; projectId: string } | null = null,
  repositoryOnly = false,
  labels: { project?: string; runner?: string } = {},
  store = createStore(),
  setOpen: (open: boolean) => void = vi.fn()
) {
  let engineOptions: object[] = [];
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/api/v1/agent-models") return response;
    if (path === "/api/v1/launch-targets")
      return {
        targets: [
          {
            key: "controller-choice",
            name: "Local",
            status: "online",
            location: {
              folders: true,
              ...(localPicker && {
                repositorySearchUrl: "/fixture/local-repositories",
                projects: [
                  {
                    id: "p1",
                    name: labels.project ?? "Sample Project",
                    repoRoot: repositoryOnly ? null : "/repo",
                    repository: "https://github.com/example/project",
                  },
                  {
                    id: "p2",
                    name: "Folder Only",
                    repoRoot: "/folder",
                    repository: null,
                  },
                ],
              }),
            },
            dataUrl: "/fixture/controller",
            pathInfoUrl: "/api/v1/system/path-info?runner=fixture-default",
            pathCompletionsUrl:
              "/api/v1/system/path-completions?runner=fixture-default",
            branchesUrl: "/fixture/controller/branches",
            defaultBaseBranch: "main",
            launchFields: {},
            selectionFields: { runner: "controller" },
          },
          ...(withRunner
            ? [
                {
                  key: "runner-choice",
                  name: labels.runner ?? "Runner A",
                  status: "online",
                  location: {
                    folders: false,
                    repositorySearchUrl:
                      "/api/v1/runners/runner-a/repository-search",
                    projects: [
                      {
                        id: "p1",
                        name: labels.project ?? "Sample Project",
                        repoRoot: repositoryOnly ? null : "/repo",
                        repository: "https://github.com/example/project.git",
                      },
                    ],
                  },
                  dataUrl: "/fixture/runner",
                  branchesUrl: "/fixture/runner/branches",
                  defaultBaseBranch: "",
                  launchFields: { runner: "runner-a" },
                  selectionFields: { runner: "runner-a" },
                },
              ]
            : []),
        ],
      };
    if (path.startsWith("/fixture/") && path.includes("/branches?"))
      return { branches: ["trunk", "release"], defaultBranch: "trunk" };
    if (path.startsWith("/fixture/")) {
      const target = new URL(path, "http://fixture");
      return {
        catalog: response,
        agentTypes: [...types],
        engineOptions,
        directory:
          !repositoryOnly && target.pathname === "/fixture/controller"
            ? "/repo"
            : "",
        personasUrl: "/api/v1/personas?fixture=1",
        branchesUrl: `${target.pathname}/branches?projectId=p1`,
        defaults: {
          preferenceKey: target.pathname,
          baseBranch:
            !repositoryOnly && target.pathname === "/fixture/controller"
              ? "main"
              : "",
          launchFields:
            target.pathname === "/fixture/controller"
              ? {}
              : { runner: "runner-a" },
        },
      };
    }
    if (path === "/api/v1/projects") {
      return [
        {
          id: "p1",
          name: labels.project ?? "Sample Project",
          repoRoot: repositoryOnly ? null : "/repo",
        },
        { id: "p2", name: "Folder Only", repoRoot: "/folder" },
      ];
    }
    if (path === "/api/runners")
      return {
        runners: withRunner
          ? [
              {
                id: "runner-a",
                name: labels.runner ?? "Runner A",
                status: "online",
              },
            ]
          : [],
      };
    if (path === "/api/v1/projects/p1/repository")
      return { url: "https://github.com/example/project.git" };
    if (path === "/api/v1/projects/p2/repository") return { url: null };
    if (path.startsWith("/api/v1/git/branches?"))
      return { branches: ["trunk", "release"], defaultBranch: "trunk" };
    if (path.startsWith("/api/v1/personas?")) return { personas: [] };
    if (path === "/api/v1/engine-management/status?runnerId=fixture-default")
      return { engines: [] };
    if (path === "/api/v1/system/defaults") return { homeDir: "/repo" };
    if (path.includes("/path-info?"))
      return { exists: true, isDirectory: true, isGitRepo: false };
    return { projects: [] };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Provider store={store}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <CreateAgentDialog
            open
            task={task}
            enabledAgentTypes={[...types]}
            initialAgentType={type}
            setOpen={setOpen}
            resolveDefaultCwd={() => "/repo"}
            onCreated={vi.fn()}
          />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>
  );
  return {
    client,
    setEngines: (next: object[]) => {
      engineOptions = next;
    },
    setCatalog: (next: object) => {
      response = next;
    },
  };
}

it.each(types)("shows %s's stored default and model choices", async (type) => {
  mount(type);
  const model = await screen.findByRole("combobox", { name: "Model" });
  await within(model).findByText(`${type} Second`);
  fireEvent.keyDown(model, { key: "ArrowDown" });
  const list = screen.getByRole("listbox");
  expect(list.className).toContain(
    "max-h-[clamp(4rem,var(--radix-select-content-available-height),24rem)]"
  );
  const choices = within(list).getAllByRole("option");
  expect(choices.map((choice) => choice.textContent)).toEqual([
    `${type} First`,
    `${type} Second`,
  ]);
  expect(choices[1]?.getAttribute("data-state")).toBe("checked");
});

it.each(types)(
  "keeps %s's project menu out of the layout when closed and usable when open",
  async (type) => {
    mount(type);
    const project = await screen.findByRole("combobox", {
      name: "Choose project",
    });
    await waitFor(() => expect(project).toHaveProperty("disabled", false));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(
      project.parentElement?.previousElementSibling?.getAttribute("aria-label")
    ).toBe("Launch location type");
    fireEvent.keyDown(project, { key: "ArrowDown" });
    const menu = screen.getByRole("listbox");
    expect(menu.className).toContain(
      "max-h-[clamp(4rem,var(--radix-select-content-available-height),18rem)]"
    );
    expect(
      within(menu).getByRole("option", { name: /Sample Project/ })
    ).toBeDefined();
  }
);

it("replaces the empty fallback when the open dialog receives a learned catalog", async () => {
  const { client, setCatalog } = mount("opencode", {
    models: { opencode: [] },
  });
  const model = await screen.findByRole("combobox", { name: "Model" });
  await within(model).findByText("Use engine setting");
  expect(model).toHaveProperty("disabled", false);

  setCatalog(catalog);
  await act(() => client.invalidateQueries({ queryKey: ["agent-models"] }));

  await within(model).findByText("opencode Second");
  expect(model).toHaveProperty("disabled", false);
});

it("requires a runner project and loads branches from its repository", async () => {
  mount("codex", catalog, true, "/agents");
  const originalApi = vi.mocked(api).getMockImplementation()!;
  let finishBranches:
    | ((value: { branches: string[]; defaultBranch: string }) => void)
    | undefined;
  vi.mocked(api).mockImplementation((path, init) =>
    path.startsWith("/fixture/runner/branches?")
      ? new Promise((resolve) => {
          finishBranches = resolve;
        })
      : originalApi(path, init)
  );
  const machine = await screen.findByRole("combobox", { name: "Runs on" });
  fireEvent.keyDown(machine, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: /Runner A/ }));

  const project = screen.getByRole("combobox", {
    name: "Project or repository",
  });
  const submit = screen.getByRole("button", { name: "Create agent" });
  expect(project.getAttribute("aria-required")).toBe("true");
  expect(submit).toHaveProperty("disabled", true);
  expect(screen.queryByTestId("project-location")).toBeNull();
  expect(screen.queryByTestId("create-agent-cwd")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Workspace" })).toBeNull();

  const startingBefore = screen.getByRole("combobox", {
    name: "Starting branch",
  });
  const newBranchBefore = screen.getByRole("checkbox", {
    name: "Toggle new branch creation",
  });
  const nameBefore = screen.getByRole("textbox", { name: "New branch name" });
  expect(startingBefore).toHaveProperty("disabled", true);
  expect(startingBefore.closest(".min-h-20")).toBeTruthy();
  expect(newBranchBefore).toHaveProperty("disabled", true);
  expect(nameBefore).toHaveProperty("disabled", true);
  expect(screen.getByTestId("create-agent-worktree")).toHaveProperty(
    "disabled",
    true
  );
  const expanded = startingBefore.closest("[aria-hidden]")!;
  expect(expanded.getAttribute("aria-hidden")).toBe("false");
  expect(expanded.hasAttribute("inert")).toBe(false);
  const expandedClass = expanded.className;

  await waitFor(() => expect(project).toHaveProperty("disabled", false));
  fireEvent.click(project);
  const menu = screen.getByRole("listbox");
  expect(
    within(menu).queryByRole("option", { name: "Folder Only" })
  ).toBeNull();
  fireEvent.click(within(menu).getByRole("option", { name: "Sample Project" }));

  const startingBranch = await screen.findByRole("combobox", {
    name: "Starting branch",
  });
  await waitFor(() => expect(finishBranches).toBeDefined());
  expect(startingBranch.closest("[aria-hidden]")?.className).toBe(
    expandedClass
  );
  expect(startingBranch).toHaveProperty("disabled", false);
  await act(async () => {
    finishBranches!({ branches: ["trunk", "release"], defaultBranch: "trunk" });
  });
  expect(startingBranch.closest("[aria-hidden]")?.className).toBe(
    expandedClass
  );
  fireEvent.click(startingBranch);
  await screen.findByRole("option", { name: "trunk" });
  expect(api).toHaveBeenCalledWith("/fixture/runner/branches?projectId=p1");
  fireEvent.click(screen.getByRole("option", { name: "trunk" }));
  expect(submit).toHaveProperty("disabled", false);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Toggle new branch creation" })
  );
  expect(
    screen.getByRole("combobox", { name: "Starting branch" })
  ).toBeDefined();
});

it.each([true, false])(
  "selects a searched repository by project (existing: %s)",
  async (existing) => {
    vi.useFakeTimers();
    mount("codex", catalog, true, "/agents");
    const original = vi.mocked(api).getMockImplementation()!;
    const repository = "https://github.com/example/new-repo";
    const picked = {
      id: "picked",
      name: "new-repo",
      repoRoot: null,
      repository,
    };
    let created = false;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path.includes("/repository-search?"))
        return {
          repositories: [{ name: "example/new-repo", url: repository }],
        };
      if (path === "/api/runners")
        return {
          runners: [
            {
              id: "runner-a",
              name: "Runner A",
              status: "online",
              repositoryPicker: true,
            },
          ],
        };
      if (path === "/api/v1/projects" && init?.method === "POST") {
        created = true;
        return picked;
      }
      if (
        path === "/api/v1/projects" ||
        path.startsWith("/api/v1/projects?repository=")
      )
        return existing || created ? [picked] : [];
      if (path === "/api/v1/projects/picked/repository")
        return { url: repository + ".git" };
      const response = (await original(path, init)) as {
        targets: { location: { projects: (typeof picked)[] } }[];
      };
      if (path === "/api/v1/launch-targets" && (existing || created))
        response.targets[1].location.projects.push(picked);
      return response;
    });
    await advanceTimers(0);
    const machine = screen.getByRole("combobox", { name: "Runs on" });
    fireEvent.keyDown(machine, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: /Runner A/ }));
    await advanceTimers(0);
    fireEvent.click(
      screen.getByRole("combobox", { name: "Project or repository" })
    );
    fireEvent.change(
      screen.getByPlaceholderText(
        "Search projects or your repos, or paste a URL"
      ),
      { target: { value: "new-repo" } }
    );
    await advanceTimers(300);
    await advanceTimers(0);
    fireEvent.click(screen.getByRole("option", { name: "example/new-repo" }));
    await advanceTimers(0);
    expect(
      screen.getByRole("combobox", { name: "Project or repository" })
        .textContent
    ).toContain("new-repo");
    const posts = vi
      .mocked(api)
      .mock.calls.filter(
        ([path, init]) => path === "/api/v1/projects" && init?.method === "POST"
      );
    expect(posts).toHaveLength(existing ? 0 : 1);
    if (!existing)
      expect(JSON.parse(posts[0]![1]!.body as string)).toMatchObject({
        repository,
        name: "new-repo",
      });
  }
);

function mountRepositoryPicker() {
  const onRepository = vi.fn();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RunnerRepositoryPicker
        searchUrl="/fixture/search"
        projectId="linked"
        projects={[
          {
            id: "linked",
            name: "Repo project",
            repository: "https://github.com/acme/repo.git",
            repoRoot: null,
            color: "#9575ed",
            extraRoots: [],
            iconOverride: null,
            createdAt: "",
            updatedAt: "",
          },
        ]}
        onProject={vi.fn()}
        onRepository={onRepository}
      />
    </QueryClientProvider>
  );
  return onRepository;
}

it("shows project repository details and annotates linked repository rows without changing selection", async () => {
  vi.useFakeTimers();
  vi.mocked(api).mockResolvedValue({
    repositories: [
      { name: "acme/repo", url: "https://github.com/acme/repo" },
      {
        name: "a-very-long-organization/new-repo",
        url: "https://github.com/a-very-long-organization/new-repo",
      },
    ],
  });
  const onRepository = mountRepositoryPicker();
  fireEvent.click(
    screen.getByRole("combobox", { name: "Project or repository" })
  );
  const projectRow = screen.getByRole("option", { name: "Repo project" });
  expect(within(projectRow).getByText("acme/repo")).toBeTruthy();
  expect(within(projectRow).getByLabelText("Selected")).toBeTruthy();
  fireEvent.change(
    screen.getByPlaceholderText(
      "Search projects or your repos, or paste a URL"
    ),
    { target: { value: "repo" } }
  );
  await advanceTimers(300);
  await advanceTimers(0);
  const linked = screen.getByRole("option", { name: "acme/repo" });
  expect(within(linked).getByLabelText("Repo project")).toBeTruthy();
  expect(within(linked).getByLabelText("Selected")).toBeTruthy();
  const fresh = screen.getByRole("option", {
    name: "a-very-long-organization/new-repo",
  });
  expect(within(fresh).queryByLabelText("Selected")).toBeNull();
  fireEvent.click(fresh);
  expect(onRepository).toHaveBeenCalledWith(
    "https://github.com/a-very-long-organization/new-repo"
  );
});

it("displays a pasted URL as owner/repo while selecting its original URL", async () => {
  const onRepository = mountRepositoryPicker();
  await act(async () => {});
  fireEvent.click(
    screen.getByRole("combobox", { name: "Project or repository" })
  );
  const url = "https://github.com/acme/pasted-repo.git";
  fireEvent.change(
    screen.getByPlaceholderText(
      "Search projects or your repos, or paste a URL"
    ),
    { target: { value: url } }
  );
  const option = await screen.findByRole("option", {
    name: "acme/pasted-repo",
  });
  expect(within(option).getByText("pasted-repo")).toBeTruthy();
  fireEvent.click(option);
  expect(onRepository).toHaveBeenCalledWith(url);
});

it("presents search failures as status text rather than selectable rows", async () => {
  vi.useFakeTimers();
  vi.mocked(api).mockRejectedValue(new Error("offline"));
  mountRepositoryPicker();
  await advanceTimers(0);
  fireEvent.click(
    screen.getByRole("combobox", { name: "Project or repository" })
  );
  fireEvent.change(
    screen.getByPlaceholderText(
      "Search projects or your repos, or paste a URL"
    ),
    { target: { value: "missing" } }
  );
  await advanceTimers(300);
  await advanceTimers(0);
  expect(screen.getByRole("status").textContent).toBe(
    "Couldn’t search repositories."
  );
  expect(screen.queryByRole("option")).toBeNull();
});

it("keeps the list height fixed across loading, results, empty and error states", async () => {
  vi.useFakeTimers();
  let finish!: (value: {
    repositories: { name: string; url: string }[];
  }) => void;
  vi.mocked(api).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  mountRepositoryPicker();
  await advanceTimers(0);
  fireEvent.click(
    screen.getByRole("combobox", { name: "Project or repository" })
  );
  const list = screen.getByRole("listbox");
  const fixedClass = list.className;
  expect(fixedClass.split(" ")).toContain("h-80");
  const search = screen.getByPlaceholderText(
    "Search projects or your repos, or paste a URL"
  );
  fireEvent.change(search, { target: { value: "repo" } });
  await advanceTimers(300);
  expect(api).toHaveBeenCalled();
  expect(screen.getByText("Your GitHub repositories")).toBeTruthy();
  expect(screen.getByRole("listbox").className).toBe(fixedClass);
  await act(async () => {
    finish({
      repositories: [
        { name: "acme/repo", url: "https://github.com/acme/repo" },
      ],
    });
  });
  await advanceTimers(0);
  screen.getByRole("option", { name: "acme/repo" });
  expect(screen.getByRole("listbox").className).toBe(fixedClass);
  vi.mocked(api).mockResolvedValue({ repositories: [] });
  fireEvent.change(search, { target: { value: "nothing" } });
  await advanceTimers(300);
  await advanceTimers(0);
  expect(screen.getByRole("status").textContent).toBe("No matches.");
  expect(screen.getByRole("listbox").className).toBe(fixedClass);
  vi.mocked(api).mockRejectedValue(new Error("offline"));
  fireEvent.change(search, { target: { value: "offline" } });
  await advanceTimers(300);
  await advanceTimers(0);
  expect(screen.getByRole("status").textContent).toBe(
    "Couldn’t search repositories."
  );
  expect(screen.getByRole("listbox").className).toBe(fixedClass);
});

it("adds Local repository search alongside the unchanged folder path and history", async () => {
  vi.useFakeTimers();
  mount("codex", catalog, false, "/agents", true);
  const original = vi.mocked(api).getMockImplementation()!;
  const repo = {
    id: "local-repository",
    name: "local-repo",
    repoRoot: null,
    repository: "https://github.com/org/local-repo",
  };
  let created = false;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/v1/agents" && init?.method === "POST")
      return { agent: { id: "created", type: "codex" } };
    if (path.startsWith("/fixture/local-repositories?"))
      return {
        repositories: [{ name: "org/local-repo", url: repo.repository }],
      };
    if (path.startsWith("/api/v1/projects?repository=")) return [];
    if (path === "/api/v1/projects" && init?.method === "POST") {
      created = true;
      return repo;
    }
    const value = await original(path, init);
    if (created && path === "/api/v1/projects")
      return [...(value as object[]), repo];
    if (created && path === "/api/v1/launch-targets") {
      const targets = value as {
        targets: { location: { projects: object[] } }[];
      };
      targets.targets[0].location.projects.push(repo);
    }
    return value;
  });
  await advanceTimers(0);
  const folder = screen.getByTestId("create-agent-cwd");
  fireEvent.change(folder, { target: { value: "/local/custom-folder" } });
  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  await advanceTimers(0);
  const picker = screen.getByRole("combobox", {
    name: "Project or repository",
  });
  fireEvent.click(picker);
  fireEvent.change(
    screen.getByPlaceholderText(
      "Search projects or your repos, or paste a URL"
    ),
    { target: { value: "local-repo" } }
  );
  await advanceTimers(300);
  await advanceTimers(0);
  fireEvent.click(screen.getByRole("option", { name: "org/local-repo" }));
  await advanceTimers(0);
  expect(picker.textContent).toContain("local-repo");
  expect(folder.closest("[hidden]")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
  await advanceTimers(0);
  expect(
    vi
      .mocked(api)
      .mock.calls.some(
        ([path, init]) => path === "/api/v1/agents" && init?.method === "POST"
      )
  ).toBe(true);
  const launch = vi
    .mocked(api)
    .mock.calls.find(
      ([path, init]) => path === "/api/v1/agents" && init?.method === "POST"
    )!;
  expect(JSON.parse(String(launch[1]!.body))).toMatchObject({
    projectId: repo.id,
  });
  expect(JSON.parse(String(launch[1]!.body))).not.toHaveProperty("cwd");
  fireEvent.click(screen.getByRole("radio", { name: "Folder" }));
  expect((folder as HTMLInputElement).value).toBe("/local/custom-folder");
  expect(folder.closest("[hidden]")).toBeNull();
});

it("lets Local search for its first project without an existing project", async () => {
  const { client } = mount("codex", catalog, false, "/agents", true);
  const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/v1/projects") return [];
    const value = await original(path, init);
    if (path === "/api/v1/launch-targets")
      (
        value as { targets: { location: { projects: object[] } }[] }
      ).targets[0].location.projects = [];
    return value;
  });
  await act(async () => {});
  await act(async () => {
    await Promise.all([
      client.refetchQueries({ queryKey: ["projects"] }),
      client.refetchQueries({ queryKey: ["launch-targets"] }),
    ]);
  });
  await screen.findByRole("radio", { name: "Project" });
  await waitFor(() =>
    expect(screen.getByRole("radio", { name: "Project" })).toHaveProperty(
      "disabled",
      false
    )
  );
  const folder = screen.getByTestId("create-agent-cwd");
  const branch = screen.getByTestId("create-agent-base-branch");
  expect(branch.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
    "true"
  );
  expect(branch.closest(".min-h-20")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  const trigger = await screen.findByRole("combobox", {
    name: "Project or repository",
  });
  const label = document.getElementById(
    trigger.getAttribute("aria-labelledby")!
  );
  expect(label?.className).toBe("text-body-sm font-medium text-foreground");
  expect(label?.getAttribute("for")).toBe(trigger.id);
  expect(branch.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
    "false"
  );
  expect(branch).toHaveProperty("disabled", true);
  expect(screen.getByTestId("create-agent-worktree-branch")).toHaveProperty(
    "disabled",
    true
  );
  fireEvent.click(screen.getByRole("radio", { name: "Folder" }));
  expect(screen.getByTestId("create-agent-cwd")).toBe(folder);
  expect(branch.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
    "true"
  );
  expect(branch.closest(".min-h-20")).toBeNull();
});

it.each(["Local", "Runner A"])(
  "task launch on %s enables branches for its repository-only project",
  async (host) => {
    const task = {
      id: "task-repository",
      title: "Build repository task",
      projectId: "p1",
    };
    mount("codex", catalog, true, "/agents", true, task, true);
    const original = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path, init) => {
      if (path === "/api/v1/agents" && init?.method === "POST")
        return Promise.resolve({ agent: { id: "task-agent", type: "codex" } });
      if (path === "/api/v1/tasks/task-repository/briefing")
        return Promise.resolve({ projectId: "p1", text: "Task briefing" });
      return original(path, init);
    });
    const machine = await screen.findByRole("combobox", { name: "Runs on" });
    if (host === "Runner A") {
      fireEvent.keyDown(machine, { key: "ArrowDown" });
      fireEvent.click(screen.getByRole("option", { name: /Runner A/ }));
    }
    expect(screen.getByTestId("create-agent-task").textContent).toContain(
      task.title
    );
    expect(screen.queryByTestId("project-location")).toBeNull();
    expect(screen.queryByTestId("create-agent-cwd")).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Project or repository" })
    ).toBeNull();
    const worktree = screen.getByRole("checkbox", {
      name: "Create managed git worktree",
    });
    await waitFor(() => expect(worktree).toHaveProperty("disabled", false));
    expect(worktree.getAttribute("data-state")).toBe("checked");
    const starting = screen.getByRole("combobox", { name: "Starting branch" });
    await waitFor(() => expect(starting).toHaveProperty("disabled", false));
    const hostPath =
      host === "Runner A" ? "/fixture/runner" : "/fixture/controller";
    await waitFor(() =>
      expect(
        vi.mocked(api).mock.calls.some(([path]) => {
          const url = new URL(path, "http://fixture");
          return (
            url.pathname === hostPath &&
            url.searchParams.get("projectId") === task.projectId
          );
        })
      ).toBe(true)
    );
    await waitFor(() =>
      expect(
        vi.mocked(api).mock.calls.some(([path]) => {
          const url = new URL(path, "http://fixture");
          return (
            url.pathname === `${hostPath}/branches` &&
            url.searchParams.get("projectId") === task.projectId
          );
        })
      ).toBe(true)
    );
    await waitFor(() =>
      expect(starting.querySelector(".dispatch-spinner-arc")).toBeNull()
    );
    const branch = screen.getByRole("textbox", { name: "New branch name" });
    expect(branch).toHaveProperty("disabled", false);
    fireEvent.change(branch, { target: { value: "feature/task-repository" } });
    fireEvent.click(starting);
    fireEvent.click(await screen.findByRole("option", { name: "release" }));
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() =>
      expect(
        vi
          .mocked(api)
          .mock.calls.some(
            ([path, init]) =>
              path === "/api/v1/agents" && init?.method === "POST"
          )
      ).toBe(true)
    );
    const call = vi
      .mocked(api)
      .mock.calls.find(
        ([path, init]) => path === "/api/v1/agents" && init?.method === "POST"
      )!;
    const payload = JSON.parse(String(call[1]!.body));
    expect(payload).toMatchObject({
      projectId: "p1",
      taskId: task.id,
      useWorktree: true,
      createNewBranch: true,
      baseBranch: "release",
      worktreeBranch: "feature/task-repository",
    });
    expect(payload).not.toHaveProperty("cwd");
    if (host === "Runner A") expect(payload.runner).toBe("runner-a");
    else expect(payload).not.toHaveProperty("runner");
  }
);

it.each([true, false])(
  "keeps task launch ready after choosing Haiku and a name on Local, then switching runner (repository-only=%s)",
  async (repositoryOnly) => {
    const task = {
      id: "hp-launch-smoke",
      title: "hp launch smoke",
      projectId: "p1",
    };
    const models = {
      ...catalog,
      models: {
        ...catalog.models,
        claude: [
          { id: "sonnet", label: "Sonnet" },
          { id: "haiku", label: "Haiku" },
        ],
      },
      defaults: { ...catalog.defaults, claude: "sonnet" },
    };
    mount("codex", models, true, "/agents", true, task, repositoryOnly, {
      project: "Hello-World",
      runner: "ubu",
    });
    const original = vi.mocked(api).getMockImplementation()!;
    let finishBranches:
      | ((value: { branches: string[]; defaultBranch: string }) => void)
      | undefined;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path.startsWith("/fixture/runner/branches?"))
        return new Promise((resolve) => {
          finishBranches = resolve;
        });
      if (path.startsWith("/fixture/controller/branches?"))
        return { branches: ["master", "release"], defaultBranch: "master" };
      if (path === `/api/v1/tasks/${task.id}/briefing`)
        return { projectId: task.projectId, text: "Task briefing" };
      if (path === "/api/v1/agents" && init?.method === "POST")
        return { agent: { id: "task-agent", type: "claude" } };
      return original(path, init);
    });
    const machine = await screen.findByRole("combobox", { name: "Runs on" });
    await within(machine).findByText("Local");
    const worktree = screen.getByRole("checkbox", {
      name: "Create managed git worktree",
    });
    const starting = screen.getByRole("combobox", { name: "Starting branch" });
    await waitFor(() => {
      expect(worktree).toHaveProperty("disabled", false);
      expect(starting).toHaveProperty("disabled", false);
      expect(starting.querySelector(".dispatch-spinner-arc")).toBeNull();
      expect(
        vi
          .mocked(api)
          .mock.calls.some(([path]) =>
            path.startsWith("/fixture/controller/branches?")
          )
      ).toBe(true);
    });
    const type = screen.getByRole("combobox", { name: "Type" });
    fireEvent.keyDown(type, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: /Claude/ }));
    const model = screen.getByRole("combobox", { name: "Model" });
    await within(model).findByText("Sonnet");
    fireEvent.keyDown(model, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Haiku" }));
    const name = screen.getByTestId("create-agent-name");
    fireEvent.change(name, { target: { value: "smoke on ubu" } });
    fireEvent.keyDown(machine, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: /ubu/ }));
    await waitFor(() => expect(finishBranches).toBeDefined());
    expect(screen.getByTestId("create-agent-task").textContent).toContain(
      "Hello-World"
    );
    expect(
      screen.queryByRole("combobox", { name: "Project or repository" })
    ).toBeNull();
    expect(worktree).toHaveProperty("disabled", false);
    expect(worktree.getAttribute("data-state")).toBe("checked");
    await act(async () =>
      finishBranches!({
        branches: ["master", "release"],
        defaultBranch: "master",
      })
    );
    await waitFor(() => {
      expect(starting).toHaveProperty("disabled", false);
      expect(starting.querySelector(".dispatch-spinner-arc")).toBeNull();
    });
    expect(model.textContent).toContain("Haiku");
    expect(
      screen.getByRole("combobox", { name: "Type" }).textContent
    ).toContain("Claude");
    expect(name).toHaveProperty("value", "smoke on ubu");
    const branch = screen.getByRole("textbox", { name: "New branch name" });
    expect(branch).toHaveProperty("disabled", false);
    fireEvent.change(branch, { target: { value: "feature/hp-launch-smoke" } });
    fireEvent.click(starting);
    fireEvent.click(await screen.findByRole("option", { name: "master" }));
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() =>
      expect(
        vi
          .mocked(api)
          .mock.calls.some(
            ([path, init]) =>
              path === "/api/v1/agents" && init?.method === "POST"
          )
      ).toBe(true)
    );
    const request = vi
      .mocked(api)
      .mock.calls.find(
        ([path, init]) => path === "/api/v1/agents" && init?.method === "POST"
      )!;
    const payload = JSON.parse(String(request[1]!.body));
    expect(payload).toMatchObject({
      taskId: task.id,
      projectId: task.projectId,
      runner: "runner-a",
      name: "smoke on ubu",
      type: "claude",
      model: "haiku",
      useWorktree: true,
      createNewBranch: true,
      worktreeBranch: "feature/hp-launch-smoke",
    });
    expect(payload).not.toHaveProperty("baseBranch");
    expect(
      vi
        .mocked(api)
        .mock.calls.some(
          ([path]) =>
            path.startsWith("/fixture/runner/branches?") &&
            new URL(path, "http://fixture").searchParams.get("projectId") ===
              task.projectId
        )
    ).toBe(true);
  }
);

it("recalls each engine’s saved model after switching types and reopening", async () => {
  const store = createStore();
  const change = async (label: string, value: string) => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: label }), {
      key: "ArrowDown",
    });
    fireEvent.click(await screen.findByRole("option", { name: value }));
  };
  mount(
    "antigravity",
    catalog,
    false,
    "/agents?project=p1",
    false,
    null,
    false,
    {},
    store
  );
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "antigravity Second"
  );
  await change("Model", "antigravity First");
  await change("Type", "Codex");
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "codex Second"
  );
  await change("Model", "codex First");
  await change("Type", "Antigravity");
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "antigravity First"
  );
  expect(
    JSON.parse(
      localStorage.getItem("dispatch:model:antigravity:/fixture/controller")!
    )
  ).toBe("antigravity-first");
  expect(
    JSON.parse(
      localStorage.getItem("dispatch:model:codex:/fixture/controller")!
    )
  ).toBe("codex-first");
  cleanup();
  mount(
    "antigravity",
    catalog,
    false,
    "/agents?project=p1",
    false,
    null,
    false,
    {},
    store
  );
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "antigravity First"
  );
  await change("Type", "Codex");
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "codex First"
  );
});

it.each(["antigravity", "claude", "codex"] as const)(
  "reuses the folder access preference for %s, including launches with context",
  async (type) => {
    localStorage.setItem("dispatch:fullAccess:/fixture/controller", "true");
    mount(type);
    await within(screen.getByRole("combobox", { name: "Model" })).findByText(
      `${type} Second`
    );
    const name = /Start in full access mode/;
    const toggle = await screen.findByRole("checkbox", { name });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("create-agent-with-context"));
    await screen.findByTestId("create-agent-context-form");
    fireEvent.submit(screen.getByTestId("create-agent-context-form"));
    await waitFor(() => {
      const request = vi
        .mocked(api)
        .mock.calls.find(
          ([url, init]) => url === "/api/v1/agents" && init?.method === "POST"
        );
      expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
        type,
        fullAccess: false,
      });
    });
  }
);

it.each(["config", "context"])(
  "blocks form submission when Antigravity becomes incompatible on the %s step",
  async (step) => {
    const { client, setEngines } = mount("antigravity");
    await within(
      await screen.findByRole("combobox", { name: "Model" })
    ).findByText("antigravity Second");
    await screen.findByRole("checkbox", { name: /Start in full access mode/ });
    if (step === "context")
      fireEvent.click(screen.getByTestId("create-agent-with-context"));
    setEngines([
      {
        id: "antigravity",
        installed: true,
        compatibilityError: "Update agy to 1.5.0 or newer.",
      },
    ]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["agent-models"] });
    });
    if (step === "context")
      await screen.findByText("Update agy to 1.5.0 or newer.");
    else await screen.findByText(/needs an update on/);
    const prefix = step === "context" ? "create-agent-context" : "create-agent";
    expect(screen.getByTestId(prefix + "-submit")).toHaveProperty(
      "disabled",
      true
    );
    if (step === "config")
      expect(screen.getByTestId("create-agent-with-context")).toHaveProperty(
        "disabled",
        true
      );
    fireEvent.submit(screen.getByTestId(prefix + "-form"));
    expect(
      vi
        .mocked(api)
        .mock.calls.some(
          ([url, init]) => url === "/api/v1/agents" && init?.method === "POST"
        )
    ).toBe(false);
  }
);

it("asks before a close throws away typed context", async () => {
  const setOpen = vi.fn();
  mount(
    "claude",
    catalog,
    false,
    "/agents?project=p1",
    false,
    null,
    false,
    {},
    createStore(),
    setOpen
  );
  await screen.findByRole("checkbox", { name: /Start in full access mode/ });
  await waitFor(() =>
    expect(screen.getByTestId("create-agent-with-context")).toHaveProperty(
      "disabled",
      false
    )
  );
  fireEvent.click(screen.getByTestId("create-agent-with-context"));
  fireEvent.change(await screen.findByTestId("create-agent-initial-prompt"), {
    target: { value: "Fix the flaky test" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await screen.findByText("Discard this draft?");
  screen.getByText("Your instructions will be lost.");
  expect(setOpen).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId("create-agent-discard-cancel"));
  await waitFor(() =>
    expect(screen.queryByText("Discard this draft?")).toBeNull()
  );
  expect(
    (screen.getByTestId("create-agent-initial-prompt") as HTMLTextAreaElement)
      .value
  ).toBe("Fix the flaky test");

  // Back on the first step the context is still held, so Cancel asks too.
  fireEvent.click(screen.getByTestId("create-agent-context-back"));
  fireEvent.click(await screen.findByTestId("create-agent-cancel"));
  fireEvent.click(await screen.findByTestId("create-agent-discard-confirm"));
  await waitFor(() => expect(setOpen).toHaveBeenCalledWith(false));
});

it("closes at once when no context was entered", async () => {
  const setOpen = vi.fn();
  mount(
    "claude",
    catalog,
    false,
    "/agents?project=p1",
    false,
    null,
    false,
    {},
    createStore(),
    setOpen
  );
  await screen.findByRole("checkbox", { name: /Start in full access mode/ });
  await waitFor(() =>
    expect(screen.getByTestId("create-agent-with-context")).toHaveProperty(
      "disabled",
      false
    )
  );
  fireEvent.click(screen.getByTestId("create-agent-with-context"));
  fireEvent.change(await screen.findByTestId("create-agent-initial-prompt"), {
    target: { value: "   " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(setOpen).toHaveBeenCalledWith(false);
  expect(screen.queryByText("Discard this draft?")).toBeNull();
});

it("names what a discard would lose", () => {
  expect(describeDraft("", 0, 0)).toBeNull();
  expect(describeDraft("  ", 0, 0)).toBeNull();
  expect(describeDraft("do it", 0, 0)).toBe("Your instructions");
  expect(describeDraft("", 1, 0)).toBe("1 file");
  expect(describeDraft("do it", 2, 0)).toBe("Your instructions and 2 files");
  expect(describeDraft("do it", 2, 1)).toBe(
    "Your instructions, 2 files and 1 link"
  );
});

it("keeps Local's Folder field free of another runner's checkout path and restores each runner's own folder on switch", async () => {
  const store = createStore();
  const ubuCheckout =
    "/var/lib/dispatch-runner/runner/sessions/agt_ubu123/checkout";
  localStorage.setItem("dispatch:lastUsedAgentCwd", ubuCheckout);
  store.set(createAgentLastCwdAtomFamily("runner-b-choice"), "/srv/runner-b");

  const localTarget = {
    key: "controller-choice",
    name: "Local",
    status: "online",
    location: { folders: true },
    dataUrl: "/fixture/controller",
    pathInfoUrl: "/api/v1/system/path-info?runner=runner-a",
    pathCompletionsUrl: "/api/v1/system/path-completions?runner=runner-a",
    branchesUrl: "/fixture/controller/branches",
    defaultBaseBranch: "main",
    launchFields: { runner: "runner-a" },
    selectionFields: { runner: "runner-a" },
  };
  const ubuTarget = {
    key: "ubu-choice",
    name: "ubu",
    status: "online",
    location: {
      folders: false,
      projects: [
        {
          id: "p1",
          name: "Dispatch",
          repoRoot: null,
          repository: "https://github.com/example/dispatch.git",
        },
      ],
    },
    dataUrl: "/fixture/ubu",
    branchesUrl: "/fixture/ubu/branches",
    defaultBaseBranch: "",
    launchFields: { runner: "ubu" },
    selectionFields: { runner: "ubu" },
  };
  const runnerBTarget = {
    key: "runner-b-choice",
    name: "Runner B",
    status: "online",
    location: { folders: true },
    dataUrl: "/fixture/runner-b",
    pathInfoUrl: "/api/v1/system/path-info?runner=runner-b",
    pathCompletionsUrl: "/api/v1/system/path-completions?runner=runner-b",
    branchesUrl: "/fixture/runner-b/branches",
    defaultBaseBranch: "main",
    launchFields: { runner: "runner-b" },
    selectionFields: { runner: "runner-b" },
  };

  const runnerCTarget = {
    key: "runner-c-choice",
    name: "Runner C",
    status: "online",
    location: { folders: true },
    dataUrl: "/fixture/runner-c",
    pathInfoUrl: "/api/v1/system/path-info?runner=runner-c",
    pathCompletionsUrl: "/api/v1/system/path-completions?runner=runner-c",
    branchesUrl: "/fixture/runner-c/branches",
    defaultBaseBranch: "main",
    launchFields: { runner: "runner-c" },
    selectionFields: { runner: "runner-c" },
  };

  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/v1/launch-targets")
      return {
        targets: [localTarget, ubuTarget, runnerBTarget, runnerCTarget],
      };
    if (path === "/api/runners")
      return {
        runners: [
          {
            id: "runner-a",
            name: "Local",
            builtIn: true,
            isDefault: true,
            status: "online",
          },
          {
            id: "ubu",
            name: "ubu",
            builtIn: false,
            isDefault: false,
            status: "online",
          },
          {
            id: "runner-b",
            name: "Runner B",
            builtIn: false,
            isDefault: false,
            status: "online",
          },
          {
            id: "runner-c",
            name: "Runner C",
            builtIn: false,
            isDefault: false,
            status: "online",
          },
        ],
      };
    if (path === "/api/v1/system/defaults") return { homeDir: "/Users/dev" };
    if (path.startsWith("/fixture/") && path.includes("/branches"))
      return { branches: ["main"], defaultBranch: "main" };
    if (path.startsWith("/fixture/")) {
      const target = new URL(path, "http://fixture");
      return {
        catalog,
        agentTypes: [...types],
        engineOptions: [],
        directory: "",
        personasUrl: "/api/v1/personas?fixture=1",
        branchesUrl: `${target.pathname}/branches`,
        defaults: {
          preferenceKey: target.pathname,
          baseBranch: "main",
          launchFields: {},
        },
      };
    }
    if (path === "/api/v1/projects") return [];
    if (path.startsWith("/api/v1/personas?")) return { personas: [] };
    if (path.includes("/path-info?"))
      return { exists: true, isDirectory: true, isGitRepo: true };
    if (path === "/api/v1/agents" && init?.method === "POST")
      return { agent: { id: "agt_local_new", type: "claude" } };
    return { projects: [] };
  });

  const renderDialog = () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Provider store={store}>
          <MemoryRouter initialEntries={["/agents"]}>
            <CreateAgentDialog
              open
              enabledAgentTypes={[...types]}
              initialAgentType="claude"
              setOpen={vi.fn()}
              resolveDefaultCwd={(runnerId) =>
                runnerId === "ubu" ? ubuCheckout : ""
              }
              onCreated={vi.fn().mockResolvedValue(undefined)}
            />
          </MemoryRouter>
        </Provider>
      </QueryClientProvider>
    );
  };

  renderDialog();
  const folder = (await screen.findByTestId(
    "create-agent-cwd"
  )) as HTMLInputElement;
  const machine = await screen.findByRole("combobox", { name: "Runs on" });
  const submit = screen.getByTestId("create-agent-submit");
  const addContext = screen.getByTestId("create-agent-with-context");
  await within(machine).findByText("Local");
  // Local with nothing remembered defaults to its home directory (never ubu's checkout),
  // keeping Create agent and Add context enabled.
  await waitFor(() => expect(folder.value).toBe("/Users/dev"));
  expect(screen.queryByText("Directory not found")).toBeNull();
  expect(submit).toHaveProperty("disabled", false);
  expect(addContext).toHaveProperty("disabled", false);

  // Switching to Runner B shows Runner B's own remembered folder and keeps submission enabled.
  fireEvent.keyDown(machine, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: /Runner B/ }));
  await waitFor(() => expect(folder.value).toBe("/srv/runner-b"));
  expect(submit).toHaveProperty("disabled", false);
  expect(addContext).toHaveProperty("disabled", false);

  // Switching to Runner C (folder-capable with nothing remembered) falls back to home
  // rather than another runner's folder, keeping submission enabled.
  fireEvent.keyDown(machine, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: /Runner C/ }));
  await waitFor(() => expect(folder.value).toBe("/Users/dev"));
  expect(folder.value).not.toBe(ubuCheckout);
  expect(submit).toHaveProperty("disabled", false);
  expect(addContext).toHaveProperty("disabled", false);

  // Switching back to Local keeps Local's home default and submission enabled.
  fireEvent.keyDown(machine, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: /Local/ }));
  await waitFor(() => expect(folder.value).toBe("/Users/dev"));
  expect(submit).toHaveProperty("disabled", false);
  expect(addContext).toHaveProperty("disabled", false);

  // Creating an agent on Local remembers Local's folder without touching Runner B's.
  fireEvent.change(folder, { target: { value: "/Users/dev/dispatch" } });
  expect(submit).toHaveProperty("disabled", false);
  fireEvent.click(submit);
  await waitFor(() =>
    expect(
      vi
        .mocked(api)
        .mock.calls.some(
          ([path, init]) => path === "/api/v1/agents" && init?.method === "POST"
        )
    ).toBe(true)
  );

  // Reopening on Local restores Local's folder, and switching to Runner B restores Runner B's.
  cleanup();
  renderDialog();
  const reopenedFolder = (await screen.findByTestId(
    "create-agent-cwd"
  )) as HTMLInputElement;
  await waitFor(() => expect(reopenedFolder.value).toBe("/Users/dev/dispatch"));
  const reopenedMachine = screen.getByRole("combobox", { name: "Runs on" });
  fireEvent.keyDown(reopenedMachine, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: /Runner B/ }));
  await waitFor(() => expect(reopenedFolder.value).toBe("/srv/runner-b"));
});
