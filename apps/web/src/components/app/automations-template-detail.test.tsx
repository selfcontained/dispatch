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
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "@/lib/api";

import type { ComponentProps } from "react";
import type { TemplateConfigFields } from "./automations-form-fields";
import { TemplateDetailPane } from "./automations-template-detail";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({ data: [], isSuccess: true }),
}));
vi.mock("@/hooks/use-agent-model-catalog", () => ({
  useAgentModelCatalog: () => ({ normalizeModel: (model: unknown) => model }),
}));
vi.mock("@/components/app/automations-form-fields", () => ({
  TemplateConfigFields: (
    props: ComponentProps<typeof TemplateConfigFields>
  ) => (
    <>
      <button onClick={() => props.onAgentTypeChange("antigravity")}>
        Choose Antigravity
      </button>
      <label>
        Full Access
        <input
          type="checkbox"
          checked={props.fullAccess ?? false}
          onChange={(e) => props.onFullAccessChange(e.target.checked)}
        />
      </label>
    </>
  ),
}));
vi.mock("@/components/app/duplicate-template-dialog", () => ({
  DuplicateTemplateDialog: () => null,
}));
vi.mock("@/components/app/automations-launch-dialog", () => ({
  LaunchTemplateDialog: () => null,
}));
afterEach(cleanup);

it("shows a failed delete in the dialog and can retry it", async () => {
  let attempts = 0;
  vi.mocked(api).mockImplementation((async (
    path: string,
    init?: RequestInit
  ) => {
    if (init?.method === "DELETE") {
      if (++attempts === 1) throw new Error("Delete broke");
      return {};
    }
    if (path === "/api/v1/launch-targets") return { targets: [] };
    if (
      path.startsWith("/api/v1/launch-targets/saved/") &&
      path !== "/api/v1/launch-targets/saved/templates"
    )
      return { targetKey: "fixture" };
    if (
      path === "/api/v1/launch-targets/saved/templates" ||
      path.startsWith("/api/v1/templates")
    )
      return [
        {
          id: "tpl_1",
          name: "Nightly",
          directory: "/repo",
          agentType: "claude",
        },
      ];
    return [];
  }) as typeof api);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/automations/templates/tpl_1"]}>
        <Routes>
          <Route
            path="/automations/templates/:templateId"
            element={<TemplateDetailPane enabledAgentTypes={["claude"]} />}
          />
          <Route path="/automations" element={<p>Templates home</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );

  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Delete template" })
  );
  expect((await within(dialog).findByRole("alert")).textContent).toContain(
    "Delete broke"
  );

  fireEvent.click(
    within(dialog).getByRole("button", { name: "Delete template" })
  );
  await waitFor(() => expect(screen.getByText("Templates home")).toBeTruthy());
  expect(attempts).toBe(2);
});

it.each([false, true])(
  "saves the selected access setting %s when switching an OpenCode template",
  async (optIn) => {
    const template = {
      id: "tpl_access",
      name: "Task template",
      directory: "/repo",
      agentType: "opencode",
      fullAccess: true,
    };
    const saved = vi.fn();
    vi.mocked(api).mockImplementation(async (_url, init) => {
      if (init?.method === "PATCH") {
        saved(JSON.parse(String(init.body)));
        return template;
      }
      return [template];
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/automations/templates/tpl_access"]}>
          <Routes>
            <Route
              path="/automations/templates/:templateId"
              element={
                <TemplateDetailPane
                  enabledAgentTypes={["opencode", "antigravity"]}
                />
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Choose Antigravity" })
    );
    const access = screen.getByRole("checkbox", { name: "Full Access" });
    expect(access).toHaveProperty("checked", true);
    if (!optIn) fireEvent.click(access);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "antigravity", fullAccess: optIn })
      )
    );
  }
);
