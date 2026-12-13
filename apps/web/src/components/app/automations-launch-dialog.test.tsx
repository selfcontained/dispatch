import { localAgentPlacement } from "@/test-utils/__fixtures__/agent-placement";
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { waitFor } from "@/test-utils/wait-for";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "@/components/app/types";
import type { Template } from "@/hooks/use-templates";

import { LaunchTemplateDialog } from "./automations-launch-dialog";

// The dialog renders its real children and the real useTemplateActions
// mutation; only the HTTP seam and toast sink are mocked. That pins the whole
// launch contract end to end: form state -> mutation input -> wire payload
// (JSON vs multipart), which is exactly what a stubbed launchTemplate mock
// could silently get wrong.
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ toast: { error: vi.fn() } }));

const { api } = await import("@/lib/api");
const { toast } = await import("@/components/ui/toast");
const apiMock = vi.mocked(api);
const toastErrorMock = vi.mocked(toast.error);

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    id: "tpl_1",
    directory: "/repo",
    name: "Nightly Audit",
    description: null,
    prompt: null,
    agentType: "claude",
    model: null,
    useWorktree: false,
    baseBranch: null,
    branchName: null,
    fullAccess: false,
    callable: false,
    allowFiles: false,
    selfImprove: false,
    createdAt: "2026-07-15T12:00:00.000Z",
    updatedAt: "2026-07-15T12:00:00.000Z",
    ...overrides,
  };
}

function makeAgent(id: string): Agent {
  return {
    id,
    name: "launched",
    type: "claude",
    status: "running",
    placement: localAgentPlacement,
    cwd: "/repo",
    worktreePath: null,
    worktreeBranch: null,
    agentArgs: [],
    fullAccess: false,
    filesDir: null,
    model: null,
    createdAt: "2026-07-15T12:00:00.000Z",
    updatedAt: "2026-07-15T12:00:00.000Z",
  };
}

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return (
    <div data-testid="location" data-search={location.search}>
      {location.pathname}
    </div>
  );
}

async function renderDialog(
  template: Template,
  waitForCatalog = true,
  path = "/"
) {
  const onOpenChange = vi.fn();
  const client = new QueryClient();
  client.setQueryData(["projects"], [{ id: "pa" }, { id: "pb" }]);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <LaunchTemplateDialog
          template={template}
          open
          onOpenChange={onOpenChange}
          agentTypes={["claude", "codex", "opencode"]}
        />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
  if (!waitForCatalog) return { onOpenChange };
  // Most cases start with catalog data; loading interactions opt out.
  await waitFor(() => {
    const trigger = modelSelect();
    expect(trigger.disabled).toBe(false);
    expect(
      client
        .getQueriesData<{ catalog?: typeof MODEL_CATALOG }>({
          queryKey: ["agent-models", "launch-target"],
        })
        .some(([, data]) => data?.catalog !== undefined)
    ).toBe(true);
  });
  return { onOpenChange };
}

function agentTypeSelect(): HTMLButtonElement {
  return screen.getByRole("combobox", {
    name: /agent type/i,
  }) as HTMLButtonElement;
}

function modelSelect(): HTMLButtonElement {
  return screen.getByTestId("launch-template-model") as HTMLButtonElement;
}

async function pickModel(name: RegExp): Promise<void> {
  fireEvent.click(modelSelect());
  fireEvent.click(await screen.findByRole("option", { name }));
}

function launchButton(): HTMLButtonElement {
  // While pending the ActivityBars spinner (aria-label "Loading") joins the
  // accessible name, so match loosely enough to cover both states.
  return screen.getByRole("button", { name: /Launch/ }) as HTMLButtonElement;
}

// The dialog content is portaled to document.body; there is exactly one form.
function dialogForm(): HTMLFormElement {
  const form = document.querySelector("form");
  if (!form) throw new Error("launch dialog form not found");
  return form;
}

function file(name: string, type: string): File {
  // Fixed lastModified keeps startupFileKey stable so duplicate drops dedupe.
  return new File(["content"], name, { type, lastModified: 1 });
}

function dropFiles(target: Element, files: File[]): void {
  fireEvent.drop(target, { dataTransfer: { files, types: ["Files"] } });
}

const LAUNCH_PATH = "/api/v1/templates/tpl_1/launch";

// The dialog also fetches the model catalog, so call-count assertions have to
// look at launch calls specifically rather than the api mock as a whole.
function launchCalls(): unknown[][] {
  return apiMock.mock.calls.filter((call) => call[0] === LAUNCH_PATH);
}

