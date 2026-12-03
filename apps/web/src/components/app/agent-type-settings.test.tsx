// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { AgentTypeSettings } from "./agent-type-settings";
import { AgentEngineFields } from "./agent-engine-fields";
import { api } from "@/lib/api";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it("keeps instance type/model controls and links runner management without reading sign-in state", async () => {
  vi.mocked(api).mockImplementation(async (url, init) => {
    if (url === "/api/v1/app/settings/agent-types")
      return init?.body
        ? JSON.parse(String(init.body))
        : { enabledAgentTypes: ["claude", "codex"] };
    if (url === "/api/v1/app/settings/agent-models")
      return { models: {}, availability: {} };
    throw new Error(url);
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <AgentTypeSettings
          enabledAgentTypes={["claude", "codex"]}
          onChange={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  expect(
    screen.getByRole("link", { name: "Manage runners" }).getAttribute("href")
  ).toBe("/settings/runners");
  fireEvent.click(await screen.findByTestId("agent-type-toggle-codex"));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      "/api/v1/app/settings/agent-types",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ enabledAgentTypes: ["claude"] }),
      })
    )
  );
  fireEvent.click(screen.getByTestId("agent-models-toggle-claude"));
  expect(
    await screen.findByRole("switch", { name: "Auto-enable new Claude models" })
  ).toBeTruthy();
  expect(screen.queryByText("Signed out")).toBeNull();
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  expect(
    vi.mocked(api).mock.calls.some(([url]) => url.includes("engine-management"))
  ).toBe(false);
});
it.each(["local", "runner-42"])(
  "links a missing engine to the selected %s runner",
  (id) => {
    const url = `/settings/runners?runner=${id}#runner-agent-engines`;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AgentEngineFields
            agentType="claude"
            onAgentTypeChange={vi.fn()}
            agentTypes={["claude"]}
            target={{
              name: id,
              engineSettingsUrl: url,
              engines: [
                {
                  id: "claude",
                  label: "Claude",
                  installed: false,
                  path: null,
                  install: "install-cli",
                },
              ],
            }}
            model={null}
            onModelChange={vi.fn()}
            modelOptions={[]}
            modelLoading={false}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(
      screen
        .getByRole("link", { name: `Set up Claude on ${id}` })
        .getAttribute("href")
    ).toBe(url);
  }
);
