// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type {
  EngineInventoryEntry,
  EngineOperationAck,
} from "@dispatch/runner-protocol/engine-management";

import { runnerEnginesKey } from "@/hooks/use-runner-engines";

import { RunnerEngines } from "./runner-engines";
import { RunnerProviderUsage } from "./runner-provider-usage";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

const baseEntries: EngineInventoryEntry[] = [
  {
    id: "claude",
    label: "Claude Code",
    installed: true,
    signedIn: true,
    version: "1.2.3",
    detail: "me@example.com",
    actions: ["update", "login", "login_cancel"],
  },
  {
    id: "codex",
    label: "Codex",
    installed: false,
    signedIn: null,
    version: null,
    actions: ["install"],
  },
];

function renderWithClient(
  scope: Parameters<typeof RunnerEngines>[0]["scope"],
  capabilities = false
) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <RunnerEngines scope={scope} capabilities={capabilities} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.mocked(api).mockReset();
});

afterEach(cleanup);

it("renders each engine's installed/signed-in state and available actions", async () => {
  vi.mocked(api).mockResolvedValue({ entries: baseEntries });
  renderWithClient({ kind: "local" });

  await waitFor(() => screen.getByTestId("runner-engine-claude"));
  expect(screen.getByTestId("runner-engine-claude").textContent).toContain(
    "v1.2.3"
  );
  expect(screen.getByTestId("runner-engine-claude").textContent).toContain(
    "signed in"
  );
  expect(screen.queryByTestId("runner-engine-claude-install")).toBeNull();
  expect(screen.getByTestId("runner-engine-claude-update")).toBeTruthy();

  expect(screen.getByTestId("runner-engine-codex").textContent).toContain(
    "Not installed"
  );
  expect(screen.getByTestId("runner-engine-codex-install")).toBeTruthy();
});

it.each([true, false])(
  "shows the unknown inventory state with updating=%s",
  async (updating) => {
    vi.mocked(api).mockResolvedValue({ entries: null });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <RunnerEngines
          scope={{ kind: "runner", runnerId: "r1" }}
          updating={updating}
        />
        <RunnerProviderUsage runnerId="r1" />
      </QueryClientProvider>
    );
    await waitFor(() =>
      expect(
        client.getQueryData(
          runnerEnginesKey({ kind: "runner", runnerId: "r1" })
        )
      ).toEqual({ entries: null })
    );
    const shown = updating ? "Loading engines…" : "No engines reported.";
    const hidden = updating ? "No engines reported." : "Loading engines…";
    expect(await screen.findByText(shown)).toBeTruthy();
    expect(screen.queryByText(hidden)).toBeNull();
    expect(screen.queryByText("Set up Claude or Codex")).toBeNull();
  }
);

it("shows a failed read over unknown engines", async () => {
  vi.mocked(api).mockRejectedValue(new Error("down"));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const scope = { kind: "runner", runnerId: "r1" } as const;
  client.setQueryData(runnerEnginesKey(scope), { entries: null });
  render(
    <QueryClientProvider client={client}>
      <RunnerEngines scope={scope} />
    </QueryClientProvider>
  );
  expect(await screen.findByText("Could not load engines.")).toBeTruthy();
});

it("posts an install operation scoped to a runner and refreshes", async () => {
  const ack: EngineOperationAck = { ok: true, operationId: "op-1" };
  vi.mocked(api).mockImplementation(
    async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        expect(JSON.parse(init.body as string)).toMatchObject({
          scope: { kind: "runner", runnerId: "r1" },
          operation: { type: "install", engine: "codex" },
        });
        return { ack };
      }
      expect(path).toContain("scope=runner");
      expect(path).toContain("runnerId=r1");
      return { entries: baseEntries };
    }
  );

  renderWithClient({ kind: "runner", runnerId: "r1" });
  await waitFor(() => screen.getByTestId("runner-engine-codex-install"));
  fireEvent.click(screen.getByTestId("runner-engine-codex-install"));

  await waitFor(() =>
    expect(
      vi.mocked(api).mock.calls.filter(([, init]) => init?.method === "POST")
    ).toHaveLength(1)
  );
});

