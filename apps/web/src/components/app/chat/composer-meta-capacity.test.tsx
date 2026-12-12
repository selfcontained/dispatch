// @vitest-environment jsdom
import type {
  AgentUsageResponse,
  PlanWindow,
  ProviderPlan,
} from "@dispatch/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider } from "jotai";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "@/components/app/types";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
const { api } = await import("@/lib/api");
const apiMock = vi.mocked(api);
const { ComposerMeta } = await import("./composer-meta");
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.setPointerCapture ??= () => {};
Element.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

function mount(
  windows: PlanWindow[],
  context: AgentUsageResponse["context"] = { used: 120_000, size: 200_000 },
  quota?: AgentUsageResponse["quota"]
) {
  const providers: ProviderPlan[] = (["codex", "claude"] as const).map(
    (engine) => ({
      engine,
      plan: "Pro",
      observedAt: new Date().toISOString(),
      windows,
      ...(engine === "codex"
        ? { limitResets: { available: 1, applicable: 1 } }
        : {}),
    })
  );
  const usage: AgentUsageResponse = {
    context,
    quota,
    session: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      total: 120,
    },
    sessionCost: { amount: 1.23, currency: "USD" },
    byModel: [],
  };
  apiMock.mockImplementation(async (url) => {
    if (url === "/api/v1/engine-management/operations")
      return {
        ack: {
          ok: true,
          capability: {
            type: "provider_usage",
            usage: { checkedAt: new Date().toISOString(), providers },
          },
        },
      };
    if (url.endsWith("/usage")) return usage;
    if (url.endsWith("/config")) return { running: false, options: [] };
    return { models: {} };
  });
  const client = runnerQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(["usage-plans", "runnerId=fixture-default"], {
    checkedAt: new Date().toISOString(),
    providers,
  });
  render(
    <QueryClientProvider client={client}>
      <ComposerMeta
        agentId="fixture"
        agent={{ id: "fixture", type: "codex", status: "running" } as Agent}
        active
        liveUsage={null}
        turnKey="idle"
      />
    </QueryClientProvider>
  );
}

function assertBar(
  container: HTMLElement,
  name: string,
  left: number,
  tone?: string
) {
  const bar = within(container).getByRole("progressbar", {
    name: `${name} capacity left`,
  });
  expect(bar.getAttribute("aria-valuenow")).toBe(String(left));
  expect(bar.getAttribute("aria-valuetext")).toBe(`${left}% left`);
  expect(bar.getAttribute("title")).toBe(`${left}% left`);
  expect((bar.firstElementChild as HTMLElement).style.width).toBe(`${left}%`);
  if (tone) expect(bar.firstElementChild!.className).toContain(tone);
}

afterEach(() => {
  cleanup();
  apiMock.mockReset();
  localStorage.clear();
});

