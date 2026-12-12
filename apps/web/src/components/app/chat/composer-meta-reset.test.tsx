// @vitest-environment jsdom
import type { ProviderPlan } from "@dispatch/shared";
import type { EngineScope } from "@dispatch/shared";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

const { api } = await import("@/lib/api");
const apiMock = vi.mocked(api);
const { ComposerMeta, UseResetButton } = await import("./composer-meta");
const { formatResetExpiryDate } = await import("./composer-meta-format");

// Radix's dialog reaches for pointer APIs jsdom lacks.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.setPointerCapture ??= () => {};
Element.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const plan: ProviderPlan = {
  engine: "codex",
  plan: "Pro",
  observedAt: "2026-10-16T00:00:00Z",
  source: "live",
  windows: [{ id: "primary", label: "Weekly", usedPercent: 1, resetsAt: null }],
  credits: { balance: 62500, unlimited: false },
  limitResets: {
    available: 3,
    applicable: 0,
    oldestExpiresAt: "2026-10-22T21:00:57Z",
    items: [
      {
        id: "a",
        title: "Full reset",
        grantedAt: null,
        expiresAt: "2026-10-22T21:00:57Z",
      },
    ],
  },
};

function renderButton(
  providerPlan = plan,
  options: { seedAutoReset?: boolean } = { seedAutoReset: true }
) {
  const client = runnerQueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["usage-plans", "runnerId=fixture-default"], {
    providers: [providerPlan],
    codexResetAccount: "account",
  });
  if (options.seedAutoReset !== false) {
    client.setQueryDefaults(["codex-auto-reset"], { staleTime: Infinity });
    client.setQueryData(["codex-auto-reset", "fixture-default"], {
      enabled: false,
      leadTimeMinutes: 30,
      lastAttempt: null,
    });
  }
  return render(
    <QueryClientProvider client={client}>
      <UseResetButton
        plan={providerPlan}
        now={Date.parse("2026-10-16T00:00:00Z")}
      />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe("UseResetButton", () => {
  it("shows each known expiration with the same timestamp as the summary, and cancels without consuming", () => {
    const dated = "2026-10-22T21:00:57Z";
    renderButton({
      ...plan,
      limitResets: {
        ...plan.limitResets!,
        items: [
          { id: "a", title: "First reset", grantedAt: null, expiresAt: dated },
          {
            id: "b",
            title: "Second reset",
            grantedAt: null,
            expiresAt: "2026-10-29T19:12:54Z",
          },
          {
            id: "c",
            title: "Unknown reset",
            grantedAt: null,
            expiresAt: "invalid",
          },
          { id: "d", title: "Undated reset", grantedAt: null, expiresAt: null },
          {
            id: "e",
            title: "Day-only reset",
            grantedAt: null,
            expiresAt: "2026-10-22",
          },
        ],
      },
    });
    const timestamp = formatResetExpiryDate(dated)!;
    const summary = screen.getByTestId("usage-codex-reset-expiry");
    const summaryRows = Array.from(
      summary.querySelectorAll("li"),
      (row) => row.textContent ?? ""
    );
    expect(summaryRows).toHaveLength(2);
    expect(summaryRows[0]).toContain(timestamp);
    expect(summaryRows[0]).toContain("Next · Expiring soon");
    expect(summaryRows[1]).toContain(
      formatResetExpiryDate("2026-10-29T19:12:54Z")
    );
    expect(summaryRows[1]).toContain("Reset #2");
    expect(summary.textContent).not.toContain("2026");
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    expect(screen.getByText("Reset expirations · oldest first")).toBeTruthy();
    const entries = screen
      .getByTestId("usage-codex-reset-list")
      .querySelectorAll("li");
    expect(entries[0].textContent).toBe(`First reset · next${timestamp}`);
    expect(entries[0].className).toContain("text-primary");
    expect(entries[1].textContent).toContain(
      formatResetExpiryDate("2026-10-29T19:12:54Z")
    );
    expect(entries[1].textContent).not.toContain("next");
    expect(entries[1].className).toContain("text-muted-foreground");
    expect(entries[2].textContent).toContain("expiry unknown");
    expect(entries[3].textContent).toContain("no expiry");
    expect(entries[4].textContent).toContain("expiry unknown");
    expect(screen.getByRole("dialog").textContent).not.toContain(
      "Invalid Date"
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("keeps duplicate expiry rows and sorts only the summary, preserving provider dialog order", () => {
    const earlier = "2026-10-22T21:00:57Z";
    const later = "2026-10-29T19:12:54Z";
    renderButton({
      ...plan,
      limitResets: {
        ...plan.limitResets!,
        items: [
          {
            id: "a",
            title: "Provider first",
            grantedAt: null,
            expiresAt: later,
          },
          { id: "b", title: "Earlier", grantedAt: null, expiresAt: earlier },
          {
            id: "c",
            title: "Same expiry",
            grantedAt: null,
            expiresAt: earlier,
          },
        ],
      },
    });
    const summary = screen.getByTestId("usage-codex-reset-expiry");
    const sortedRows = Array.from(
      summary.querySelectorAll("li"),
      (row) => row.textContent ?? ""
    );
    expect(sortedRows).toHaveLength(3);
    expect(sortedRows[0]).toContain(formatResetExpiryDate(earlier));
    expect(sortedRows[1]).toContain(formatResetExpiryDate(earlier));
    expect(sortedRows[2]).toContain(formatResetExpiryDate(later));
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    const entries = screen
      .getByTestId("usage-codex-reset-list")
      .querySelectorAll("li");
    expect(entries[0].textContent).toBe(
      `Provider first · next${formatResetExpiryDate(later)}`
    );
    expect(entries[1].textContent).toContain("Earlier");
    expect(entries[2].textContent).toContain("Same expiry");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("shows an oldest-only absolute expiry and disables the action with zero resets", () => {
    const { unmount } = renderButton({
      ...plan,
      limitResets: {
        available: 1,
        applicable: 0,
        oldestExpiresAt: "2026-10-22T21:00:57Z",
      },
    });
    expect(
      screen.getByTestId("usage-codex-reset-expiry").textContent
    ).toContain(
      `oldest expires ${formatResetExpiryDate("2026-10-22T21:00:57Z")}`
    );
    unmount();
    renderButton({
      ...plan,
      limitResets: { ...plan.limitResets!, available: 0 },
    });
    expect(screen.getByTestId("usage-codex-reset-expiry").textContent).toBe("");
    expect(
      (screen.getByTestId("usage-codex-reset") as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("does not mark an elapsed first reset item as expiring soon when only a later item is within seven days", () => {
    const elapsed = "2026-10-15T20:00:00Z";
    const soon = "2026-10-20T12:00:00Z";
    renderButton({
      ...plan,
      limitResets: {
        available: 2,
        applicable: 0,
        oldestExpiresAt: soon,
        items: [
          { id: "a", title: "Elapsed", grantedAt: null, expiresAt: elapsed },
          { id: "b", title: "Soon", grantedAt: null, expiresAt: soon },
        ],
      },
    });
    const rows = Array.from(
      screen.getByTestId("usage-codex-reset-expiry").querySelectorAll("li"),
      (row) => row.textContent ?? ""
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Next reset");
    expect(rows[0]).not.toContain("Expiring soon");
    expect(rows[1]).toContain(formatResetExpiryDate(soon));
  });

  it("asks for confirmation again after a result is closed with the button", async () => {
    apiMock.mockResolvedValueOnce({
      ack: {
        ok: true,
        capability: { type: "codex_reset", code: "ok", windowsReset: 1 },
      },
    });
    renderButton();

    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    expect(screen.getByTestId("usage-codex-reset-confirm")).toBeTruthy();
    // Nothing is sent until the dialog is confirmed.
    expect(apiMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("usage-codex-reset-confirm"));
    await waitFor(() =>
      expect(
        screen.getByTestId("usage-codex-reset-outcome").textContent
      ).toMatch(/Reset applied/)
    );
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/engine-management/operations",
      expect.objectContaining({ method: "POST" })
    );
    expect(JSON.parse(String(apiMock.mock.calls[0]![1]!.body))).toMatchObject({
      scope: { runnerId: "fixture-default" },
      operation: { type: "codex_reset", account: "account" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByTestId("usage-codex-reset-outcome")).toBeNull()
    );

    // Reopened: the old outcome is gone and the confirmation is offered again.
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    expect(screen.queryByTestId("usage-codex-reset-outcome")).toBeNull();
    expect(screen.getByTestId("usage-codex-reset-confirm")).toBeTruthy();
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it("forgets a failed attempt when cancelled", async () => {
    apiMock.mockRejectedValueOnce(
      new Error("ChatGPT refused the reset request")
    );
    renderButton();
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    fireEvent.click(screen.getByTestId("usage-codex-reset-confirm"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Codex expiry reminder", () => {
  it("loads while closed and survives opening the panel and cancelling the dialog", async () => {
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const answer = {
      ack: {
        ok: true,
        capability: {
          type: "provider_usage",
          usage: {
            checkedAt: new Date().toISOString(),
            providers: [
              {
                ...plan,
                limitResets: {
                  ...plan.limitResets!,
                  oldestExpiresAt: soon,
                  items: [
                    {
                      id: "a",
                      title: "Soon",
                      grantedAt: null,
                      expiresAt: soon,
                    },
                    {
                      id: "b",
                      title: "Later",
                      grantedAt: null,
                      expiresAt: new Date(
                        Date.now() + 14 * 24 * 60 * 60 * 1000
                      ).toISOString(),
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    apiMock.mockImplementation(async (url) =>
      url.startsWith("/api/v1/engine-management/inventory")
        ? { entries: [{ id: "codex", installed: true, signedIn: true }] }
        : answer
    );
    const client = runnerQueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ComposerMeta
          agentId={null}
          agent={null}
          active
          liveUsage={null}
          turnKey="idle"
        />
      </QueryClientProvider>
    );
    await screen.findByTestId("composer-usage-expiry-dot");
    expect(screen.queryByTestId("composer-plans-panel")).toBeNull();
    const closedCalls = apiMock.mock.calls.length;
    expect(
      apiMock.mock.calls.every(
        ([url]) => url === "/api/v1/engine-management/operations"
      )
    ).toBe(true);
    await act(async () => {
      await client.invalidateQueries({
        queryKey: ["usage-plans"],
        refetchType: "none",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(apiMock.mock.calls.length).toBe(closedCalls);
    fireEvent.click(screen.getByTestId("composer-plans-chip"));
    await waitFor(() =>
      expect(
        apiMock.mock.calls.filter(
          ([url]) => url === "/api/v1/engine-management/operations"
        ).length
      ).toBe(closedCalls + 1)
    );
    expect(screen.getByTestId("usage-codex-row-expiring")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Codex Credits & resets" })
    );
    expect(screen.getByTestId("usage-codex-reset-expiry").className).toContain(
      "text-primary"
    );
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    const entries = screen
      .getByTestId("usage-codex-reset-list")
      .querySelectorAll("li");
    expect(entries[0]!.className).toContain("text-primary");
    expect(entries[1]!.className).toContain("text-muted-foreground");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByTestId("composer-plans-chip"));
    expect(screen.getByTestId("composer-usage-expiry-dot")).toBeTruthy();
    expect(
      apiMock.mock.calls.every(
        ([url, init]) =>
          url ===
            "/api/v1/engine-management/inventory?runnerId=fixture-default" ||
          (url === "/api/v1/runners/fixture-default/usage/codex/auto-reset" &&
            !init?.method) ||
          (url === "/api/v1/engine-management/operations" &&
            JSON.parse(String(init?.body)).operation.type === "provider_usage")
      )
    ).toBe(true);
  });
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="usage-setup-location">
      {location.pathname + location.search + location.hash}
    </output>
  );
}

describe("the usage chip on a runner agent", () => {
  async function openRunnerChip(
    entries: object[],
    scope: EngineScope = { runnerId: "runner-1" }
  ) {
    apiMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/v1/engine-management/inventory"))
        return { entries };
      if (url === "/api/v1/engine-management/operations")
        return {
          ack: {
            ok: true,
            capability: {
              type: "provider_usage",
              usage: { providers: [plan], codexResetAccount: "acct" },
            },
          },
        };
      throw new Error(`Unexpected endpoint ${url}`);
    });
    const agent = {
      id: "agent-1",
      type: "codex",
      engineScope: scope,
    } as unknown as Parameters<typeof ComposerMeta>[0]["agent"];
    render(
      <QueryClientProvider
        client={runnerQueryClient({
          defaultOptions: { queries: { retry: false } },
        })}
      >
        <MemoryRouter>
          <LocationProbe />
          <ComposerMeta
            agentId="agent-1"
            agent={agent}
            active
            liveUsage={null}
            turnKey="idle"
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByTestId("composer-plans-chip"));
  }

  it("offers the runner's Codex reset as Settings does, without spending it", async () => {
    await openRunnerChip([{ id: "codex", installed: true, signedIn: true }]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex Credits & resets" })
    );
    expect(
      await screen.findByRole("button", { name: "Use a reset…" })
    ).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: "Set up Claude or Codex" })
    ).toBeNull();
    expect(
      apiMock.mock.calls.some(([, init]) =>
        String((init as RequestInit | undefined)?.body).includes("codex_reset")
      )
    ).toBe(false);
  });

  it("reads usage only from the selected runner scope", async () => {
    await openRunnerChip([{ id: "codex", installed: true, signedIn: true }]);
    await screen.findByTestId("usage-plan-codex");
    const calls = apiMock.mock.calls.filter(
      ([url]) => url === "/api/v1/engine-management/operations"
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const [, init] of calls)
      expect(JSON.parse(String(init?.body))).toEqual({
        scope: { runnerId: "runner-1" },
        operation: { type: "provider_usage" },
      });
  });
  it.each<EngineScope>([
    { runnerId: "fixture-default" },
    { runnerId: "runner-1" },
  ])(
    "opens the $kind runner settings from unconfigured chat usage",
    async (scope) => {
      await openRunnerChip(
        [
          { id: "claude", installed: false },
          { id: "codex", installed: true, signedIn: false },
        ],
        scope
      );
      const link = await screen.findByRole("link", {
        name: "Set up Claude or Codex",
      });
      const runnerId = scope.runnerId;
      const destination = `/settings/runners?runner=${runnerId}`;
      expect(link.getAttribute("href")).toBe(destination);
      expect(screen.queryByTestId("usage-plan-codex")).toBeNull();
      fireEvent.click(link);
      expect(screen.getByTestId("usage-setup-location").textContent).toBe(
        destination
      );
      for (const [url, init] of apiMock.mock.calls) {
        if (url.startsWith("/api/v1/engine-management/inventory")) {
          const query = new URL(url, "http://fixture").searchParams;
          expect(query.has("scope")).toBe(false);
          expect(query.get("runnerId")).toBe(runnerId);
        }
        if (init?.method === "POST")
          expect(JSON.parse(String(init.body)).scope).toEqual(scope);
      }
    }
  );
});

describe("UseResetButton auto-apply toggle", () => {
  it("loads auto-reset state, toggles it via PUT, and renders lastAttempt status", async () => {
    apiMock.mockImplementation(async (url, init) => {
      if (url === "/api/v1/runners/fixture-default/usage/codex/auto-reset") {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as { enabled: boolean };
          return {
            enabled: body.enabled,
            leadTimeMinutes: 30,
            lastAttempt: {
              at: new Date().toISOString(),
              status: "applied",
              windowsReset: 2,
            },
          };
        }
        return {
          enabled: false,
          leadTimeMinutes: 30,
          lastAttempt: null,
        };
      }
      return undefined;
    });

    renderButton(plan, { seedAutoReset: false });
    const toggle = await screen.findByTestId("usage-codex-auto-reset-switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("true")
    );
    expect(
      screen.getByTestId("usage-codex-auto-reset-status").textContent
    ).toContain("2 windows reset");
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/runners/fixture-default/usage/codex/auto-reset",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ enabled: true }),
      })
    );
  });

  it("shows a loading placeholder while pending and an error with Retry on failure instead of an unchecked switch", async () => {
    let resolveFirst!: () => void;
    let rejectFirst!: (err: Error) => void;
    let attempt = 0;
    apiMock.mockImplementation(async (url) => {
      if (url === "/api/v1/runners/fixture-default/usage/codex/auto-reset") {
        attempt += 1;
        if (attempt === 1) {
          return new Promise((_, reject) => {
            rejectFirst = reject;
            resolveFirst = () => undefined;
          });
        }
        return {
          enabled: true,
          leadTimeMinutes: 30,
          lastAttempt: null,
        };
      }
      return undefined;
    });

    renderButton(plan, { seedAutoReset: false });

    // While pending, never show an interactive unchecked switch.
    expect(screen.getByTestId("usage-codex-auto-reset-loading")).toBeTruthy();
    expect(screen.queryByTestId("usage-codex-auto-reset-switch")).toBeNull();

    // When GET fails, show error + Retry without falsely presenting it as off.
    await act(async () => {
      rejectFirst(new Error("runner unavailable"));
    });
    expect(resolveFirst).toBeTruthy();
    const retry = await screen.findByTestId("usage-codex-auto-reset-retry");
    expect(
      screen.getByTestId("usage-codex-auto-reset-error").textContent
    ).toContain("Couldn’t load setting");
    expect(screen.queryByTestId("usage-codex-auto-reset-switch")).toBeNull();

    // Retrying loads the runner's actual enabled:true state.
    fireEvent.click(retry);
    const toggle = await screen.findByTestId("usage-codex-auto-reset-switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
});

function runnerQueryClient(
  options?: ConstructorParameters<typeof QueryClient>[0]
) {
  const client = new QueryClient(options);
  client.setQueryDefaults(["runners"], { staleTime: Infinity });
  client.setQueryData(
    ["runners"],
    [{ id: "fixture-default", name: "Default", isDefault: true }]
  );
  return client;
}
