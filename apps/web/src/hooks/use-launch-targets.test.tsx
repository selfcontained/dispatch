// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import {
  useLaunchTargets,
  useLaunchTargetData,
  type LaunchTarget,
  type TargetData,
} from "./use-launch-targets";
import { useAgentModelCatalog } from "./use-agent-model-catalog";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
const request = vi.mocked(api);
const targets: LaunchTarget[] = [
  {
    key: "opaque-a",
    name: "First fixture",
    status: "online",
    launchFields: {},
    dataUrl: "/fixture/first",
    branchesUrl: "/fixture/first/branches",
    defaultBaseBranch: "main",
    location: { folders: true },
    selectionFields: { runner: "controller-fixture" },
  },
  {
    key: "opaque-b",
    name: "Second fixture",
    launchFields: { runner: "runner-fixture" },
    dataUrl: "/fixture/second",
    branchesUrl: "/fixture/second/branches",
    defaultBaseBranch: "",
    status: "offline",
    location: { folders: false, projects: [] },
    selectionFields: { runner: "runner-fixture" },
  },
];
const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((c) => c.clear());
  request.mockReset();
});
function wrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return {
    client,
    Wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  };
}
it("keeps targets opaque and permits selecting an offline target", async () => {
  request.mockImplementation(async (url) => {
    if (url === "/api/v1/launch-targets") return { targets };
    if (url.startsWith("/fixture/"))
      return { catalog: { models: {} }, agentTypes: ["codex"] };
    throw Error(url);
  });
  const { Wrapper } = wrapper();
  const { result } = renderHook(
    () => {
      const selection = useLaunchTargets();
      const data = useLaunchTargetData(selection.target, {
        directory: "/repo",
        agentType: "codex",
      });
      return { selection, data };
    },
    { wrapper: Wrapper }
  );
  await waitFor(() => expect(result.current.data.isSuccess).toBe(true));
  expect(result.current.selection.fields).toEqual({});
  act(() => result.current.selection.choose("opaque-b"));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "/fixture/second?directory=%2Frepo&agentType=codex"
    )
  );
  expect(result.current.selection.fields).toEqual({ runner: "runner-fixture" });
  expect(result.current.selection.selectionReady).toBe(true);
});
it("does not turn an inherited saved target into an explicit target on save", async () => {
  request.mockImplementation(async (url) =>
    url === "/api/v1/launch-targets"
      ? { targets }
      : { targetKey: "opaque-b", inherited: true }
  );
  const { Wrapper } = wrapper();
  const { result } = renderHook(
    () => useLaunchTargets({ kind: "trigger", id: "column" }),
    { wrapper: Wrapper }
  );
  await waitFor(() => expect(result.current.target?.key).toBe("opaque-b"));
  expect(result.current.changed).toBe(false);
  expect(result.current.fields).toEqual({});
  act(() => result.current.choose("opaque-a"));
  expect(result.current.fields).toEqual({ runner: "controller-fixture" });
});
it("uses provided catalog fields without leaking a cached controller catalog", () => {
  const { client, Wrapper } = wrapper();
  client.setQueryData(["agent-models"], {
    models: { codex: [{ id: "controller", label: "Controller" }] },
  });
  const { result } = renderHook(
    () =>
      useAgentModelCatalog("codex", true, {
        data: { models: { codex: [{ id: "target", label: "Target" }] } },
        loading: false,
      }),
    { wrapper: Wrapper }
  );
  expect(result.current.options.map((o) => o.id)).toEqual(["target"]);
  expect(request).not.toHaveBeenCalled();
});
it("retains a saved model while the target catalog has not loaded", () => {
  const { Wrapper } = wrapper();
  const { result } = renderHook(
    () => useAgentModelCatalog("codex", true, { loading: true }),
    { wrapper: Wrapper }
  );
  expect(result.current.loaded).toBe(false);
  expect(result.current.normalizeModel("saved")).toBe("saved");
  expect(request).not.toHaveBeenCalled();
});

it("does not carry personas or preferences from the previous folder while the next read loads", async () => {
  const next = Promise.withResolvers<TargetData>();
  request.mockImplementation(async (url) =>
    url.includes("directory=%2Fnext")
      ? next.promise
      : {
          catalog: { models: { claude: [{ id: "m", label: "Model" }] } },
          directory: "/first",
          personasUrl: "/first-personas",
          defaults: { preferenceKey: "/first", baseBranch: "main" },
        }
  );
  const { Wrapper } = wrapper();
  const { result, rerender } = renderHook(
    ({ directory }) =>
      useLaunchTargetData(targets[0]!, {
        directory,
        agentType: "claude",
      }),
    { wrapper: Wrapper, initialProps: { directory: "/first" } }
  );
  await waitFor(() =>
    expect(result.current.data?.personasUrl).toBe("/first-personas")
  );
  rerender({ directory: "/next" });
  expect(result.current.data).toBeUndefined();
  expect(result.current.branchesUrl).toBe(
    "/fixture/first/branches?directory=%2Fnext"
  );
  expect(result.current.defaultBaseBranch).toBe("main");
  expect(result.current.info?.catalog.models.claude?.[0]?.id).toBe("m");
  expect(result.current.catalogLoading).toBe(false);
  await act(async () =>
    next.resolve({
      agentTypes: ["claude"],
      engineOptions: [],
      branchesUrl: "/branches",
      catalog: { models: {} },
      directory: "/next",
      personasUrl: "/next-personas",
      defaults: {
        preferenceKey: "/next",
        baseBranch: "main",
        launchFields: {},
      },
    })
  );
  await waitFor(() =>
    expect(result.current.data?.personasUrl).toBe("/next-personas")
  );
});