it("walks a Codex-style device sign-in to the waiting state", async () => {
  vi.mocked(api).mockImplementation(
    async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        if (JSON.parse(String(init.body)).operation.type === "login_status")
          return { ack: { ok: true } };
        const ack: EngineOperationAck = {
          ok: true,
          login: {
            id: "login-1",
            engine: "claude",
            status: "waiting",
            needsCode: false,
            url: "https://auth.example.com/device",
            userCode: "ABCD-1234",
            expiresAt: new Date().toISOString(),
          },
        };
        return { ack };
      }
      return { entries: [{ ...baseEntries[0]!, signedIn: false }] };
    }
  );

  renderWithClient({ kind: "local" });
  await waitFor(() => screen.getByTestId("engine-sign-in-start"));
  await waitFor(() =>
    expect(screen.getByTestId("engine-sign-in-start")).toHaveProperty(
      "disabled",
      false
    )
  );
  fireEvent.click(screen.getByTestId("engine-sign-in-start"));

  await waitFor(() => expect(screen.getByText("ABCD-1234")).toBeTruthy());
  expect(screen.getByText("https://auth.example.com/device")).toBeTruthy();
});

it("surfaces a failed update instead of silently reporting success", async () => {
  const ack: EngineOperationAck = {
    ok: false,
    error: "Update command failed (exit code 1).",
  };
  vi.mocked(api).mockImplementation(
    async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ack };
      return { entries: baseEntries };
    }
  );

  renderWithClient({ kind: "local" });
  await waitFor(() => screen.getByTestId("runner-engine-claude-update"));
  fireEvent.click(screen.getByTestId("runner-engine-claude-update"));

  await waitFor(() =>
    expect(
      screen.getByTestId("runner-engine-claude-action-error").textContent
    ).toContain("exit code 1")
  );
});

it("shows an up-to-date update as a success message, not a failure", async () => {
  const ack: EngineOperationAck = {
    ok: true,
    message: "Already up to date (version 1.2.3).",
  };
  vi.mocked(api).mockImplementation(
    async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ack };
      return { entries: baseEntries };
    }
  );

  renderWithClient({ kind: "local" });
  await waitFor(() => screen.getByTestId("runner-engine-claude-update"));
  fireEvent.click(screen.getByTestId("runner-engine-claude-update"));

  await waitFor(() =>
    expect(
      screen.getByTestId("runner-engine-claude-action-success").textContent
    ).toContain("Already up to date")
  );
  expect(screen.queryByTestId("runner-engine-claude-action-error")).toBeNull();
});

it("polls login status and reflects a device sign-in settling on its own", async () => {
  let loginPolls = 0;
  let started = false;
  vi.mocked(api).mockImplementation(
    async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string);
        if (body.operation.type === "login_start") {
          started = true;
          return {
            ack: {
              ok: true,
              login: {
                id: "login-1",
                engine: "claude",
                status: "waiting",
                needsCode: false,
                url: "https://auth.example.com/device",
                userCode: "ABCD-1234",
                expiresAt: new Date().toISOString(),
              },
            },
          };
        }
        // login_status: settle to "succeeded" on the second poll, the
        // way a self-driven device flow finishes without the user
        // submitting anything.
        if (!started) return { ack: { ok: true } };
        loginPolls += 1;
        const settled = loginPolls >= 2;
        return {
          ack: {
            ok: true,
            login: {
              id: "login-1",
              engine: "claude",
              status: settled ? "succeeded" : "waiting",
              needsCode: false,
              ...(settled
                ? {
                    detail: "me@example.com",
                    finishedAt: new Date().toISOString(),
                  }
                : {}),
              expiresAt: new Date().toISOString(),
            },
          },
        };
      }
      return { entries: [{ ...baseEntries[0]!, signedIn: false }] };
    }
  );

  renderWithClient({ kind: "local" });
  await waitFor(() => screen.getByTestId("engine-sign-in-start"));
  await waitFor(() =>
    expect(screen.getByTestId("engine-sign-in-start")).toHaveProperty(
      "disabled",
      false
    )
  );
  fireEvent.click(screen.getByTestId("engine-sign-in-start"));

  await waitFor(() => expect(screen.getByText("ABCD-1234")).toBeTruthy());
  await waitFor(
    () =>
      expect(screen.getByText(/Signed in/).textContent).toContain(
        "me@example.com"
      ),
    { timeout: 5_000 }
  );
});

it.each([
  { kind: "local" } as const,
  { kind: "runner", runnerId: "r1" } as const,
])("signs Antigravity in through the runner contract (%j)", async (scope) => {
  vi.mocked(api).mockImplementation(async (_path, init) => {
    if (init?.method === "POST") {
      const { operation, scope: requestedScope } = JSON.parse(
        String(init.body)
      );
      expect(requestedScope).toEqual(scope);
      expect(operation.engine).toBe("antigravity");
      return {
        ack: {
          ok: true,
          ...(operation.type === "login_start"
            ? {
                login: {
                  id: "agy",
                  engine: "antigravity",
                  status: "waiting",
                  needsCode: true,
                  url: "https://accounts.google.com/fixture",
                  expiresAt: "2099-01-01T00:00:00Z",
                },
              }
            : {}),
        },
      };
    }
    return {
      entries: [
        {
          id: "antigravity",
          label: "Antigravity",
          installed: true,
          signedIn: false,
          version: "1.5.21",
          actions: ["login"],
        },
      ],
    };
  });
  renderWithClient(scope);
  const start = await screen.findByTestId("engine-sign-in-start");
  await waitFor(() => expect(start).toHaveProperty("disabled", false));
  fireEvent.click(start);
  expect(
    await screen.findByText("https://accounts.google.com/fixture")
  ).toBeTruthy();
  expect(screen.queryByText(/Dispatch plugin/)).toBeNull();
});

