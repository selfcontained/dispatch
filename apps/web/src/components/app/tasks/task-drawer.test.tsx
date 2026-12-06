// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  MemoryRouter,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { taskKeys, type TaskDetail } from "@/hooks/use-tasks";
import type { Agent } from "@/components/app/types";
import { SHEET_SETTLE_FALLBACK_MS } from "@/components/ui/sheet";
import { TaskDrawer } from "./task-drawer";
import { assigneeOptions } from "./task-utils";

// The "New agent…" launch dialog reads the enabled engines from the dashboard.
vi.mock("@/components/app/dashboard-context", () => ({
  useDashboardContext: () => ({
    enabledAgentTypes: ["claude"],
    agents: [],
    isMobile: false,
    setMobileLeftOpen: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-templates", () => ({
  useTemplates: () => ({ data: [] }),
}));
vi.mock("@/hooks/use-agent-model-catalog", () => ({
  useAgentModelCatalog: () => [],
}));

vi.mock("./task-conversation", () => ({
  TaskConversation: ({
    taskId,
    active,
  }: {
    taskId: string;
    active: boolean;
  }) => (
    <div data-testid="task-conversation" data-active={active}>
      {taskId}
    </div>
  ),
}));

const summary = vi.hoisted(() => ({ unread: 0 as number | undefined }));
vi.mock("@/hooks/use-chat-unread-summary", () => ({
  useTaskChatUnread: () => summary.unread,
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  summary.unread = 0;
});

it("offers the project's agents for assignment, running first", () => {
  const agent = (id: string, status: string, projectId = "p1") =>
    ({ id, name: id, status, projectId }) as unknown as Agent;
  const agents = [
    agent("b-stopped", "stopped"),
    agent("other-project", "running", "p2"),
    agent("c-running", "running"),
    agent("a-stopped", "stopped"),
    agent("current-elsewhere", "stopped", "p2"),
  ];
  expect(
    assigneeOptions(agents, "p1", "current-elsewhere").map((item) => item.id)
  ).toEqual(["c-running", "a-stopped", "b-stopped", "current-elsewhere"]);
});

const detail: TaskDetail = {
  id: "task-1",
  projectId: "project-1",
  columnId: "column-1",
  title: "Original title",
  body: "Original description",
  position: 0,
  assignedAgentId: null,
  launchTemplateId: null,
  launchAgentType: null,
  launchModel: null,
  links: [],
  createdBy: { kind: "user" },
  latestFailure: null,
  launching: null,
  archivedAt: null,
  completedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  agents: [],
  events: [],
  attachments: [],
  goals: [],
};

it("keeps an unsaved description open when cached task fields change", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(taskKeys.detail(detail.id), detail);
  const props = {
    id: detail.id,
    projectId: detail.projectId,
    columns: [
      {
        id: "column-1",
        projectId: "project-1",
        key: "ready",
        name: "Ready",
        position: 0,
        isDone: false,
        trigger: null,
        capacity: null,
        activeTaskCount: 1,
        createdAt: detail.createdAt,
        updatedAt: detail.updatedAt,
      },
    ],
    boardTasks: [detail],
    agents: [],
    close: vi.fn(),
    openTask: vi.fn(),
    moveTask: vi.fn(),
    isMobile: false,
  };
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <TaskDrawer {...props} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  act(() => {
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      launching: { templateId: "template", at: detail.createdAt },
    });
  });
  await waitFor(() =>
    expect(
      screen
        .getByRole("combobox", { name: "Assignee" })
        .hasAttribute("disabled")
    ).toBe(true)
  );
  expect(
    screen.getByText(
      "An agent is launching. Wait before starting or assigning another agent."
    )
  ).toBeTruthy();
  act(() => {
    client.setQueryData(taskKeys.detail(detail.id), detail);
  });
  await waitFor(() =>
    expect(
      screen
        .getByRole("combobox", { name: "Assignee" })
        .hasAttribute("disabled")
    ).toBe(false)
  );
  fireEvent.click(screen.getByRole("button", { name: "Original description" }));
  const textarea = screen.getByRole("textbox");
  fireEvent.change(textarea, { target: { value: "My unsaved draft" } });

  act(() => {
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      title: "Agent-renamed title",
      body: "New server body",
    });
  });

  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Agent-renamed title" })
    ).toBeTruthy()
  );
  expect(screen.getByRole("textbox")).toBe(textarea);
  expect(
    screen.getByTestId("task-conversation").getAttribute("data-active")
  ).toBe("false");
  expect((textarea as HTMLTextAreaElement).value).toBe("My unsaved draft");
});

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">
        {location.search}|{JSON.stringify(location.state)}
      </output>
      <button onClick={() => navigate("?task=task-2")}>Other task</button>
      <button onClick={() => navigate(-1)}>Back</button>
      <button onClick={() => navigate(1)}>Forward</button>
    </>
  );
}
function RoutedDrawer() {
  const [params] = useSearchParams();
  return (
    <TaskDrawer
      id={params.get("task") ?? detail.id}
      projectId={detail.projectId}
      columns={[]}
      boardTasks={[detail]}
      agents={[]}
      close={vi.fn()}
      openTask={vi.fn()}
      moveTask={vi.fn()}
      isMobile={false}
    />
  );
}
function renderTask(search = "?task=task-1") {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(taskKeys.detail(detail.id), detail);
  client.setQueryData(taskKeys.detail("task-2"), { ...detail, id: "task-2" });
  return {
    client,
    ...render(
      <MemoryRouter
        initialEntries={[
          "/before",
          { pathname: "/tasks", search, state: { taskModal: true } },
        ]}
        initialIndex={1}
      >
        <QueryClientProvider client={client}>
          <RoutedDrawer />
          <Where />
        </QueryClientProvider>
      </MemoryRouter>
    ),
  };
}
const selectTab = (name: string) =>
  fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${name}`) }));

it.each([
  ["?task=task-1", 0, "Details"],
  ["?task=task-1&block=b1", 0, "Conversation"],
  ["?task=task-1&thread=b1", 0, "Conversation"],
  ["?task=task-1", 3, "Details"],
  ["?task=task-1&pane=invalid", 3, "Details"],
  ["?task=task-1&pane=details&block=b1&thread=b1", 3, "Details"],
  ["?task=task-1&pane=invalid&block=b1", 0, "Conversation"],
  ["?task=task-1&pane=conversation", 0, "Conversation"],
  ["?task=task-1&pane=details", 3, "Details"],
])("resolves %s with %i unread to %s", (search, unread, tab) => {
  summary.unread = unread;
  renderTask(search);
  expect(
    screen
      .getByRole("radio", { name: new RegExp(`^${tab}`) })
      .getAttribute("data-state")
  ).toBe("on");
  expect(
    screen.getByTestId("task-conversation").getAttribute("data-active")
  ).toBe(String(tab === "Conversation"));
});

it("writes pane with replace and retains the modal opening state", () => {
  renderTask("?task=task-1&project=p1");
  selectTab("Conversation");
  expect(screen.getByTestId("where").textContent).toBe(
    '?task=task-1&project=p1&pane=conversation|{"taskModal":true}'
  );
  expect(screen.getByTestId("task-conversation")).toBeTruthy();
  selectTab("Details");
  expect(
    screen.getByTestId("task-conversation").getAttribute("data-active")
  ).toBe("false");
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByTestId("where").textContent).toBe("|null");
});

it("keeps Conversation selected when mark-read clears the badge", () => {
  summary.unread = 3;
  const { client } = renderTask("?task=task-1&pane=conversation");
  expect(screen.getByLabelText("3 unread posts")).toBeTruthy();
  summary.unread = 0;
  act(() =>
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      title: "Updated",
    })
  );
  return waitFor(() => {
    expect(screen.queryByLabelText("3 unread posts")).toBeNull();
    expect(
      screen
        .getByRole("radio", { name: "Conversation" })
        .getAttribute("data-state")
    ).toBe("on");
  });
});

it("keeps Details selected as late unread data arrives and changes", async () => {
  summary.unread = undefined;
  const { client } = renderTask();
  expect(
    screen.getByRole("radio", { name: "Details" }).getAttribute("data-state")
  ).toBe("on");
  summary.unread = 2;
  act(() =>
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      title: "Updated",
    })
  );
  await screen.findByLabelText("2 unread posts");
  await waitFor(() =>
    expect(
      screen.getByRole("radio", { name: "Details" }).getAttribute("data-state")
    ).toBe("on")
  );
  summary.unread = 4;
  act(() =>
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      title: "Updated again",
    })
  );
  await screen.findByLabelText("4 unread posts");
  await waitFor(() =>
    expect(
      screen.getByRole("radio", { name: "Details" }).getAttribute("data-state")
    ).toBe("on")
  );
});

it("resets to Details on task navigation and restores explicit panes with history", () => {
  summary.unread = 3;
  renderTask("?task=task-1&block=b1");
  selectTab("Conversation");
  fireEvent.click(screen.getByRole("button", { name: "Other task" }));
  expect(
    screen.getByRole("radio", { name: "Details" }).getAttribute("data-state")
  ).toBe("on");
  expect(screen.getByTestId("task-conversation").textContent).toBe("task-2");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(
    screen
      .getByRole("radio", { name: /^Conversation/ })
      .getAttribute("data-state")
  ).toBe("on");
  fireEvent.click(screen.getByRole("button", { name: "Forward" }));
  expect(
    screen.getByRole("radio", { name: "Details" }).getAttribute("data-state")
  ).toBe("on");
});

it("keeps Details when the reader interacts before the unread query arrives", async () => {
  summary.unread = undefined;
  const { client } = renderTask();
  fireEvent.pointerDown(screen.getByRole("radio", { name: "Details" }));
  summary.unread = 2;
  act(() =>
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      title: "Late summary",
    })
  );
  await waitFor(() =>
    expect(
      screen.getByRole("radio", { name: "Details" }).getAttribute("data-state")
    ).toBe("on")
  );
});

it("archives and restores from the drawer and shows archived status", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(taskKeys.detail(detail.id), detail);
  const fetchMock = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify({
          ...detail,
          archivedAt: url.endsWith("/restore") ? null : "2026-01-02T00:00:00Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <TaskDrawer
            id={detail.id}
            projectId={detail.projectId}
            columns={[]}
            boardTasks={[detail]}
            agents={[]}
            close={vi.fn()}
            openTask={vi.fn()}
            moveTask={vi.fn()}
            isMobile={false}
          />
        </QueryClientProvider>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/tasks/task-1/archive",
        expect.objectContaining({ method: "POST" })
      )
    );
    await screen.findByText("Archived — restore this task to move it.");
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/tasks/task-1/restore",
        expect.objectContaining({ method: "POST" })
      )
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("adds the decorative PR icon only to PR links in details", async () => {
  const { client } = renderTask("?task=task-1&pane=details");
  const url = "https://github.com/example/repo/pull/42";
  act(() => {
    client.setQueryData(taskKeys.detail(detail.id), {
      ...detail,
      links: [
        { kind: "pr", label: "PR #42", url },
        { kind: "url", label: "Docs", url: "https://example.com/docs" },
      ],
    });
  });
  const pr = await screen.findByRole("link", { name: "PR #42" });
  const docs = screen.getByRole("link", { name: "Docs" });
  expect(pr.getAttribute("href")).toBe(url);
  expect(pr.getAttribute("target")).toBe("_blank");
  expect(pr.getAttribute("rel")).toBe("noreferrer");
  const icon = pr.querySelector(".lucide-git-pull-request");
  expect(icon?.getAttribute("aria-hidden")).toBe("true");
  expect(docs.querySelector(".lucide-git-pull-request")).toBeNull();
  expect(docs.querySelector(".lucide-external-link")).toBeTruthy();
  expect(docs.getAttribute("href")).toBe("https://example.com/docs");
});

it("copies the full task ID with shared feedback without changing the pane or URL", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  try {
    renderTask("?task=task-1&pane=conversation");
    const before = screen.getByTestId("where").textContent;
    fireEvent.click(screen.getByRole("button", { name: "Copy task ID" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(writeText).toHaveBeenCalledWith(detail.id);
    expect(screen.getByTestId("where").textContent).toBe(before);
    expect(
      screen.getByTestId("task-conversation").getAttribute("data-active")
    ).toBe("true");
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("discards deletion confirmation on selection change and never closes the replacement task", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const second = { ...detail, id: "task-2", title: "Keep this task" };
  client.setQueryData(taskKeys.detail(detail.id), detail);
  client.setQueryData(taskKeys.detail(second.id), second);
  const close = vi.fn();
  let finish!: (response: Response) => void;
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    }
    return Promise.resolve(
      new Response(JSON.stringify(url.endsWith(second.id) ? second : detail), {
        status: 200,
      })
    );
  });
  vi.stubGlobal("fetch", fetch);
  const view = (id: string) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <TaskDrawer
          id={id}
          projectId={detail.projectId}
          columns={[]}
          boardTasks={[detail, second]}
          agents={[]}
          close={close}
          openTask={vi.fn()}
          moveTask={vi.fn()}
          isMobile={false}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  try {
    const { rerender } = render(view(detail.id));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByRole("alertdialog");
    rerender(view(second.id));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    rerender(view(detail.id));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete task" }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/v1/tasks/task-1",
        expect.objectContaining({ method: "DELETE" })
      )
    );
    rerender(view(second.id));
    await act(async () => finish(new Response(null, { status: 204 })));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: second.title })).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the shared sliding frame mounted across task open and close", async () => {
  const { TaskDrawerShell } = await import("./task-drawer");
  const view = render(
    <TaskDrawerShell open={false} isMobile={false} close={() => {}}>
      <span>Task content</span>
    </TaskDrawerShell>
  );
  const frame = screen.getByTestId("task-drawer-wrapper");
  const closedTransform = frame.style.transform;
  view.rerender(
    <TaskDrawerShell open isMobile={false} close={() => {}}>
      <span>Task content</span>
    </TaskDrawerShell>
  );
  expect(screen.getByTestId("task-drawer-wrapper")).toBe(frame);
  expect(frame.style.transform).not.toBe(closedTransform);
  view.rerender(
    <TaskDrawerShell open={false} isMobile={false} close={() => {}}>
      <span>Task content</span>
    </TaskDrawerShell>
  );
  expect(screen.getByTestId("task-drawer-wrapper")).toBe(frame);
  expect(frame.style.transform).toBe(closedTransform);
});

it("retains board task content inert through the closing slide", () => {
  vi.useFakeTimers();
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(taskKeys.detail(detail.id), detail);
  const props = {
    id: detail.id,
    projectId: detail.projectId,
    columns: [],
    boardTasks: [detail],
    agents: [],
    close: vi.fn(),
    openTask: vi.fn(),
    moveTask: vi.fn(),
    isMobile: false,
  };
  const tree = (open: boolean) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <TaskDrawer {...props} id={open ? detail.id : ""} open={open} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(tree(true));
  expect(
    screen.getByRole("button", { name: "Original description" })
  ).toBeTruthy();
  view.rerender(tree(false));
  const drawer = screen.getByTestId("task-drawer");
  expect(drawer.textContent).toContain("Original description");
  expect(drawer.hasAttribute("inert")).toBe(true);
  act(() => {
    vi.advanceTimersByTime(SHEET_SETTLE_FALLBACK_MS);
  });
  expect(drawer.textContent).not.toContain("Original description");
});

it("keeps Conversation selected when closing clears its URL pane", () => {
  vi.useFakeTimers();
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(taskKeys.detail(detail.id), detail);
  function Board() {
    const [params, setParams] = useSearchParams();
    return (
      <>
        <button onClick={() => setParams({})}>Clear route</button>
        <TaskDrawer
          id={params.get("task") ?? ""}
          open={params.has("task")}
          projectId={detail.projectId}
          columns={[]}
          boardTasks={[detail]}
          agents={[]}
          close={() => setParams({})}
          openTask={vi.fn()}
          moveTask={vi.fn()}
          isMobile={false}
        />
      </>
    );
  }
  render(
    <MemoryRouter initialEntries={[`/?task=${detail.id}&pane=conversation`]}>
      <QueryClientProvider client={client}>
        <Board />
      </QueryClientProvider>
    </MemoryRouter>
  );
  expect(
    screen
      .getByRole("radio", { name: "Conversation" })
      .getAttribute("data-state")
  ).toBe("on");
  fireEvent.click(screen.getByRole("button", { name: "Clear route" }));
  const conversation = screen.getByTestId("task-conversation");
  expect(
    conversation.closest('section[aria-label="Conversation"]')?.className
  ).not.toMatch(/(^| )hidden( |$)/);
  expect(conversation.getAttribute("data-active")).toBe("false");
  act(() => {
    vi.advanceTimersByTime(SHEET_SETTLE_FALLBACK_MS);
  });
  expect(screen.queryByTestId("task-conversation")).toBeNull();
});