function lastCallBody(): unknown {
  const call = launchCalls().at(-1);
  if (!call) throw new Error("launch was not called");
  const init = call[1] as { method: string; body: unknown };
  expect(init.method).toBe("POST");
  return init.body;
}

function lastJsonBody(): Record<string, unknown> {
  const body = lastCallBody();
  expect(typeof body).toBe("string");
  return JSON.parse(body as string) as Record<string, unknown>;
}

const effortFixture = (values: string[]) =>
  values.map((value) => ({
    value,
    name: value[0]!.toUpperCase() + value.slice(1),
  }));
const MODEL_CATALOG = {
  defaults: { claude: "opus", codex: "gpt-5.6-sol", opencode: "sample" },
  models: {
    claude: [
      {
        id: "opus",
        label: "Opus",
        effort: effortFixture(["low", "medium", "high", "xhigh", "max"]),
      },
      { id: "sonnet", label: "Sonnet" },
    ],
    opencode: [{ id: "sample", label: "Sample", effort: [] }],
    codex: [
      {
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        effort: effortFixture(["low", "medium", "high", "xhigh"]),
      },
    ],
  },
};

// Launch responses are queued per test; the catalog is always served so the
// mount-time fetch cannot swallow a queued launch result.
const launchQueue: Array<() => Promise<unknown>> = [];

function queueLaunch(responder: () => Promise<unknown>): void {
  launchQueue.push(responder);
}

function queueLaunchedAgent(id: string): void {
  queueLaunch(() => Promise.resolve({ agent: makeAgent(id) }));
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  apiMock.mockReset();
  launchQueue.length = 0;
  apiMock.mockImplementation(((path: string) => {
    if (path === "/api/v1/launch-targets")
      return Promise.resolve({
        targets: [
          {
            key: "fixture-target",
            dataUrl: "/fixture/data",
            location: { folders: true },
          },
        ],
      });
    if (path.startsWith("/api/v1/launch-targets/saved"))
      return Promise.resolve({ targetKey: "fixture-target" });
    if (path.startsWith("/fixture/data")) {
      const q = new URL(path, "http://fixture").searchParams;
      const type = q.get("agentType") as keyof typeof MODEL_CATALOG.models;
      const options = MODEL_CATALOG.models[type];
      return Promise.resolve({
        catalog: MODEL_CATALOG,
        effort: options?.find((m) => m.id === q.get("model"))?.effort,
      });
    }
    if (path === "/api/v1/agent-models") return Promise.resolve(MODEL_CATALOG);
    const responder = launchQueue.shift();
    if (!responder) throw new Error(`unexpected api call: ${path}`);
    return responder();
  }) as unknown as typeof api);
  toastErrorMock.mockReset();
  URL.createObjectURL = vi.fn(
    (input: File | Blob | MediaSource) =>
      `blob:${input instanceof File ? input.name : "blob"}`
  ) as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL;
  // cmdk scrolls the selected option into view and observes the list's size;
  // jsdom provides neither API.
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

describe("launch payload", () => {
  it("launches a no-arg template as JSON carrying the agent type and model", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate());

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    const body = lastJsonBody();
    expect(body).toEqual({ agentType: "claude", model: null, effort: null });
    expect("args" in body).toBe(false);
    expect("startupFiles" in body).toBe(false);
    expect("startupLinks" in body).toBe(false);
  });

  it("sends typed args keyed by lowercased name, omitting untouched ones", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(
      makeTemplate({ prompt: "Review {{D:Branch|required}} with {{D:Note}}" })
    );

    fireEvent.change(screen.getByLabelText(/Branch/), {
      target: { value: "main" },
    });
    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      args: { branch: "main" },
      agentType: "claude",
      model: null,
    });
  });

  it("prefills defaults and sends edited values and explicit clears", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(
      makeTemplate({
        prompt:
          "{{D:Branch|default=main}} {{D:Notes|default=Release notes|multiline}} {{D:Environment|multiline|required|options=dev,staging|default=staging}} {{D:Region|default=East|options=East,West}}",
      })
    );
    expect((screen.getByLabelText("Branch") as HTMLInputElement).value).toBe(
      "main"
    );
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe(
      "Release notes"
    );
    expect(
      screen.getByRole("combobox", { name: /Environment/ }).textContent
    ).toBe("staging");
    fireEvent.change(screen.getByLabelText("Branch"), {
      target: { value: "" },
    });
    fireEvent.change(screen.getByLabelText("Notes"), {
      target: { value: "Edited notes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Clear Region" }));
    expect(screen.getByRole("combobox", { name: "Region" }).textContent).toBe(
      "Choose Region"
    );
    fireEvent.click(launchButton());
    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      args: {
        branch: "",
        notes: "Edited notes",
        environment: "staging",
        region: "",
      },
      agentType: "claude",
      model: null,
    });
  });

  it("shows invalid configuration and blocks launch", async () => {
    await renderDialog(
      makeTemplate({ prompt: "{{D:Env|default=other|options=dev,prod}}" })
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "choose one of dev, prod"
    );
    expect(launchButton().disabled).toBe(true);
  });

  it("selecting a different agent type overrides the template default", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate());

    fireEvent.click(agentTypeSelect());
    const codex = await screen.findByRole("option", { name: /Codex/ });
    fireEvent.click(codex);
    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "codex",
      model: null,
    });
  });
});

