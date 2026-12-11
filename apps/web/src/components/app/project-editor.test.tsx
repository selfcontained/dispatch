// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { Project } from "@/hooks/use-projects";
import { ProjectEditor } from "./project-editor";
import { readProjectLogoColors } from "./project-logo-color";

const { mutateRepository, mutateProject } = vi.hoisted(() => ({
  mutateRepository: vi.fn(),
  mutateProject: vi.fn(),
}));
vi.mock("@/hooks/use-repository-project", () => ({
  useRepositoryProject: () => ({ mutate: mutateRepository }),
}));
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
});

vi.mock("@/hooks/use-projects", () => ({
  useProjectActions: () => ({ mutate: mutateProject }),
}));
vi.mock("./create-agent-dialog-utils", () => ({
  useCwdHistory: () => ({ history: [] }),
}));
vi.mock("@/lib/api", () => ({
  api: vi.fn(async (url: string) =>
    url.endsWith("/repository")
      ? { url: "https://github.com/org/project" }
      : url.includes("/path-info?")
        ? { exists: true, isDirectory: true, isGitRepo: true }
        : {
            dataUrl: "data:image/png;base64,logo",
            path: null,
            source: "repository",
          }
  ),
}));
vi.mock("./project-logo-color", () => ({
  readProjectLogoColors: vi.fn(() => ["#ec3b80", "#00918c"]),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function mount(project?: Project) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ProjectEditor project={project} onClose={vi.fn()} onSaved={vi.fn()} />
    </QueryClientProvider>
  );
}

function chooseFolder(folder: string) {
  fireEvent.change(screen.getByLabelText("Folder"), {
    target: { value: folder },
  });
}

function colorValue() {
  return (
    screen.getByRole("textbox", {
      name: "Project color hex",
    }) as HTMLInputElement
  ).value;
}

describe("project creation color", () => {
  it("suggests the logo color after the preview loads", async () => {
    vi.useFakeTimers();
    mount();
    chooseFolder("/example");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.load(screen.getByAltText("Project icon preview"));
    expect(colorValue()).toBe("#ec3b80");
    expect(
      screen.getByRole("button", { name: "Logo color #ec3b80", pressed: true })
    ).toBeTruthy();
  });

  it("preserves a manual pick, even when the user picked the default swatch", async () => {
    vi.useFakeTimers();
    mount();
    chooseFolder("/example");
    fireEvent.click(screen.getByRole("button", { name: "Color #9575ed" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.load(screen.getByAltText("Project icon preview"));
    expect(readProjectLogoColors).toHaveBeenCalled();
    expect(colorValue()).toBe("#9575ed");
    fireEvent.click(screen.getByRole("button", { name: "Logo color #00918c" }));
    expect(colorValue()).toBe("#00918c");
  });
});

it("offers logo colors on an existing project and keeps the saved color until a swatch is chosen", async () => {
  mount({
    id: "existing",
    name: "Existing project",
    repoRoot: "/example",
    extraRoots: [],
    color: "#74b85c",
    iconOverride: null,
    createdAt: "",
    updatedAt: "",
  });
  fireEvent.load(await screen.findByAltText("Project icon preview"));
  expect(colorValue()).toBe("#74b85c");
  fireEvent.click(screen.getByRole("button", { name: "Logo color #ec3b80" }));
  expect(colorValue()).toBe("#ec3b80");
});

it("creates a repository project without choosing a runner", async () => {
  mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("combobox", { name: "Source" }));
  fireEvent.click(screen.getByRole("option", { name: "Repository" }));
  await act(async () => {});
  expect(screen.queryByLabelText("Folder")).toBeNull();
  expect(screen.queryByLabelText("Runner")).toBeNull();
  fireEvent.click(
    screen.getByRole("combobox", { name: "Project or repository" })
  );
  const url = "https://github.com/example/new-repo";
  fireEvent.change(
    screen.getByPlaceholderText(
      "Search projects or your repos, or paste a URL"
    ),
    { target: { value: url } }
  );
  const option = await screen.findByRole("option", {
    name: "example/new-repo",
  });
  await act(async () => {});
  fireEvent.click(option);
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
    "new-repo"
  );
  expect(
    (
      screen.getByRole("button", {
        name: "Create project",
      }) as HTMLButtonElement
    ).disabled
  ).toBe(false);
  fireEvent.submit(
    screen.getByRole("button", { name: "Create project" }).closest("form")!
  );
  expect(mutateRepository).toHaveBeenCalledWith(
    expect.objectContaining({ name: "new-repo", repository: url }),
    expect.anything()
  );
});

it("edits a repository-only project's identity with its repository and icon preview", async () => {
  mount({
    id: "repository-project",
    name: "Repository project",
    repoRoot: null,
    extraRoots: [],
    color: "#74b85c",
    iconOverride: null,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  });
  expect(screen.getByText("Repository", { exact: true })).toBeTruthy();
  expect(
    await screen.findByText("https://github.com/org/project")
  ).toBeTruthy();
  expect(await screen.findByAltText("Project icon preview")).toBeTruthy();
  expect((screen.getByLabelText("Folder") as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty(
    "disabled",
    false
  );
});

it("attaches a Local folder while keeping the repository identity visible", async () => {
  vi.useFakeTimers();
  const project: Project = {
    id: "repo-only",
    name: "Repository",
    repoRoot: null,
    extraRoots: [],
    color: "#123456",
    iconOverride: null,
    createdAt: "",
    updatedAt: "",
  };
  mount(project);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText("https://github.com/org/project")).toBeTruthy();
  chooseFolder("/local/project");
  expect(screen.getByText("https://github.com/org/project")).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(350);
  });
  expect(vi.mocked(api)).toHaveBeenCalledWith(
    "/api/v1/projects/icon-preview?repoRoot=%2Flocal%2Fproject"
  );
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(mutateProject).toHaveBeenCalledWith(
    {
      id: project.id,
      name: project.name,
      repoRoot: "/local/project",
      color: project.color,
      iconOverride: null,
    },
    expect.objectContaining({ onSuccess: expect.any(Function) })
  );
});

it("keeps an existing folder read-only and permits appearance-only repository edits", async () => {
  const project: Project = {
    id: "repo-only",
    name: "Repository",
    repoRoot: null,
    extraRoots: [],
    color: "#123456",
    iconOverride: null,
    createdAt: "",
    updatedAt: "",
  };
  mount(project);
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(mutateProject).toHaveBeenCalledWith(
    expect.objectContaining({ repoRoot: "" }),
    expect.anything()
  );
  cleanup();
  mount({ ...project, repoRoot: "/existing/folder" });
  expect(screen.queryByLabelText("Folder")).toBeNull();
  expect(screen.getByText("/existing/folder")).toBeTruthy();
});
