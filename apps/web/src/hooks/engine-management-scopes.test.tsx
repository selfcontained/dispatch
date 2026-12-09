// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { RUNNER_ENGINES, type EngineScope } from "@dispatch/shared";
import { PLUGIN_ENGINES } from "@dispatch/shared";
import { EnginePage } from "@/components/runner-settings/engine-page";
import type { Runner } from "@/hooks/use-runners";
import { api } from "@/lib/api";
vi.mock("@/lib/api", async () => ({
  ...(await vi.importActual("@/lib/api")),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});
const scopes: EngineScope[] = [
  { runnerId: "fixture-default" },
  { runnerId: "r1" },
];
const plugin = {
  agentType: "claude",
  installed: true,
  enabled: true,
  currentVersion: "1",
  latestVersion: "2",
  updateAvailable: true,
};
const runnerFor = (scope: EngineScope): Runner => ({
  isDefault: true,
  builtIn: false,
  capabilities: {
    revoke: true,
    rename: true,
    repositoryPicker: true,
    ideOpen: true,
  },
  id: scope.runnerId,
  name: "Machine",
  status: "online",
  updateState: "current",
  engineManagement: true,
  engineCapabilities: true,
});
const status = {
  id: "claude",
  label: "Claude Code",
  installed: true,
  path: "/bin/claude",
  version: "1",
  install: "npm i -g @anthropic-ai/claude-code",
  update: {
    realPath: null,
    source: "npm",
    canUpdate: true,
    reason: "",
    available: true,
    latestVersion: "2",
    latestPending: false,
    command: "claude update",
  },
};
function show(scope: EngineScope, engineId = "claude") {
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <MemoryRouter>
        <EnginePage runner={runnerFor(scope)} engineId={engineId} backTo="/" />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
it.each(scopes)("keeps settings actions on the $kind scope", async (scope) => {
  const operations: Record<string, unknown>[] = [];
  let login: object | null = null;
  const usage = {
    checkedAt: new Date().toISOString(),
    providers: [{ engine: "claude", plan: "Pro", windows: [] }],
  };
  vi.mocked(api).mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      expect(body.scope).toEqual(scope);
      operations.push(body.operation);
      switch (body.operation.type) {
        case "provider_usage":
          return {
            ack: { ok: true, capability: { type: "provider_usage", usage } },
          };
        case "plugin_update":
          return {
            ack: {
              ok: true,
              capability: {
                type: "plugin_status",
                status: { ...plugin, updateAvailable: false },
              },
            },
          };
        case "login_start":
          login = {
            id: "login",
            engine: "claude",
            status: "waiting",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            url: "https://example.test/login",
            needsCode: true,
          };
          break;
        case "update":
          return { ack: { ok: true, operationId: "update" } };
      }
      return { ack: { ok: true, ...(login ? { login } : {}) } };
    }
    const parsed = new URL(url, "http://localhost");
    expect(parsed.pathname.startsWith("/api/v1/engine-management/")).toBe(true);
    expect(parsed.searchParams.has("scope")).toBe(false);
    expect(parsed.searchParams.get("runnerId")).toBe(scope.runnerId);
    if (parsed.pathname.endsWith("/inventory"))
      return {
        entries: [
          {
            id: "claude",
            label: "Claude Code",
            installed: true,
            signedIn: true,
            version: "1",
            actions: ["update", "login"],
          },
        ],
      };
    if (parsed.pathname.endsWith("/plugins")) return { statuses: [plugin] };
    if (parsed.pathname.endsWith("/status"))
      return { canManage: true, engines: [status] };
    throw new Error(url);
  });
  show(scope);
  fireEvent.click(await screen.findByTestId("engine-update-claude"));
  fireEvent.click(
    within(await screen.findByTestId("engine-plugin")).getByRole("button", {
      name: "Update",
    })
  );
  fireEvent.click(await screen.findByTestId("usage-plans-refresh"));
  await waitFor(() =>
    expect(operations).toEqual(
      expect.arrayContaining([
        { type: "update", engine: "claude" },
        {
          type: "plugin_update",
          engine: "claude",
          plugin: "dispatch@dispatch",
        },
        { type: "provider_usage", force: true },
      ])
    )
  );
});
it.each(scopes)(
  "signs in on the $kind engine page through its own scope",
  async (scope) => {
    vi.mocked(api).mockImplementation(async (url, init) => {
      if (init?.method === "POST") return { ack: { ok: true } };
      const parsed = new URL(url, "http://localhost");
      expect(parsed.searchParams.has("scope")).toBe(false);
      if (parsed.pathname.endsWith("/inventory"))
        return {
          entries: [
            {
              id: "claude",
              label: "Claude Code",
              installed: true,
              signedIn: false,
              version: "1",
              actions: ["login"],
            },
          ],
        };
      if (parsed.pathname.endsWith("/plugins")) return { statuses: [plugin] };
      if (parsed.pathname.endsWith("/status"))
        return { canManage: true, engines: [status] };
      throw new Error(url);
    });
    show(scope);
    const account = await screen.findByTestId("engine-account");
    expect(within(account).getByText("Signed out")).toBeTruthy();
    const start = within(account).getByRole("button", { name: "Sign in" });
    await waitFor(() => expect(start).toHaveProperty("disabled", false));
    fireEvent.click(start);
    await waitFor(() =>
      expect(
        vi
          .mocked(api)
          .mock.calls.some(
            ([, init]) =>
              init?.body &&
              JSON.parse(String(init.body)).operation.type === "login_start"
          )
      ).toBe(true)
    );
    for (const [, init] of vi
      .mocked(api)
      .mock.calls.filter(([, init]) => init?.method === "POST"))
      expect(JSON.parse(String(init!.body)).scope).toEqual(scope);
  }
);

const LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};
const pluginCases = scopes.flatMap((scope) =>
  RUNNER_ENGINES.map((engine) => ({ scope, engine, kind: scope.runnerId }))
);

// A new engine either has a plugin, and then every runner offers its
// actions, or it has none and the page leaves the section out.
it.each(pluginCases)(
  "gives $engine its plugin action on the $kind engine page",
  async ({ scope, engine }) => {
    const plugins = (PLUGIN_ENGINES as readonly string[]).includes(engine);
    const operations: Array<{ type: string; engine?: string }> = [];
    vi.mocked(api).mockImplementation(async (url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.scope).toEqual(scope);
        operations.push(body.operation);
        return {
          ack: {
            ok: true,
            capability: {
              type: "plugin_status",
              status: { ...plugin, agentType: engine, updateAvailable: false },
            },
          },
        };
      }
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/inventory"))
        return {
          entries: [
            {
              id: engine,
              label: LABELS[engine],
              installed: true,
              signedIn: true,
              version: "1",
              actions: ["update"],
            },
          ],
        };
      if (parsed.pathname.endsWith("/plugins"))
        return {
          statuses: PLUGIN_ENGINES.map((agentType) => ({
            ...plugin,
            agentType,
          })),
        };
      if (parsed.pathname.endsWith("/status"))
        return {
          canManage: true,
          engines: [{ ...status, id: engine, label: LABELS[engine] }],
        };
      return { checkedAt: new Date().toISOString(), providers: [] };
    });
    show(scope, engine);
    await screen.findByText("Version");
    if (!plugins) {
      await waitFor(() =>
        expect(screen.queryByTestId("engine-plugin")).toBeNull()
      );
      expect(screen.queryByText("Dispatch plugin")).toBeNull();
      return;
    }
    const section = await screen.findByTestId("engine-plugin");
    fireEvent.click(
      await within(section).findByRole("button", { name: "Update" })
    );
    await waitFor(() =>
      expect(operations).toContainEqual({
        type: "plugin_update",
        engine,
        plugin: "dispatch@dispatch",
      })
    );
  }
);