describe("model override", () => {
  it("defaults to the template's saved model and sends it unchanged", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ model: "sonnet" }));

    expect(modelSelect().textContent).toContain("Sonnet");

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "claude",
      model: "sonnet",
    });
  });

  it("sends the picked model instead of the template's", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ model: "sonnet" }));

    await pickModel(/Opus/);
    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "claude",
      model: "opus",
    });
  });

  it("sends null when the saved model is cleared back to the CLI default", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ model: "sonnet" }));

    await pickModel(/^Use engine setting/);
    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "claude",
      model: null,
    });
  });

  it("drops a model that the newly selected agent type cannot run", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ model: "sonnet" }));

    fireEvent.click(agentTypeSelect());
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
    await waitFor(() =>
      expect(modelSelect().textContent).toContain("Use engine setting")
    );

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "codex",
      model: null,
    });
  });

  it("restores the template's model when switching back to its agent type", async () => {
    await renderDialog(makeTemplate({ model: "sonnet" }));

    fireEvent.click(agentTypeSelect());
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
    await waitFor(() =>
      expect(modelSelect().textContent).toContain("Use engine setting")
    );

    fireEvent.click(agentTypeSelect());
    fireEvent.click(await screen.findByRole("option", { name: /Claude/ }));
    await waitFor(() => expect(modelSelect().textContent).toContain("Sonnet"));
  });

  it("keeps each runtime's own pick across agent type round trips", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ model: "sonnet" }));

    await pickModel(/Opus/);

    fireEvent.click(agentTypeSelect());
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
    await waitFor(() =>
      expect(modelSelect().textContent).toContain("Use engine setting")
    );
    await pickModel(/GPT-5\.6/);

    // Returning to Claude must restore the explicit Opus pick, not the
    // template's saved Sonnet.
    fireEvent.click(agentTypeSelect());
    fireEvent.click(await screen.findByRole("option", { name: /Claude/ }));
    await waitFor(() => expect(modelSelect().textContent).toContain("Opus"));

    // ...and Codex must still remember its own pick too.
    fireEvent.click(agentTypeSelect());
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
    await waitFor(() =>
      expect(modelSelect().textContent).toContain("GPT-5.6 Sol")
    );

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "codex",
      model: "gpt-5.6-sol",
    });
  });
});

describe("arg gating", () => {
  it("disables launch until every required arg is non-blank", async () => {
    await renderDialog(makeTemplate({ prompt: "Do {{D:Task|required}}" }));

    expect(launchButton().disabled).toBe(true);

    // Whitespace must not satisfy a required arg.
    fireEvent.change(screen.getByLabelText(/Task/), {
      target: { value: "   " },
    });
    expect(launchButton().disabled).toBe(true);

    // Enter-key submission bypasses the disabled button, so the submit
    // handler must gate on filled args too. A broken gate only reaches the
    // api seam on a later microtask — flush before asserting.
    fireEvent.submit(dialogForm());
    await act(async () => {});
    expect(launchCalls()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText(/Task/), {
      target: { value: "ship it" },
    });
    expect(launchButton().disabled).toBe(false);
  });

  it("optional args do not block launching", async () => {
    await renderDialog(makeTemplate({ prompt: "Maybe {{D:Note}}" }));
    expect(launchButton().disabled).toBe(false);
  });
});

