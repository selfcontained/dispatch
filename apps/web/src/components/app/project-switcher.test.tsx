// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ProjectSwitcher, projectAgentSummaries } from "./project-switcher";

const { projects } = vi.hoisted(() => ({
  projects: [
    { id: "pa", name: "Alpha", repoRoot: "/alpha", color: "#9575ed" },
    { id: "pb", name: "Beta", repoRoot: "/beta", color: "#38b7a0" },
  ],
}));
vi.mock("@/hooks/use-projects", async () => {
  const { useLocation } = await import("react-router-dom");
  return {
    useProjects: () => ({
      data: projects,
      error: null,
      isFetching: false,
      refetch: vi.fn(),
    }),
    useProjectSelection: () => {
      const id = new URLSearchParams(useLocation().search).get("project");
      return { project: projects.find((p) => p.id === id), projects };
    },
  };
});

beforeAll(() => {
  // cmdk measures its list and scrolls the picked row, which jsdom lacks.
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(cleanup);

let goBack: () => void = () => {};
function Location() {
  const location = useLocation();
  const navigate = useNavigate();
  goBack = () => navigate(-1);
  return (
    <div data-testid="location">
      {location.pathname + location.search + location.hash}
    </div>
  );
}

function mount(path: string) {
  const client = new QueryClient();
  client.setQueryData(
    ["agents"],
    [
      { id: "a1", projectId: "pa" },
      { id: "a2", projectId: "pa", currentTurn: { blockId: "t" } },
      { id: "b1", projectId: "pb" },
    ]
  );
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <ProjectSwitcher />
                <Location />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function open() {
  fireEvent.click(screen.getByRole("combobox", { name: "Filter by project" }));
}

function choose(name: string) {
  open();
  fireEvent.click(
    screen.getByRole("option", { name: new RegExp(`^${name}\\b`) })
  );
}

const href = () => screen.getByTestId("location").textContent;

describe("project switcher", () => {
  it("deselects an open agent from another project in one navigation", () => {
    mount("/agents/a1/changes?project=pa&thread=t1&file=x.ts&line=3#top");
    choose("Beta");
    expect(href()).toBe("/agents?project=pb");
    // Back restores the original agent within its own project.
    act(() => goBack());
    expect(href()).toBe(
      "/agents/a1/changes?project=pa&thread=t1&file=x.ts&line=3#top"
    );
  });

  it("keeps the agent when the new scope still contains it", () => {
    mount("/agents/a1?project=pb");
    choose("Alpha");
    expect(href()).toBe("/agents/a1?project=pa");
    choose("All projects");
    expect(href()).toBe("/agents/a1?project=");
  });

  it("leaves non-agent routes in place", () => {
    mount("/automations?project=pa");
    choose("Beta");
    expect(href()).toBe("/automations?project=pb");
  });
});

describe("project picker", () => {
  it("matches the trigger width and finds a project by typing", async () => {
    mount("/automations?project=pa");
    const trigger = screen.getByRole("combobox", { name: "Filter by project" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "b" });
    const search = await screen.findByRole("combobox", {
      name: "Find a project",
    });
    expect(search).toHaveProperty("value", "b");
    expect(screen.getByRole("dialog").className).toContain(
      "w-[var(--radix-popover-trigger-width)]"
    );
    await waitFor(() =>
      expect(screen.queryByRole("option", { name: /^Alpha/ })).toBeNull()
    );
    fireEvent.keyDown(search, { key: "Enter" });
    expect(href()).toBe("/automations?project=pb");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps same-named projects apart for the keyboard", async () => {
    projects.splice(1, 0, {
      id: "pa2",
      name: "Alpha",
      repoRoot: "/alpha-2",
      color: "#9575ed",
    });
    try {
      mount("/automations?project=pa");
      const trigger = screen.getByRole("combobox", {
        name: "Filter by project",
      });
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      const search = await screen.findByRole("combobox", {
        name: "Find a project",
      });
      await waitFor(() =>
        expect(
          screen
            .getAllByRole("option")
            .filter((o) => o.getAttribute("aria-selected") === "true")
            .map((o) => o.getAttribute("aria-label"))
        ).toEqual(["Alpha, 2 agents, 1 working"])
      );
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "Enter" });
      expect(href()).toBe("/automations?project=pa2");
    } finally {
      projects.splice(1, 1);
    }
  });

  it("searches by name, never by id", async () => {
    mount("/automations");
    open();
    fireEvent.change(
      await screen.findByRole("combobox", { name: "Find a project" }),
      { target: { value: "pb" } }
    );
    await waitFor(() => expect(screen.queryAllByRole("option")).toEqual([]));
  });

  it("shows each project's agent count and whether any is working", () => {
    mount("/agents?project=pa");
    open();
    expect(
      screen.getByRole("option", { name: "All projects, 3 agents, 1 working" })
    ).toBeTruthy();
    expect(
      screen.getByRole("option", { name: "Alpha, 2 agents, 1 working" })
    ).toHaveProperty("ariaChecked", "true");
    expect(screen.getByRole("option", { name: "Beta, 1 agent" })).toBeTruthy();
  });

  it("opens Manage projects from the footer", async () => {
    mount("/agents");
    open();
    fireEvent.click(screen.getByRole("button", { name: "Manage projects" }));
    expect(
      await screen.findByRole("heading", { name: "Projects" })
    ).toBeTruthy();
  });
});

describe("projectAgentSummaries", () => {
  it("counts sidebar cards and working agents, sub agents under their card", () => {
    const summaries = projectAgentSummaries([
      { id: "r", projectId: "pa" },
      {
        id: "c",
        parentAgentId: "r",
        projectId: "pb",
        currentTurn: {} as never,
      },
      { id: "x", projectId: null },
    ]);
    expect(summaries.get("pa")).toEqual({ agents: 1, working: 1 });
    expect(summaries.get("pb")).toBeUndefined();
    expect(summaries.get("")).toEqual({ agents: 2, working: 1 });
  });
});
