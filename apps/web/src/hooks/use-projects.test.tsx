// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import {
  matchPath,
  MemoryRouter,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { selectedProjectIdAtom } from "@/lib/store";
import type { Agent } from "@/components/app/types";
import {
  attentionToastLocation,
  type AttentionToastEvent,
} from "@/components/app/attention-toast";
import {
  useFollowRouteAgentProject,
  useProjectNavigate,
  useProjectScope,
  useProjectSelection,
  type Project,
} from "./use-projects";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
const projects = [
  { id: "one", name: "One" },
  { id: "two", name: "Two" },
] as Project[];
const clients: QueryClient[] = [];

const agents = [
  { id: "a-one", projectId: "one", status: "running" },
  { id: "a-two", projectId: "two", status: "running" },
  { id: "a-none", projectId: null, status: "running" },
  { id: "a-gone", projectId: "deleted", status: "running" },
] as Agent[];

function renderProject(
  path = "/agents",
  savedId: string | null = null,
  loaded = true
) {
  const store = createStore();
  store.set(selectedProjectIdAtom, savedId);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  if (loaded) client.setQueryData(["projects"], projects);

  // The switcher owns synchronization and is absent on settings/activity.
  function SwitcherOwner() {
    useProjectSelection();
    return null;
  }
  function Layout({ children }: { children: React.ReactNode }) {
    const { pathname } = useLocation();
    return (
      <>
        {/^\/(agents|automations)(\/|$)/.test(pathname) && <SwitcherOwner />}
        {children}
      </>
    );
  }
  // Stands in for AgentsView, which resolves the route's agent.
  function AgentRoute() {
    const { pathname } = useLocation();
    const agentId = matchPath("/agents/:agentId/*", pathname)?.params.agentId;
    useFollowRouteAgentProject(agentId ?? null, agents, true);
    return null;
  }
  const view = renderHook(
    () => ({
      ...useProjectScope(),
      navigate: useProjectNavigate(),
      rawNavigate: useNavigate(),
      location: useLocation(),
    }),
    {
      wrapper: ({ children }) => (
        <Provider store={store}>
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[path]}>
              <Layout>
                <AgentRoute />
                {children}
              </Layout>
            </MemoryRouter>
          </QueryClientProvider>
        </Provider>
      ),
    }
  );
  return { ...view, client, store };
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api).mockReset();
  vi.mocked(api).mockResolvedValue(projects);
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
});

it("restores a bare dashboard URL and keeps its query, hash, and navigation state", () => {
  const { result } = renderProject("/agents?thread=abc#message", "one");
  expect(result.current.projectId).toBe("one");
  expect(result.current.location.search).toBe("?thread=abc&project=one");
  expect(result.current.location.hash).toBe("#message");
  act(() =>
    result.current.navigate(
      { pathname: "/automations/jobs", search: "?tab=active", hash: "#job" },
      { state: { source: "sidebar" } }
    )
  );
  expect(result.current.location.search).toBe("?tab=active&project=one");
  expect(result.current.location.hash).toBe("#job");
  expect(result.current.location.state).toEqual({ source: "sidebar" });
});

it.each(["/settings/appearance", "/activity/metrics", "/automations/brains"])(
  "remembers selection through %s and back to a bare dashboard",
  (detour) => {
    const { result, store } = renderProject("/agents?project=one");
    act(() => result.current.navigate(detour));
    expect(result.current.location.search).toBe("");
    expect(store.get(selectedProjectIdAtom)).toBe("one");
    act(() => result.current.navigate("/automations"));
    expect(result.current.location.search).toBe("?project=one");
    expect(result.current.projectId).toBe("one");
  }
);

it("restores a combined filter without choosing a launch project and remembers it through history", () => {
  const { result, store } = renderProject("/agents", "two,one,one,deleted");
  expect(result.current.projectId).toBeNull();
  expect(result.current.project).toBeUndefined();
  expect(result.current.location.search).toBe("?project=one%2Ctwo");
  expect(localStorage.getItem("dispatch:selectedProjectId")).toBe('"one,two"');
  act(() => result.current.navigate("/automations/jobs"));
  expect(result.current.location.search).toBe("?project=one%2Ctwo");
  act(() => result.current.navigate("/agents?project=one,deleted"));
  expect(result.current.projectId).toBe("one");
  expect(result.current.location.search).toBe("?project=one");
  act(() => result.current.rawNavigate(-1));
  expect(store.get(selectedProjectIdAtom)).toBe("one,two");
});

