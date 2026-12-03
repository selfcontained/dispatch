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
import { describeDraft } from "./create-agent-dialog-utils";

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

function mount(
  type: (typeof types)[number],
  response: object = catalog,
  store = createStore(),
  setOpen: (open: boolean) => void = vi.fn()
) {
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
      <Provider store={store}>
        <MemoryRouter initialEntries={["/agents?project=p1"]}>
          <CreateAgentDialog
            open
            enabledAgentTypes={[...types]}
            initialAgentType={type}
            setOpen={setOpen}
            resolveDefaultCwd={() => "/repo"}
            onCreated={vi.fn()}
          />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>
  );
  return client;
}

it.each(types)("shows %s's stored default and model choices", async (type) => {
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
});

it("recalls each engine’s saved model after switching types and reopening", async () => {
  const store = createStore();
  const change = async (label: string, value: string) => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: label }), {
      key: "ArrowDown",
    });
    fireEvent.click(await screen.findByRole("option", { name: value }));
  };
  mount("antigravity", catalog, store);
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "antigravity Second"
  );
  await change("Model", "antigravity First");
  await change("Type", "Codex");
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "codex Second"
  );
  await change("Model", "codex First");
  await change("Type", "Antigravity");
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "antigravity First"
  );
  expect(
    JSON.parse(localStorage.getItem("dispatch:model:antigravity:/repo")!)
  ).toBe("antigravity-first");
  expect(JSON.parse(localStorage.getItem("dispatch:model:codex:/repo")!)).toBe(
    "codex-first"
  );
  cleanup();
  mount("antigravity", catalog, store);
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "antigravity First"
  );
  await change("Type", "Codex");
  await within(screen.getByRole("combobox", { name: "Model" })).findByText(
    "codex First"
  );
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

it.each(["antigravity", "claude", "codex"] as const)(
  "reuses the folder access preference for %s, including launches with context",
  async (type) => {
    localStorage.setItem("dispatch:fullAccess:/repo", "true");
    mount(type);
    const name = /Start in full access mode/;
    const toggle = await screen.findByRole("checkbox", { name });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("create-agent-with-context"));
    await screen.findByTestId("create-agent-context-form");
    fireEvent.submit(screen.getByTestId("create-agent-context-form"));
    await waitFor(() => {
      const request = vi
        .mocked(api)
        .mock.calls.find(
          ([url, init]) => url === "/api/v1/agents" && init?.method === "POST"
        );
      expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
        type,
        fullAccess: false,
      });
    });
  }
);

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

it("asks before a close throws away typed context", async () => {
  const setOpen = vi.fn();
  mount("claude", catalog, createStore(), setOpen);
  await screen.findByRole("checkbox", { name: /Start in full access mode/ });
  fireEvent.click(screen.getByTestId("create-agent-with-context"));
  fireEvent.change(await screen.findByTestId("create-agent-initial-prompt"), {
    target: { value: "Fix the flaky test" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await screen.findByText("Discard this draft?");
  screen.getByText("Your instructions will be lost.");
  expect(setOpen).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId("create-agent-discard-cancel"));
  await waitFor(() =>
    expect(screen.queryByText("Discard this draft?")).toBeNull()
  );
  expect(
    (screen.getByTestId("create-agent-initial-prompt") as HTMLTextAreaElement)
      .value
  ).toBe("Fix the flaky test");

  // Back on the first step the context is still held, so Cancel asks too.
  fireEvent.click(screen.getByTestId("create-agent-context-back"));
  fireEvent.click(await screen.findByTestId("create-agent-cancel"));
  fireEvent.click(await screen.findByTestId("create-agent-discard-confirm"));
  await waitFor(() => expect(setOpen).toHaveBeenCalledWith(false));
});

it("closes at once when no context was entered", async () => {
  const setOpen = vi.fn();
  mount("claude", catalog, createStore(), setOpen);
  await screen.findByRole("checkbox", { name: /Start in full access mode/ });
  fireEvent.click(screen.getByTestId("create-agent-with-context"));
  fireEvent.change(await screen.findByTestId("create-agent-initial-prompt"), {
    target: { value: "   " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(setOpen).toHaveBeenCalledWith(false);
  expect(screen.queryByText("Discard this draft?")).toBeNull();
});

it("names what a discard would lose", () => {
  expect(describeDraft("", 0, 0)).toBeNull();
  expect(describeDraft("  ", 0, 0)).toBeNull();
  expect(describeDraft("do it", 0, 0)).toBe("Your instructions");
  expect(describeDraft("", 1, 0)).toBe("1 file");
  expect(describeDraft("do it", 2, 0)).toBe("Your instructions and 2 files");
  expect(describeDraft("do it", 2, 1)).toBe(
    "Your instructions, 2 files and 1 link"
  );
});