describe("capacity presentation", () => {
  it.each([false, true])(
    "shows a separate session reading only while the account report is older (older=%s)",
    async (older) => {
      mount([], null, {
        engine: "codex",
        observedAt: new Date(Date.now() + (older ? 1000 : -1000)).toISOString(),
        windows: [
          { kind: "five_hour", usedPercent: 65 },
          {
            kind: "weekly",
            usedPercent: 30,
            resetsAt: "2020-01-01T00:00:00.000Z",
          },
        ],
      });
      await screen.findByRole("button", { name: "Context: not reported yet" });
      fireEvent.click(screen.getByTestId("composer-plans-chip"));
      await screen.findByTestId("usage-plan-codex");
      if (older) {
        const reading = await screen.findByTestId("session-plan-reading");
        expect(reading.textContent).toContain("Codex session");
        expect(reading.textContent).toContain("35% left");
        expect(reading.textContent).not.toContain("Weekly");
        expect(within(reading).queryByRole("button")).toBeNull();
      } else expect(screen.queryByTestId("session-plan-reading")).toBeNull();
    }
  );
  it("uses remaining label and exact fill across both providers and reset summary without consuming", async () => {
    mount([
      { id: "weekly", label: "Weekly", usedPercent: 60, resetsAt: null },
      { id: "full", label: "Full", usedPercent: 0, resetsAt: null },
      { id: "empty", label: "Empty", usedPercent: 100, resetsAt: null },
    ]);
    const chip = await screen.findByRole("button", {
      name: "Context: 40% left",
    });
    expect(chip.textContent).toBe("40%");
    fireEvent.click(chip);
    assertBar(screen.getByTestId("usage-agent-card"), "Context", 40);
    expect(screen.getByTestId("usage-context").textContent).toBe(
      "120.0K / 200.0K (40% left)"
    );
    expect(screen.getByTestId("usage-session-tokens").textContent).toBe(
      "120 tokens"
    );
    expect(screen.getByTestId("usage-session-cost").textContent).toBe("$1.23");
    expect(screen.queryByTestId("usage-plan-codex")).toBeNull();

    fireEvent.click(screen.getByTestId("composer-plans-chip"));
    for (const engine of ["codex", "claude"]) {
      const card = await screen.findByTestId(`usage-plan-${engine}`);
      const weekly = within(card).getByRole("progressbar", {
        name: "Weekly capacity left",
      });
      expect(weekly.getAttribute("aria-valuenow")).toBe("40");
      expect(weekly.getAttribute("aria-valuetext")).toBe("40% left");
      expect(weekly.getAttribute("title")).toBe("40% left");
      expect(weekly.textContent).toContain("40%");

      fireEvent.click(within(card).getByRole("button", { expanded: false }));
      assertBar(card, "Full", 100);
      assertBar(card, "Empty", 0, "bg-danger");
    }
    fireEvent.click(
      within(screen.getByTestId("usage-plan-codex")).getByRole("button", {
        expanded: false,
      })
    );
    fireEvent.click(screen.getByTestId("usage-codex-reset"));
    const dialog = screen.getByRole("dialog", {
      name: "Use a Codex limit reset?",
    });
    assertBar(dialog, "Weekly", 40);
    assertBar(dialog, "Empty", 0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      apiMock.mock.calls.some(([, options]) => options?.method === "POST")
    ).toBe(false);
  });

  it.each([
    [0, 100, "bg-success"],
    [100, 0, "bg-danger"],
    [69.6, 30, "bg-warning"],
    [89.6, 10, "bg-danger"],
  ] as const)(
    "keeps context warning behavior at %s used",
    async (used, left, tone) => {
      mount([], { used, size: 100 });
      const chip = await screen.findByRole("button", {
        name: `Context: ${left}% left`,
      });
      fireEvent.click(chip);
      assertBar(screen.getByTestId("usage-agent-card"), "Context", left, tone);
    }
  );

  it("preserves raw used thresholds, provider severity, rounding, and unknowns", async () => {
    const cases = [
      ["Below warning", 69.6, 30, "bg-success", undefined],
      ["Warning", 70, 30, "bg-warning", undefined],
      ["Below danger", 89.6, 10, "bg-warning", undefined],
      ["Danger", 90, 10, "bg-danger", undefined],
      ["Provider normal", 99, 1, "bg-success", "normal"],
      ["Provider warning", 0, 100, "bg-warning", "warning"],
      ["Provider critical", 0, 100, "bg-danger", "critical"],
      ["Rounded empty", 99.6, 0, "bg-danger", undefined],
    ] as const;
    mount(
      [
        ...cases.map(([label, usedPercent, , , severity]) => ({
          id: label,
          label,
          usedPercent,
          resetsAt: null,
          severity,
        })),
        { id: "unknown", label: "Unknown", usedPercent: NaN, resetsAt: null },
      ],
      { used: 1, size: 0 }
    );
    const plansChip = await screen.findByTestId("composer-plans-chip");
    expect(plansChip.getAttribute("aria-label")).toBe("Usage");
    expect(plansChip.textContent).toBe("Usage");
    fireEvent.click(plansChip);
    expect(
      within(screen.getByTestId("composer-plans-panel")).getByRole("region", {
        name: "Usage",
      })
    ).toBeTruthy();
    const card = await screen.findByTestId("usage-plan-codex");
    fireEvent.click(within(card).getByRole("button", { expanded: false }));
    for (const [label, , left, tone] of cases)
      assertBar(card, label, left, tone);
    const unknown = within(card).getByRole("progressbar", {
      name: "Unknown capacity left",
    });
    expect(unknown.hasAttribute("aria-valuenow")).toBe(false);
    expect(unknown.childElementCount).toBe(0);
    expect(unknown.getAttribute("aria-valuetext")).toBe("not reported yet");
    expect(
      screen.getByTestId("composer-usage-chip").getAttribute("aria-label")
    ).toBe("Context: not reported yet");
    expect(screen.getByTestId("composer-usage-chip").textContent).toBe("–%");
    fireEvent.click(screen.getByTestId("composer-usage-chip"));
    expect((await screen.findByTestId("usage-context")).textContent).toBe(
      "not reported yet"
    );
  });

  it("renders Antigravity plan limits and filters to enabled agent types", async () => {
    const providers: ProviderPlan[] = [
      {
        engine: "codex",
        plan: "Pro",
        observedAt: new Date().toISOString(),
        windows: [
          { id: "w", label: "Weekly", usedPercent: 10, resetsAt: null },
        ],
      },
      {
        engine: "claude",
        plan: "Max",
        observedAt: new Date().toISOString(),
        windows: [
          { id: "w", label: "Weekly", usedPercent: 20, resetsAt: null },
        ],
      },
      {
        engine: "antigravity",
        plan: "Antigravity Starter Quota",
        observedAt: new Date().toISOString(),
        source: "live",
        windows: [
          {
            id: "gemini-weekly",
            label: "Gemini Weekly",
            usedPercent: 26.8,
            resetsAt: null,
          },
        ],
      },
    ];
    apiMock.mockImplementation(async (url) => {
      if (url === "/api/v1/engine-management/operations")
        return {
          ack: {
            ok: true,
            capability: {
              type: "provider_usage",
              usage: { checkedAt: new Date().toISOString(), providers },
            },
          },
        };
      return { models: {} };
    });
    const client = runnerQueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["usage-plans", "runnerId=fixture-default"], {
      checkedAt: new Date().toISOString(),
      providers,
    });
    render(
      <QueryClientProvider client={client}>
        <ComposerMeta
          agentId={null}
          agent={null}
          active
          liveUsage={null}
          turnKey="idle"
          enabledAgentTypes={["antigravity"]}
        />
      </QueryClientProvider>
    );
    fireEvent.click(await screen.findByTestId("composer-plans-chip"));
    const agyCard = await screen.findByTestId("usage-plan-antigravity");
    const agyWeekly = within(agyCard).getByRole("progressbar", {
      name: "Gemini Weekly capacity left",
    });
    expect(agyWeekly.getAttribute("aria-valuenow")).toBe("73");
    expect(agyWeekly.getAttribute("aria-valuetext")).toBe("73% left");
    expect(agyWeekly.textContent).toContain("73%");
    expect(screen.queryByTestId("usage-plan-codex")).toBeNull();
    expect(screen.queryByTestId("usage-plan-claude")).toBeNull();
  });

  it("renders signed-out reason without fabricating Standard, visible limitReached status, and stale age", async () => {
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const providers: ProviderPlan[] = [
      {
        engine: "codex",
        plan: "Pro",
        observedAt: staleAt,
        source: "live",
        limitReached: true,
        windows: [
          { id: "w", label: "Weekly", usedPercent: 100, resetsAt: null },
        ],
      },
      {
        engine: "claude",
        plan: null,
        observedAt: staleAt,
        source: "local",
        windows: [
          { id: "w", label: "Weekly", usedPercent: 25, resetsAt: null },
        ],
      },
      {
        engine: "antigravity",
        plan: null,
        observedAt: null,
        windows: [],
        unavailableReason: "Antigravity is not signed in on this machine.",
      },
    ];
    apiMock.mockImplementation(async (url) => {
      if (url === "/api/v1/engine-management/operations")
        return {
          ack: {
            ok: true,
            capability: {
              type: "provider_usage",
              usage: { checkedAt: new Date().toISOString(), providers },
            },
          },
        };
      return { models: {} };
    });
    const client = runnerQueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["usage-plans", "runnerId=fixture-default"], {
      checkedAt: new Date().toISOString(),
      providers,
    });
    render(
      <JotaiProvider>
        <QueryClientProvider client={client}>
          <ComposerMeta
            agentId={null}
            agent={null}
            active
            liveUsage={null}
            turnKey="idle"
          />
        </QueryClientProvider>
      </JotaiProvider>
    );
    fireEvent.click(await screen.findByTestId("composer-plans-chip"));

    const codexRow = await screen.findByTestId("usage-plan-codex");
    const limitBadge = within(codexRow).getByTestId("usage-plan-limit-codex");
    expect(limitBadge.textContent).toBe("Limit reached");
    expect(limitBadge.getAttribute("role")).toBe("status");
    expect(limitBadge.getAttribute("title")).toContain("Limit reached");

    const claudeRow = screen.getByTestId("usage-plan-claude");
    expect(claudeRow.textContent).not.toContain("Standard");
    expect(
      within(claudeRow).getByTestId("usage-plan-age-claude").textContent
    ).toMatch(/as of /);

    const agyRow = screen.getByTestId("usage-plan-antigravity");
    expect(agyRow.textContent).not.toContain("Standard");
    expect(
      within(agyRow).getByTestId("usage-plan-unavailable-antigravity")
        .textContent
    ).toBe("Antigravity is not signed in on this machine.");
  });

  it("renders a single-column table skeleton while loading", async () => {
    apiMock.mockImplementation(() => new Promise(() => {}));
    const client = runnerQueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <JotaiProvider>
        <QueryClientProvider client={client}>
          <ComposerMeta
            agentId={null}
            agent={null}
            active
            liveUsage={null}
            turnKey="idle"
          />
        </QueryClientProvider>
      </JotaiProvider>
    );
    fireEvent.click(await screen.findByTestId("composer-plans-chip"));
    const skeleton = await screen.findByTestId("usage-plan-cards");
    expect(skeleton.getAttribute("aria-busy")).toBe("true");
    expect(skeleton.className).not.toContain("lg:grid-cols-3");
  });

  it("renders a neutral Checking state while an initial probe is still in flight", async () => {
    const providers: ProviderPlan[] = [
      {
        engine: "codex",
        plan: "Pro",
        observedAt: new Date().toISOString(),
        source: "live",
        windows: [
          { id: "w", label: "Weekly", usedPercent: 10, resetsAt: null },
        ],
      },
      {
        engine: "antigravity",
        plan: null,
        observedAt: null,
        windows: [],
        checking: true,
        unavailableReason: "Checking Antigravity plan usage…",
      },
    ];
    apiMock.mockImplementation(async (url) => {
      if (url === "/api/v1/engine-management/operations")
        return {
          ack: {
            ok: true,
            capability: {
              type: "provider_usage",
              usage: { checkedAt: new Date().toISOString(), providers },
            },
          },
        };
      return { models: {} };
    });
    const client = runnerQueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["usage-plans", "runnerId=fixture-default"], {
      checkedAt: new Date().toISOString(),
      providers,
    });
    render(
      <JotaiProvider>
        <QueryClientProvider client={client}>
          <ComposerMeta
            agentId={null}
            agent={null}
            active
            liveUsage={null}
            turnKey="idle"
          />
        </QueryClientProvider>
      </JotaiProvider>
    );
    fireEvent.click(await screen.findByTestId("composer-plans-chip"));

    const agyRow = await screen.findByTestId("usage-plan-antigravity");
    expect(
      within(agyRow).getByTestId("usage-plan-checking-antigravity").textContent
    ).toBe("Checking…");
    expect(
      within(agyRow).queryByTestId("usage-plan-unavailable-antigravity")
    ).toBeNull();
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