describe("launch outcome", () => {
  it("keeps the combined filter when launching into a selected project", async () => {
    queueLaunch(async () => ({
      agent: { ...makeAgent("agt_new"), projectId: "pb" },
    }));
    await renderDialog(
      makeTemplate({ projectId: "pb" }),
      true,
      "/automations?project=pa%2Cpb"
    );
    fireEvent.click(launchButton());
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/agents/agt_new")
    );
    expect(screen.getByTestId("location").dataset.search).toBe(
      "?project=pa%2Cpb"
    );
  });

  it("closes the dialog and navigates to the new agent on success", async () => {
    queueLaunchedAgent("agt_new");
    const { onOpenChange } = await renderDialog(makeTemplate());

    fireEvent.click(launchButton());

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/agents/agt_new")
    );
  });

  it("shows the failure in the dialog and stays open", async () => {
    queueLaunch(() => Promise.reject(new Error("boom")));
    const { onOpenChange } = await renderDialog(makeTemplate());

    fireEvent.click(launchButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t launch the template.");
    expect(alert.textContent).toContain("boom");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("location").textContent).toBe("/");
  });

  it("ignores resubmits while a launch is pending", async () => {
    let resolveLaunch!: (value: { agent: Agent }) => void;
    queueLaunch(
      () =>
        new Promise((resolve) => {
          resolveLaunch = resolve;
        })
    );
    const { onOpenChange } = await renderDialog(makeTemplate());

    fireEvent.click(launchButton());
    await waitFor(() => expect(launchButton().disabled).toBe(true));

    // A second submit while pending must not fire a duplicate launch. The
    // duplicate mutation would only reach the api seam asynchronously, so
    // settle everything before asserting the final call count.
    fireEvent.submit(dialogForm());

    resolveLaunch({ agent: makeAgent("agt_new") });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(launchCalls()).toHaveLength(1);
  });
});

describe("file attachments", () => {
  it("ignores drops when the template does not allow files", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ allowFiles: false }));

    expect(screen.queryByText("Add files or links")).toBeNull();
    dropFiles(dialogForm(), [file("shot.png", "image/png")]);
    expect(screen.queryByText("shot.png")).toBeNull();

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    // Still the plain JSON branch — nothing was attached.
    expect(lastJsonBody()).toEqual({
      effort: null,
      agentType: "claude",
      model: null,
    });
  });

  it("arms the drop zone only for file drags", async () => {
    await renderDialog(makeTemplate({ allowFiles: true }));

    // Positive control for the empty-state copy the files-gating tests
    // assert absent — if this copy drifts, those absence checks go vacuous.
    expect(screen.getByText("Add files or links")).toBeTruthy();

    fireEvent.dragOver(dialogForm(), {
      dataTransfer: { types: ["text/plain"], files: [] },
    });
    expect(screen.queryByText("Drop file to add")).toBeNull();

    fireEvent.dragOver(dialogForm(), {
      dataTransfer: { types: ["Files"], files: [] },
    });
    expect(screen.getByText("Drop file to add")).toBeTruthy();
  });

  it("sends dropped files, added links, and args as multipart form data", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(
      makeTemplate({
        allowFiles: true,
        model: "sonnet",
        prompt: "Ship {{D:Tag|required}}",
      })
    );
    fireEvent.change(screen.getByLabelText(/Tag/), {
      target: { value: "v1" },
    });

    const shot = file("shot.png", "image/png");
    const notes = file("notes.txt", "text/plain");
    dropFiles(dialogForm(), [shot, notes]);
    // Re-dropping the same file must not attach a duplicate.
    dropFiles(dialogForm(), [file("shot.png", "image/png")]);

    expect(screen.getByText("shot.png")).toBeTruthy();
    expect(screen.getByText("notes.txt")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Add context"));
    fireEvent.click(await screen.findByRole("button", { name: "Add link" }));
    fireEvent.change(screen.getByPlaceholderText("https://..."), {
      target: { value: "https://example.com/docs" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add link" }));
    expect(screen.getByText(/example\.com/)).toBeTruthy();

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    const body = lastCallBody();
    expect(body).toBeInstanceOf(FormData);
    const formData = body as FormData;
    expect(
      formData.getAll("startupFiles").map((f) => (f as File).name)
    ).toEqual(["shot.png", "notes.txt"]);
    expect(formData.get("startupLinks")).toBe(
      JSON.stringify(["https://example.com/docs"])
    );
    expect(formData.get("agentType")).toBe("claude");
    expect(formData.get("model")).toBe("sonnet");
    expect(formData.get("args")).toBe(JSON.stringify({ tag: "v1" }));
  });

  it("sends an empty model field when multipart launches use the CLI default", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ allowFiles: true }));

    dropFiles(dialogForm(), [file("shot.png", "image/png")]);
    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    const formData = lastCallBody() as FormData;
    // Absent would mean "keep the template's model"; empty means "default".
    expect(formData.get("model")).toBe("");
  });

  it("keeps a removed file out of the payload", async () => {
    queueLaunchedAgent("agt_new");
    await renderDialog(makeTemplate({ allowFiles: true }));

    dropFiles(dialogForm(), [
      file("shot.png", "image/png"),
      file("notes.txt", "text/plain"),
    ]);
    fireEvent.click(screen.getByLabelText("Remove shot.png"));
    expect(screen.queryByText("shot.png")).toBeNull();

    fireEvent.click(launchButton());

    await waitFor(() => expect(launchCalls()).toHaveLength(1));
    const body = lastCallBody();
    expect(body).toBeInstanceOf(FormData);
    expect(
      (body as FormData).getAll("startupFiles").map((f) => (f as File).name)
    ).toEqual(["notes.txt"]);
    // No links and no prompt args here — those fields must be absent, not
    // serialized empties.
    expect((body as FormData).get("startupLinks")).toBeNull();
    expect((body as FormData).get("args")).toBeNull();
  });
});

