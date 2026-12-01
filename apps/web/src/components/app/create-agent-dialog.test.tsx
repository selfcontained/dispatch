// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { CreateAgentDialog } from "./create-agent-dialog";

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
  localStorage.clear();
  vi.resetAllMocks();
});

function mount(type: (typeof types)[number], response: object = catalog) {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/api/v1/agent-models") return response;
    if (path === "/api/v1/projects") {
      return [{ id: "p1", name: "Sample Project", repoRoot: "/repo" }];
    }
    if (path.startsWith("/api/v1/personas?")) return { personas: [] };
    if (path === "/api/v1/system/engines") return { engines: [] };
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
      <Provider store={createStore()}>
        <MemoryRouter initialEntries={["/agents?project=p1"]}>
          <CreateAgentDialog
            open
            enabledAgentTypes={[...types]}
            initialAgentType={type}
            setOpen={vi.fn()}
            resolveDefaultCwd={() => "/repo"}
            onCreated={vi.fn()}
          />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>
  );
  return client;
}

it.each(["codex", "claude", "opencode"] as const)(
  "shows %s's stored default and model choices",
  async (type) => {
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
  }
);

it("pins an explicitly selected Antigravity model even when it is the reported default", async () => {
  mount("antigravity");
  const model = await screen.findByRole("combobox", { name: "Model" });
  await within(model).findByText("Use engine setting");
  fireEvent.keyDown(model, { key: "ArrowDown" });
  fireEvent.click(
    await screen.findByRole("option", { name: "antigravity Second" })
  );
  await within(model).findByText("antigravity Second");
  fireEvent.submit(screen.getByTestId("create-agent-form"));
  await waitFor(() => {
    const request = vi
      .mocked(api)
      .mock.calls.find(
        ([url, init]) => url === "/api/v1/agents" && init?.method === "POST"
      );
    expect(request).toBeDefined();
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
      type: "antigravity",
      model: "antigravity-second",
      fullAccess: false,
    });
  });
});

it.each(types)(
  "keeps %s's project menu out of the layout when closed and usable when open",
  async (type) => {
    mount(type);
    const project = await screen.findByRole("combobox", {
      name: "Choose project",
    });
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
  const client = mount("opencode", { models: { opencode: [] } });
  const model = await screen.findByRole("combobox", { name: "Model" });
  await within(model).findByText("Default");
  expect(model).toHaveProperty("disabled", true);

  vi.mocked(api).mockResolvedValue(catalog);
  await act(() => client.invalidateQueries({ queryKey: ["agent-models"] }));

  await within(model).findByText("opencode Second");
  expect(model).toHaveProperty("disabled", false);
});

it("requires an explicit Antigravity access choice and keeps it visible on the context step", async () => {
  localStorage.setItem("dispatch:fullAccess:/repo", "true");
  mount("antigravity");
  const name = /Start in full access mode/;
  const toggle = await screen.findByRole("checkbox", { name });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  fireEvent.click(screen.getByTestId("create-agent-with-context"));
  await screen.findByTestId("create-agent-context-form");
  expect(
    screen.getByRole("checkbox", { name }).getAttribute("aria-checked")
  ).toBe("true");
  expect(screen.getByText(/Skip permission prompts/)).toBeDefined();
  fireEvent.submit(screen.getByTestId("create-agent-context-form"));
  await waitFor(() => {
    const request = vi
      .mocked(api)
      .mock.calls.find(
        ([url, init]) => url === "/api/v1/agents" && init?.method === "POST"
      );
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
      type: "antigravity",
      fullAccess: true,
    });
  });
});

it.each(["config", "context"])(
  "blocks form submission when Antigravity becomes incompatible on the %s step",
  async (step) => {
    const client = mount("antigravity");
    await screen.findByRole("checkbox", { name: /Start in full access mode/ });
    if (step === "context")
      fireEvent.click(screen.getByTestId("create-agent-with-context"));
    await act(async () =>
      client.setQueryData(["system-engines"], {
        engines: [
          {
            id: "antigravity",
            installed: true,
            compatibilityError: "Update agy to 1.5.0 or newer.",
          },
        ],
      })
    );
    await screen.findByText("Update agy to 1.5.0 or newer.");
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
