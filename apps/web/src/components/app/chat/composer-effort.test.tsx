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
import { afterEach, expect, it, vi } from "vitest";
import type { Agent } from "@/components/app/types";
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: vi.fn(),
}));
const { api } = await import("@/lib/api");
const { ComposerModelControl } = await import("./composer-agent-controls");
afterEach(cleanup);
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};
// Radix positions the tooltip with a ResizeObserver, which jsdom lacks.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
it("edits engine-reported effort independently of model and follows updated capabilities", async () => {
  const options = [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "a",
      choices: [{ value: "a", name: "Model A" }],
    },
    {
      id: "reasoning",
      name: "Effort",
      category: "thought_level",
      currentValue: "future",
      choices: [
        { value: "default", name: "Default" },
        { value: "future", name: "Deliberate" },
        { value: "new", name: "Thorough" },
      ],
    },
  ];
  const apiMock = vi.mocked(api);
  apiMock.mockImplementation(async (url, init) => {
    if (url.endsWith("/config")) {
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string);
        return {
          running: true,
          options: options.map((o) =>
            o.id === body.configId ? { ...o, currentValue: body.value } : o
          ),
        };
      }
      return { running: true, options };
    }
    if (url.endsWith("/usage"))
      return { context: null, session: null, sessionCost: null, byModel: [] };
    if (url.endsWith("/plans")) return { providers: [] };
    return { models: {} };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ComposerModelControl
        agentId="test"
        agent={{ id: "test", type: "codex" } as Agent}
        active
      />
    </QueryClientProvider>
  );
  const chip = await screen.findByTestId("composer-model-chip");
  await waitFor(() =>
    expect(screen.getByTestId("composer-effort-chip").textContent).toContain(
      "Deliberate"
    )
  );
  expect(chip.textContent).toContain("Model A");
  fireEvent.click(chip);
  const picker = screen.getByTestId("composer-model-picker");
  // Model and effort share one picker; the engine's "default" stays pickable.
  expect(within(picker).getByTestId("composer-model-select")).toBeTruthy();
  expect(within(picker).getByRole("radio", { name: "Default" })).toBeTruthy();
  fireEvent.click(within(picker).getByRole("radio", { name: "Thorough" }));
  await waitFor(() =>
    expect(screen.getByTestId("composer-effort-chip").textContent).toContain(
      "Thorough"
    )
  );
  // ...and the engine's Default can be chosen again.
  fireEvent.click(within(picker).getByRole("radio", { name: "Default" }));
  await waitFor(() =>
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/agents/test/config",
      expect.objectContaining({
        body: JSON.stringify({ configId: "reasoning", value: "default" }),
      })
    )
  );
  fireEvent.click(within(picker).getByRole("radio", { name: "Thorough" }));
  await waitFor(() =>
    expect(screen.getByTestId("composer-effort-chip").textContent).toContain(
      "Thorough"
    )
  );
  expect(apiMock).toHaveBeenCalledWith(
    "/api/v1/agents/test/config",
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ configId: "reasoning", value: "new" }),
    })
  );
  client.setQueryData(["agent-config", "test"], {
    running: true,
    options: [
      options[0],
      {
        ...options[1],
        currentValue: "changed",
        choices: [
          { value: "changed", name: "Updated" },
          { value: "retry", name: "Retry" },
        ],
      },
    ],
  });
  await waitFor(() =>
    expect(screen.getByTestId("composer-effort-chip").textContent).toContain(
      "Updated"
    )
  );
  expect(screen.queryByRole("radio", { name: "Thorough" })).toBeNull();
  expect(screen.getByRole("radio", { name: "Updated" })).toBeTruthy();
  apiMock.mockRejectedValueOnce(new Error("Session stopped"));
  fireEvent.click(screen.getByRole("radio", { name: "Retry" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Couldn’t change model or effort"
  );
  // Closing the picker clears a failed change.
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByTestId("composer-model-picker")).toBeNull()
  );
  fireEvent.click(chip);
  await screen.findByTestId("composer-model-picker");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows the short model name within its group, never a blank label", async () => {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/config"))
      return {
        running: true,
        options: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "h",
            choices: [{ value: "h", name: "Hydrogen", group: "Gemini 4" }],
          },
        ],
      };
    return { models: {} };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ComposerModelControl
        agentId="grouped"
        agent={{ id: "grouped", type: "codex" } as Agent}
        active
      />
    </QueryClientProvider>
  );
  const chip = await screen.findByTestId("composer-model-chip");
  await waitFor(() => expect(chip.textContent).toContain("Hydrogen"));
  expect(chip.textContent).not.toContain("Gemini 4");
  fireEvent.click(chip);
  // Without effort levels the picker says so instead of an empty control.
  expect(
    within(screen.getByTestId("composer-model-picker")).getByText(
      /has no effort levels/
    )
  ).toBeTruthy();
});

it("falls back to Default model before the session reports a model", async () => {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/config")) return { running: false, options: [] };
    return { models: {} };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ComposerModelControl
        agentId="idle"
        agent={{ id: "idle", type: "codex" } as Agent}
        active
      />
    </QueryClientProvider>
  );
  const chip = await screen.findByTestId("composer-model-chip");
  expect(chip.textContent).toContain("Default model");
  expect((chip as HTMLButtonElement).disabled).toBe(true);
  expect(chip.getAttribute("title")).toBeNull();
  expect(chip.getAttribute("aria-description")).toBe(
    "Start the agent to change its model"
  );
  // The same hint shows on hover.
  fireEvent.pointerMove(chip, { pointerType: "mouse" });
  expect((await screen.findByRole("tooltip")).textContent).toContain(
    "Start the agent to change its model"
  );
});