it("retains a combined filter for unscoped links to either selected project", () => {
  const { result, store } = renderProject("/agents/a-two", "one,two");
  expect(result.current.selectionScopeKey).toBeNull();
  expect(store.get(selectedProjectIdAtom)).toBe("one,two");
  act(() => result.current.rawNavigate("/agents/a-one"));
  expect(store.get(selectedProjectIdAtom)).toBe("one,two");
  act(() => result.current.rawNavigate("/agents/a-none"));
  expect(store.get(selectedProjectIdAtom)).toBeNull();
});

it("lets explicit links override persistence, including explicit All projects", () => {
  const { result, store } = renderProject("/agents?project=two", "one");
  expect(result.current.projectId).toBe("two");
  expect(store.get(selectedProjectIdAtom)).toBe("two");
  act(() => result.current.navigate("/automations?project="));
  expect(result.current.projectId).toBeNull();
  expect(store.get(selectedProjectIdAtom)).toBeNull();
  expect(localStorage.getItem("dispatch:selectedProjectId")).toBe("null");
  act(() => result.current.rawNavigate("/agents"));
  expect(result.current.projectId).toBeNull();
});

it("preserves project and All projects choices through back/forward, including an initially bare All entry", () => {
  const { result, store } = renderProject();
  expect(result.current.location.search).toBe("");
  act(() => result.current.rawNavigate("/agents?project=one"));
  act(() => result.current.rawNavigate("/agents?project=two"));
  act(() => result.current.rawNavigate("/agents?project="));
  act(() => result.current.rawNavigate(-1));
  expect(result.current.projectId).toBe("two");
  act(() => result.current.rawNavigate(-1));
  expect(result.current.projectId).toBe("one");
  act(() => result.current.rawNavigate(-1));
  expect(result.current.projectId).toBeNull();
  expect(store.get(selectedProjectIdAtom)).toBeNull();
  act(() => result.current.rawNavigate(1));
  expect(result.current.projectId).toBe("one");
});

it("does not clear a saved ID while the projects request is pending or failed", async () => {
  let reject!: (error: Error) => void;
  vi.mocked(api).mockImplementation(
    () =>
      new Promise((_resolve, rejectRequest) => {
        reject = rejectRequest;
      })
  );
  const { result, store } = renderProject("/agents", "one", false);
  expect(result.current.projectId).toBe("one");
  expect(store.get(selectedProjectIdAtom)).toBe("one");
  await act(async () => reject(new Error("offline")));
  expect(result.current.projectId).toBe("one");
  expect(store.get(selectedProjectIdAtom)).toBe("one");
  expect(localStorage.getItem("dispatch:selectedProjectId")).toBe('"one"');
});

it.each(["/agents", "/agents?project=deleted"])(
  "recovers from an invalid or deleted ID at %s",
  (path) => {
    const { result, store } = renderProject(path, "deleted");
    expect(result.current.projectId).toBeNull();
    expect(store.get(selectedProjectIdAtom)).toBeNull();
    expect(
      new URLSearchParams(result.current.location.search).get("project")
    ).toBe(path.includes("project=") ? "" : null);
    act(() => result.current.navigate("/automations"));
    expect(result.current.projectId).toBeNull();
  }
);

it("waits for a successful refetch before clearing a deleted selection", async () => {
  let resolve!: (data: Project[]) => void;
  vi.mocked(api).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  const { result, client, store } = renderProject("/agents?project=one", "one");
  act(() => {
    void client.invalidateQueries({ queryKey: ["projects"] });
  });
  expect(result.current.projectId).toBe("one");
  expect(store.get(selectedProjectIdAtom)).toBe("one");
  await act(async () => resolve([projects[1]!]));
  await waitFor(() => expect(result.current.projectId).toBeNull());
  expect(store.get(selectedProjectIdAtom)).toBeNull();
  expect(result.current.location.search).toBe("?project=");
});

it("restores a persisted project or All choice in a fresh module", async () => {
  const { result, unmount } = renderProject("/agents?project=two");
  expect(localStorage.getItem("dispatch:selectedProjectId")).toBe('"two"');
  vi.resetModules();
  const reloaded = await import("@/lib/store");
  expect(createStore().get(reloaded.selectedProjectIdAtom)).toBe("two");
  act(() => result.current.rawNavigate("/agents?project="));
  unmount();
  vi.resetModules();
  const reloadedAll = await import("@/lib/store");
  expect(createStore().get(reloadedAll.selectedProjectIdAtom)).toBeNull();
});