it.each(["runnerId=fixture-default", "runnerId=r1"])(
  "refreshes launch models after scoped engine metadata changes: %s",
  async (scope) => {
    request.mockResolvedValue({
      catalog: { models: {} },
      agentTypes: ["codex"],
    });
    const { Wrapper, client } = wrapper();
    const { result } = renderHook(
      () =>
        useLaunchTargetData(targets[0], {
          directory: "/repo",
          agentType: "codex",
        }),
      { wrapper: Wrapper }
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const before = request.mock.calls.length;
    act(() => client.setQueryData(["engine-status", scope], { engines: [] }));
    await waitFor(() =>
      expect(request.mock.calls.length).toBeGreaterThan(before)
    );
  }
);

it("keeps cached runner models usable when refresh fails", async () => {
  request.mockRejectedValue(new Error("Forbidden"));
  const { Wrapper, client } = wrapper();
  client.setQueryData(
    ["agent-models", "launch-target-info", targets[0].key, "codex", ""],
    {
      catalog: {
        models: { codex: [{ id: "cached", label: "Cached" }] },
        defaults: { codex: "cached" },
      },
      agentTypes: ["codex"],
      engineOptions: [],
    }
  );
  const { result } = renderHook(
    () =>
      useLaunchTargetData(targets[0], {
        directory: "/repo",
        agentType: "codex",
      }),
    { wrapper: Wrapper }
  );
  expect(result.current.catalogLoading).toBe(false);
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.info?.catalog.defaults?.codex).toBe("cached");
  expect(result.current.catalogLoading).toBe(false);
});

it("ends model loading after a cold directory failure", async () => {
  request.mockRejectedValue(new Error("Forbidden"));
  const { Wrapper } = wrapper();
  const { result } = renderHook(
    () => {
      const launch = useLaunchTargets();
      const data = useLaunchTargetData(launch.target, {
        directory: "/repo",
        agentType: "codex",
      });
      return { launch, data };
    },
    { wrapper: Wrapper }
  );
  await waitFor(() => expect(result.current.launch.list.isError).toBe(true));
  expect(result.current.data.catalogLoading).toBe(false);
});

it("submits selectionFields when the initial default skips an unready first runner", async () => {
  const unreadyDefault: LaunchTarget[] = [
    {
      ...targets[0]!,
      key: "opaque-unready",
      name: "Updating default",
      status: "online",
      updateState: "updating",
      updateDetail: { targetVersion: "2.0.0-beta.16" },
      selectionFields: { runner: "default-updating" },
    },
    {
      ...targets[1]!,
      key: "opaque-ready",
      name: "Ready peer",
      status: "online",
      updateState: "current",
      selectionFields: { runner: "ready-peer" },
    },
  ];
  request.mockImplementation(async (url) => {
    if (url === "/api/v1/launch-targets") return { targets: unreadyDefault };
    throw Error(url);
  });
  const { Wrapper } = wrapper();
  const { result } = renderHook(() => useLaunchTargets(), { wrapper: Wrapper });
  await waitFor(() => expect(result.current.target?.key).toBe("opaque-ready"));
  expect(result.current.fields).toEqual({ runner: "ready-peer" });
});

it("keeps the latched initial default when readiness changes under an open form", async () => {
  let currentTargets: LaunchTarget[] = [
    {
      ...targets[0]!,
      key: "opaque-a",
      status: "online",
      updateState: "current",
    },
    {
      ...targets[1]!,
      key: "opaque-b",
      status: "online",
      updateState: "current",
    },
  ];
  request.mockImplementation(async (url) => {
    if (url === "/api/v1/launch-targets") return { targets: currentTargets };
    throw Error(url);
  });
  const { client, Wrapper } = wrapper();
  const { result } = renderHook(() => useLaunchTargets(), { wrapper: Wrapper });
  await waitFor(() => expect(result.current.target?.key).toBe("opaque-a"));
  expect(result.current.fields).toEqual({});

  // Default runner starts updating while the form stays open: selection stays put.
  currentTargets = [
    {
      ...currentTargets[0]!,
      updateState: "updating",
      updateDetail: { targetVersion: "2.0.0-beta.16" },
    },
    currentTargets[1]!,
  ];
  await act(async () => {
    await client.refetchQueries({ queryKey: ["launch-targets"] });
  });
  await waitFor(() =>
    expect(result.current.target?.updateState).toBe("updating")
  );
  expect(result.current.target?.key).toBe("opaque-a");

  // Resetting for a fresh opening picks the currently ready runner and submits it.
  act(() => result.current.reset());
  await waitFor(() => expect(result.current.target?.key).toBe("opaque-b"));
  expect(result.current.fields).toEqual({ runner: "runner-fixture" });
});