it.each([
  [{ kind: "local" } as const, "succeeded"],
  [{ kind: "runner", runnerId: "ubu" } as const, "succeeded"],
  [{ kind: "local" } as const, "failed"],
  [{ kind: "runner", runnerId: "ubu" } as const, "failed"],
] as const)(
  "waits for the verified install on %o: %s",
  async (scope, outcome) => {
    let installed = false;
    let finish!: (value: unknown) => void;
    const terminal = new Promise((resolve) => {
      finish = resolve;
    });
    vi.mocked(api).mockImplementation(async (url, init) => {
      if (init?.method === "POST")
        return { ack: { ok: true, operationId: "install-op" } };
      if (url.includes("/operations?")) return terminal;
      return {
        entries: [
          {
            id: "antigravity",
            label: "Antigravity",
            installed,
            version: installed ? "1.5.0" : null,
            signedIn: null,
            actions: installed ? [] : ["install"],
          },
        ],
      };
    });
    renderWithClient(scope);
    await waitFor(() =>
      screen.getByTestId("runner-engine-antigravity-install")
    );
    fireEvent.click(screen.getByTestId("runner-engine-antigravity-install"));
    await waitFor(() => expect(screen.getByText("Installing…")).toBeTruthy());
    expect(screen.queryByText("Done.")).toBeNull();
    expect(
      screen.queryByTestId("runner-engine-antigravity-action-success")
    ).toBeNull();
    installed = outcome === "succeeded";
    const message = installed
      ? "Install completed. Verified installed version 1.5.0."
      : "Install command failed.";
    finish({
      operations: {
        antigravity: { id: "install-op", status: outcome, message },
      },
    });
    await waitFor(() => expect(screen.getByText(message)).toBeTruthy());
    if (installed)
      await waitFor(() =>
        expect(
          screen.getByTestId("runner-engine-antigravity").textContent
        ).toContain("v1.5.0")
      );
    else expect(screen.getByRole("alert").textContent).toContain("failed");
  }
);

it.each([
  { kind: "local" } as const,
  { kind: "runner", runnerId: "ubu" } as const,
])(
  "updates the Antigravity plugin through the selected runner (%j)",
  async (scope) => {
    const status = {
      agentType: "antigravity",
      installed: true,
      enabled: true,
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateAvailable: true,
      skillCount: 3,
    };
    vi.mocked(api).mockImplementation(async (url, init) => {
      if (url.includes("/plugins?")) return { statuses: [status] };
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({
          scope,
          operation: {
            type: "plugin_update",
            engine: "antigravity",
            plugin: "dispatch@dispatch",
          },
        });
        return {
          ack: {
            ok: true,
            capability: {
              type: "plugin_status",
              status: {
                ...status,
                currentVersion: "1.1.0",
                updateAvailable: false,
              },
            },
          },
        };
      }
      return {
        entries: [
          {
            id: "antigravity",
            label: "Antigravity",
            installed: true,
            signedIn: true,
            version: "1.5.21",
            actions: ["update"],
          },
        ],
      };
    });
    renderWithClient(scope, true);
    fireEvent.click(
      await screen.findByRole("button", { name: "Update plugin" })
    );
    await waitFor(() =>
      expect(screen.getByText(/Dispatch plugin/).textContent).toContain("1.1.0")
    );
    expect(screen.getByText(/Dispatch plugin/).textContent).toContain(
      "3 skills"
    );
  }
);

it.each([
  { kind: "local" } as const,
  { kind: "runner", runnerId: "ubu" } as const,
])(
  "offers sign-in only for installed engines while preserving install actions (%j)",
  async (scope) => {
    vi.mocked(api).mockResolvedValue({
      entries: [
        {
          id: "antigravity",
          label: "Antigravity",
          installed: false,
          signedIn: null,
          version: null,
          actions: ["install", "login"],
        },
      ],
    });
    renderWithClient(scope);
    expect(
      await screen.findByTestId("runner-engine-antigravity-install")
    ).toBeTruthy();
    expect(screen.queryByTestId("engine-sign-in-start")).toBeNull();
  }
);