it("an unscoped agent link preserves the saved filter and deep-link state", () => {
  const { result, store } = renderProject(
    "/agents/unassigned?task=task1&thread=thread1#context",
    "one"
  );
  expect(result.current.projectId).toBe("one");
  expect(result.current.location.pathname).toBe("/agents/unassigned");
  expect(result.current.location.search).toBe("?task=task1&thread=thread1");
  expect(result.current.location.hash).toBe("#context");
  expect(store.get(selectedProjectIdAtom)).toBe("one");
  act(() => result.current.navigate("/agents/another"));
  expect(result.current.location.pathname).toBe("/agents/another");
  expect(result.current.location.search).toBe("?project=one");
});

it("an explicit project query still bounds an agent deep link", () => {
  const { result } = renderProject(
    "/agents/foreign?project=one&task=task1",
    "two"
  );
  expect(result.current.projectId).toBe("one");
  expect(result.current.location.search).toBe("?project=one&task=task1");
});

it("retains the filter through repeated board and raw task-session links", () => {
  const { result, store } = renderProject("/agents?project=one");
  for (let i = 0; i < 3; i++) {
    act(() => result.current.navigate("/tasks"));
    act(() => result.current.rawNavigate("/agents/session?task=task1"));
    expect(result.current.projectId).toBe("one");
    expect(store.get(selectedProjectIdAtom)).toBe("one");
    act(() => result.current.rawNavigate(-1));
    expect(result.current.projectId).toBe("one");
    act(() => result.current.rawNavigate(1));
    expect(result.current.projectId).toBe("one");
  }
});

function toast(agentId: string, blockId?: string) {
  return {
    agentId,
    target: blockId ? { streamId: agentId, blockId } : undefined,
  } as AttentionToastEvent;
}

it("a toast to an agent in another project switches the sidebar there", () => {
  const { result, store } = renderProject("/agents?project=one", "one");
  act(() =>
    result.current.rawNavigate(attentionToastLocation(toast("a-two")), {
      state: { blockJump: "1" },
    })
  );
  expect(result.current.location.pathname).toBe("/agents/a-two");
  expect(result.current.projectId).toBe("two");
  expect(store.get(selectedProjectIdAtom)).toBe("two");
});

it.each(["a-none", "a-gone"])(
  "a toast to %s (no live project) switches to All projects",
  (agentId) => {
    const { result, store } = renderProject("/agents?project=one", "one");
    act(() =>
      result.current.rawNavigate(attentionToastLocation(toast(agentId)))
    );
    expect(result.current.projectId).toBeNull();
    expect(store.get(selectedProjectIdAtom)).toBeNull();
  }
);

it.each([
  ["one", "a-one"],
  [null, "a-two"],
])("leaves the sidebar alone when %s already shows %s", (savedId, agentId) => {
  const { result, store } = renderProject(
    `/agents?project=${savedId ?? ""}`,
    savedId
  );
  act(() => result.current.rawNavigate(attentionToastLocation(toast(agentId))));
  expect(result.current.projectId).toBe(savedId);
  expect(store.get(selectedProjectIdAtom)).toBe(savedId);
});

it("a ?block= deep link to a foreign agent switches like a toast", () => {
  const { result, store } = renderProject("/agents/a-two?block=b1", "one");
  expect(result.current.location.search).toBe("?block=b1");
  expect(result.current.projectId).toBe("two");
  expect(store.get(selectedProjectIdAtom)).toBe("two");
  expect(attentionToastLocation(toast("a-none", "b2")).search).toBe(
    "?block=b2"
  );
  act(() =>
    result.current.rawNavigate(attentionToastLocation(toast("a-none", "b2")))
  );
  expect(result.current.projectId).toBeNull();
});

it("a manual project change after following an agent sticks", () => {
  const { result, store } = renderProject("/agents/a-two", "one");
  expect(store.get(selectedProjectIdAtom)).toBe("two");
  // The sidebar's own setter, while the same agent stays open.
  act(() => store.set(selectedProjectIdAtom, "one"));
  expect(result.current.projectId).toBe("one");
  act(() => result.current.rawNavigate("/agents/a-two?thread=t1"));
  expect(store.get(selectedProjectIdAtom)).toBe("one");
  // The switcher's real path: an explicit scope that deselects the agent.
  act(() => result.current.rawNavigate("/agents?project=one"));
  expect(store.get(selectedProjectIdAtom)).toBe("one");
  // A fresh navigation to a hidden agent follows again.
  act(() => result.current.rawNavigate("/agents/a-two"));
  expect(store.get(selectedProjectIdAtom)).toBe("two");
});