describe("layout", () => {
  // jsdom has no layout, so pin the structure that keeps the actions reachable
  // in a height-capped dialog: fields and Context scroll inside the body while
  // the header and Launch/Cancel stay outside it.
  it("scrolls fields and Context in the body and keeps actions outside it", async () => {
    await renderDialog(
      makeTemplate({
        description: "A long description. ".repeat(80),
        prompt: "Review {{D:Branch|required}} with {{D:Note}}",
        allowFiles: true,
      })
    );

    const form = screen.getByTestId("launch-template-form");
    const body = screen.getByTestId("launch-template-body");
    const actions = screen.getByTestId("launch-template-actions");
    const description = screen.getByTestId("launch-template-description");

    expect(form.className).toMatch(/\bmin-h-0\b/);
    expect(form.className).toMatch(/\bflex-col\b/);
    expect(body.className).toMatch(/\boverflow-y-auto\b/);
    expect(body.className).toMatch(/\bmin-h-0\b/);
    expect(actions.className).toMatch(/\bshrink-0\b/);
    expect(description.className).toMatch(/\boverflow-y-auto\b/);

    expect(body.contains(screen.getByLabelText(/Branch/))).toBe(true);
    expect(body.contains(screen.getByText("Context"))).toBe(true);
    expect(body.contains(launchButton())).toBe(false);
    expect(actions.contains(launchButton())).toBe(true);
    expect(
      actions.contains(screen.getByRole("button", { name: "Cancel" }))
    ).toBe(true);
    expect(body.contains(description)).toBe(false);
  });
});

it("sends the selected reasoning effort override", async () => {
  queueLaunchedAgent("agt_effort");
  await renderDialog(makeTemplate({ effort: "high" }));
  fireEvent.click(screen.getByTestId("launch-template-effort"));
  fireEvent.click(screen.getByRole("radio", { name: "Xhigh" }));
  fireEvent.click(launchButton());
  await waitFor(() =>
    expect(lastJsonBody()).toMatchObject({ effort: "xhigh" })
  );
});

it("uses CLI effort when switching away from the template runtime", async () => {
  queueLaunchedAgent("default_effort");
  await renderDialog(makeTemplate({ effort: "high" }));
  fireEvent.click(agentTypeSelect());
  fireEvent.click(await screen.findByRole("option", { name: /OpenCode/ }));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(launchButton());
  await waitFor(() =>
    expect(lastJsonBody()).toMatchObject({
      agentType: "opencode",
      effort: null,
    })
  );
});

it("allows a supported override to resolve inherited max effort for Codex", async () => {
  queueLaunchedAgent("agt_effort_codex");
  await renderDialog(makeTemplate({ effort: "max" }));
  fireEvent.click(agentTypeSelect());
  fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(launchButton().disabled).toBe(false);
  fireEvent.click(screen.getByTestId("launch-template-effort"));
  fireEvent.click(screen.getByRole("radio", { name: "Medium" }));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(launchButton());
  await waitFor(() =>
    expect(lastJsonBody()).toMatchObject({
      agentType: "codex",
      effort: "medium",
    })
  );
});

it("honors an explicit engine-setting clear when launching before the catalog arrives", async () => {
  const original = apiMock.getMockImplementation()!;
  apiMock.mockImplementation(((path: string, init?: RequestInit) =>
    path.startsWith("/fixture/data")
      ? new Promise(() => {})
      : original(path, init)) as typeof api);
  queueLaunchedAgent("agt_loading_clear");
  await renderDialog(makeTemplate({ model: "sonnet" }), false);
  await waitFor(() => expect(modelSelect().textContent).toBe("sonnet"));
  await pickModel(/^Use engine setting/);
  expect(modelSelect().textContent).toBe("Use engine setting");
  fireEvent.click(launchButton());
  await waitFor(() => expect(launchCalls()).toHaveLength(1));
  expect(lastJsonBody()).toEqual({
    effort: null,
    agentType: "claude",
    model: null,
  });
});
