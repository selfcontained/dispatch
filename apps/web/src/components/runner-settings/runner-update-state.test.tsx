// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "@/hooks/use-runners";
import { RunnerDetail } from "./runner-detail";
import { RunnerList } from "./runner-list";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: vi.fn(async (url: string) => {
    if (url.includes("/agents")) return [];
    if (url.includes("/connect")) return { requests: [] };
    return {};
  }),
}));

vi.mock("framer-motion", async (importOriginal) => {
  const { createFramerMotionMock } =
    await import("@/test-utils/framer-motion-mock");
  return createFramerMotionMock(importOriginal);
});

afterEach(cleanup);

function makeRunner(overrides: Partial<Runner> = {}): Runner {
  return {
    id: "rnr_test",
    name: "Build box",
    isDefault: false,
    builtIn: false,
    capabilities: {
      revoke: true,
      rename: true,
      repositoryPicker: true,
      ideOpen: false,
    },
    status: "online",
    updateState: "current",
    engines: [],
    health: {
      version: "2.0.0-beta.15",
      cpuPercent: 10,
      memoryUsed: 1,
      memoryTotal: 2,
      sessions: 0,
      working: 0,
    },
    healthReceivedAt: new Date().toISOString(),
    ...overrides,
  };
}

function show(element: JSX.Element) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/runners"]}>
        {element}
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("RunnerList and RunnerDetail updateState presentation", () => {
  it("shows badge and one short line for updating and needs_update runners in the list", () => {
    const runners: Runner[] = [
      makeRunner({
        id: "rnr_ok",
        name: "Local",
        isDefault: true,
        builtIn: true,
        updateState: "current",
      }),
      makeRunner({
        id: "rnr_wait",
        name: "Worker A",
        updateState: "updating",
        updateDetail: { workingAgents: 1, targetVersion: "2.0.0-beta.16" },
      }),
      makeRunner({
        id: "rnr_upd",
        name: "Worker B",
        updateState: "updating",
        updateDetail: { targetVersion: "2.0.0-beta.16" },
      }),
      makeRunner({
        id: "rnr_manual",
        name: "Worker C",
        updateState: "needs_update",
        updateDetail: { manualAction: "update_runner" },
      }),
      makeRunner({
        id: "rnr_newer",
        name: "Worker D",
        updateState: "needs_update",
        updateDetail: { manualAction: "update_server" },
      }),
    ];

    show(<RunnerList runners={runners} />);

    expect(screen.getByTestId("runner-status-rnr_ok").textContent).toBe(
      "Online"
    );
    expect(screen.queryByTestId("runner-update-reason-rnr_ok")).toBeNull();

    expect(screen.getByTestId("runner-status-rnr_wait").textContent).toBe(
      "Updating"
    );
    expect(
      screen.getByTestId("runner-update-reason-rnr_wait").textContent
    ).toBe("Finishing 1 agent, then updating");

    expect(screen.getByTestId("runner-status-rnr_upd").textContent).toBe(
      "Updating"
    );
    expect(screen.getByTestId("runner-update-reason-rnr_upd").textContent).toBe(
      "Updating to 2.0.0-beta.16"
    );

    expect(screen.getByTestId("runner-status-rnr_manual").textContent).toBe(
      "Needs update"
    );
    expect(
      screen.getByTestId("runner-update-reason-rnr_manual").textContent
    ).toBe("Run the update command on this machine");

    expect(screen.getByTestId("runner-status-rnr_newer").textContent).toBe(
      "Needs update"
    );
    expect(
      screen.getByTestId("runner-update-reason-rnr_newer").textContent
    ).toBe("Update Dispatch to match this runner");

    // Update badges sit in the trailing slot at the right edge, not inline inside the title link,
    // and neither the badge wrapper nor chevron wrapper stacks above the stretched row link.
    for (const id of ["rnr_wait", "rnr_upd", "rnr_manual", "rnr_newer"]) {
      const link = screen.getByTestId(`runner-select-${id}`);
      const badge = screen.getByTestId(`runner-status-${id}`);
      expect(link.contains(badge)).toBe(false);
      expect(badge.parentElement?.className).not.toContain("z-sticky");
      const row = screen.getByTestId(`runner-${id}`);
      expect(row.querySelector(".z-sticky")).toBeNull();
    }

    // No duplicate trailing update attention items on rows already displaying updateState
    expect(screen.queryByTestId("runner-attention-rnr_wait")).toBeNull();
    expect(screen.queryByTestId("runner-attention-rnr_upd")).toBeNull();
    expect(screen.queryByTestId("runner-attention-rnr_manual")).toBeNull();
  });

  it("shows badge and one short line in the runner detail header", () => {
    const runner = makeRunner({
      id: "rnr_detail",
      name: "Build box",
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    });

    show(<RunnerDetail runner={runner} />);

    expect(screen.getByTestId("runner-status-rnr_detail").textContent).toBe(
      "Needs update"
    );
    expect(
      screen.getByTestId("runner-update-reason-rnr_detail").textContent
    ).toBe("Run the update command on this machine");
  });

  it("pluralizes working agent count in the detail header", () => {
    const runner = makeRunner({
      id: "rnr_multi",
      name: "Build box",
      updateState: "updating",
      updateDetail: { workingAgents: 2, targetVersion: "2.0.0-beta.16" },
    });

    show(<RunnerDetail runner={runner} />);

    expect(screen.getByTestId("runner-status-rnr_multi").textContent).toBe(
      "Updating"
    );
    expect(
      screen.getByTestId("runner-update-reason-rnr_multi").textContent
    ).toBe("Finishing 2 agents, then updating");
  });
});
