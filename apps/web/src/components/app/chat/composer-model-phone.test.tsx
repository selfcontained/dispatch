// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Agent } from "@/components/app/types";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/hooks/use-coarse-pointer", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTouchPhone: () => true,
}));
const { api } = await import("@/lib/api");
const { ComposerModelControl } = await import("./composer-agent-controls");
afterEach(cleanup);

it("marks the phone trigger open so the idle footer stays on screen", async () => {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/config"))
      return {
        running: true,
        options: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "a",
            choices: [{ value: "a", name: "Model A" }],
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
        agentId="phone"
        agent={{ id: "phone", type: "codex" } as Agent}
        active
      />
    </QueryClientProvider>
  );
  const chip = await screen.findByTestId("composer-model-chip");
  await screen.findByText("Model A");
  // index.css keeps a collapsed mobile composer open while it holds
  // [data-state="open"]; the portalled sheet can't supply that itself.
  expect(chip.getAttribute("data-state")).toBe("closed");
  expect(chip.getAttribute("aria-haspopup")).toBe("dialog");
  fireEvent.click(chip);
  await screen.findByTestId("composer-model-picker");
  expect(chip.getAttribute("data-state")).toBe("open");
  expect(chip.getAttribute("aria-expanded")).toBe("true");
});
