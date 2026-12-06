import { createPortal } from "react-dom";
// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { AssignedTaskRow } from "@/components/app/assigned-task-row";
import {
  SHEET_SETTLE_FALLBACK_MS,
  type SheetProps,
} from "@/components/ui/sheet";
import { TaskModal } from "./task-modal";

const task = {
  id: "tsk_1",
  projectId: "p1",
  title: "Build the board",
  columnId: "c1",
  assignedAgentId: "a2",
};
const otherTask = {
  ...task,
  id: "tsk_other",
  title: "Another task",
  assignedAgentId: "a3",
};
const failing = vi.hoisted(() => ({
  task: null as Error | null,
  board: null as Error | null,
  refetch: vi.fn(),
}));
vi.mock("@/hooks/use-tasks", () => ({
  useAssignedTasks: (agentId: string) => ({
    data: [agentId === "a3" ? otherTask : task],
  }),
  useTaskDetail: (id: string | null) => ({
    data: id && !failing.task ? task : undefined,
    error: id ? failing.task : null,
    refetch: failing.refetch,
  }),
  useTaskBoard: (projectId: string | null) => ({
    data:
      projectId && !failing.board
        ? {
            projectId,
            columns: [{ id: "c1", name: "Building" }],
            tasks: [
              { ...task, position: 0 },
              { ...otherTask, position: 0 },
            ],
          }
        : undefined,
    error: projectId ? failing.board : null,
    refetch: failing.refetch,
  }),
  useTaskActions: () => ({ update: { mutateAsync: vi.fn() } }),
}));
// The panel is the drawer's own; here only what the modal hands it matters.
vi.mock("./task-drawer", async () => ({
  // The real Sheet, without the board drawer's width and resize handle.
  TaskDrawerShell: await import("@/components/ui/sheet").then(
    ({ Sheet }) =>
      ({
        close,
        isMobile: _isMobile,
        ...sheet
      }: Omit<SheetProps, "onOpenChange"> & {
        close: () => void;
        isMobile: boolean;
      }) => (
        <Sheet
          {...sheet}
          modal={false}
          width={400}
          onOpenChange={(open) => {
            if (!open) close();
          }}
        />
      )
  ),
  TaskDetailPanel: ({
    id,
    close,
    headerAction,
    openTask,
  }: {
    id: string;
    close: () => void;
    headerAction: React.ReactNode;
    openTask: (id: string) => void;
  }) => (
    <div data-testid="task-panel">
      {id}
      {headerAction}
      <button onClick={close}>Close task</button>
      <button onClick={() => openTask("tsk_2")}>Next task</button>
      <Preview />
    </div>
  ),
}));
// Stands in for FileLightbox: it closes on Escape from a window listener,
// after Radix's document-capture listener has already seen the key.
function Preview() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);
  return open ? (
    createPortal(
      <div
        data-testid="file-lightbox"
        role="dialog"
        aria-modal="true"
        aria-label="File viewer"
      />,
      document.body
    )
  ) : (
    <button onClick={() => setOpen(true)}>Preview</button>
  );
}
vi.mock("@/components/app/chat/chat-pane", () => ({ ChatPane: () => null }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  failing.task = null;
  failing.board = null;
  failing.refetch.mockClear();
});

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>Back</button>
    </>
  );
}
const renderStream = (entry: string, includeOther = false) =>
  render(
    <MemoryRouter
      initialEntries={["/agents/a1?from=before", entry]}
      initialIndex={1}
    >
      <Routes>
        <Route
          path="/agents/:id"
          element={
            <>
              <div data-testid="stream">stream</div>
              <AssignedTaskRow agentId="a2" />
              {includeOther && <AssignedTaskRow agentId="a3" />}
              <TaskModal agents={[]} isMobile={false} />
              <Where />
            </>
          }
        />
        <Route path="/tasks" element={<Where />} />
      </Routes>
    </MemoryRouter>
  );
const where = () => screen.getByTestId("where").textContent;

it("opens the agent's task over the stream and closes back to it", () => {
  renderStream("/agents/a1?project=p1");
  const stream = screen.getByTestId("stream");
  fireEvent.click(
    screen.getByRole("button", { name: "Task: Build the board, Building" })
  );
  expect(where()).toBe("/agents/a1?project=p1&task=tsk_1&pane=details");
  const sheet = screen.getByRole("dialog", { name: "Build the board" });
  expect(sheet.textContent).toContain("tsk_1");
  // The stream stays mounted under the modal: its scroll is untouched.
  expect(screen.getByTestId("stream")).toBe(stream);
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(where()).toBe("/agents/a1?project=p1");
  expect(screen.getByTestId("stream")).toBe(stream);
});

it("pops the entry opening pushed, so Back doesn't reopen it", () => {
  renderStream("/agents/a1");
  fireEvent.click(screen.getByRole("button", { name: /^Task:/ }));
  fireEvent.click(screen.getByRole("button", { name: "Close task" }));
  expect(where()).toBe("/agents/a1");
  expect(screen.queryByRole("dialog")).toBeNull();
  // Back leaves the stream rather than landing on the closed modal's entry.
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(where()).toBe("/agents/a1?from=before");
});

it("opens from a deep link and closes in place", () => {
  renderStream("/agents/a1?task=tsk_1");
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close task" }));
  expect(where()).toBe("/agents/a1");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps a way out when the task fails to load", () => {
  failing.task = new Error("Task not found");
  renderStream("/agents/a1?task=tsk_gone");
  expect(screen.getByRole("alert").textContent).toContain("Task not found");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(failing.refetch).toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
  expect(where()).toBe("/agents/a1");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows the board's failure instead of loading forever, and closes", () => {
  failing.board = new Error("Board unavailable");
  renderStream("/agents/a1?task=tsk_1");
  expect(screen.getByRole("alert").textContent).toContain("Board unavailable");
  expect(screen.queryByText("Loading task…")).toBeNull();
  fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
  expect(where()).toBe("/agents/a1");
});

it("closes an attachment preview on Escape, not the task", () => {
  renderStream("/agents/a1?task=tsk_1");
  const panel = screen.getByTestId("task-panel");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  fireEvent.keyDown(screen.getByTestId("file-lightbox"), { key: "Escape" });
  expect(screen.queryByTestId("file-lightbox")).toBeNull();
  expect(where()).toBe("/agents/a1?task=tsk_1");
  expect(screen.getByTestId("task-panel")).toBe(panel);
  // With the preview gone, Escape closes the task again.
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(where()).toBe("/agents/a1");
});

it("selects Details when paging and preserves the modal closing history", () => {
  renderStream("/agents/a1");
  fireEvent.click(screen.getByRole("button", { name: /^Task:/ }));
  expect(where()).toContain("pane=details");
  fireEvent.click(screen.getByRole("button", { name: "Next task" }));
  expect(where()).toBe("/agents/a1?task=tsk_2&pane=details");
  fireEvent.click(screen.getByRole("button", { name: "Close task" }));
  expect(where()).toBe("/agents/a1");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(where()).toBe("/agents/a1?from=before");
});

it.each(["block=b1", "thread=t1", "block=b1&thread=t1"])(
  "selects Details on modal paging while preserving underlying %s and closing history",
  (target) => {
    const underlying = `/agents/a1?project=p1&${target}`;
    renderStream(underlying);
    fireEvent.click(screen.getByRole("button", { name: /^Task:/ }));
    const active = target.includes("thread=")
      ? "/agents/a1?project=p1"
      : underlying;
    expect(where()).toBe(`${active}&task=tsk_1&pane=details`);
    fireEvent.click(screen.getByRole("button", { name: "Next task" }));
    expect(where()).toBe(`${active}&task=tsk_2&pane=details`);
    fireEvent.click(screen.getByRole("button", { name: "Close task" }));
    expect(where()).toBe(underlying);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(where()).toBe("/agents/a1?from=before");
  }
);

it("clears pane on deep-linked modal close while preserving underlying targets", () => {
  renderStream("/agents/a1?block=b1&thread=t1&task=tsk_1&pane=conversation");
  fireEvent.click(screen.getByRole("button", { name: "Next task" }));
  expect(where()).toBe("/agents/a1?block=b1&thread=t1&task=tsk_2&pane=details");
  fireEvent.click(screen.getByRole("button", { name: "Close task" }));
  expect(where()).toBe("/agents/a1?block=b1&thread=t1");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(where()).toBe("/agents/a1?from=before");
});

it.each([false, true])(
  "closes after repeated sidebar selections (switch=%s)",
  (switchTask) => {
    renderStream("/agents/a1?project=p1", true);
    fireEvent.click(
      screen.getByRole("button", { name: "Task: Build the board, Building" })
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: switchTask
          ? "Task: Another task, Building"
          : "Task: Build the board, Building",
      })
    );
    expect(where()).toContain(switchTask ? "task=tsk_other" : "task=tsk_1");
    fireEvent.click(screen.getByRole("button", { name: "Close task" }));
    expect(where()).toBe("/agents/a1?project=p1");
    expect(screen.queryByRole("dialog")).toBeNull();
  }
);
it("preserves deep-link history when selecting another assigned task", () => {
  renderStream("/agents/a1?project=p1&task=tsk_1", true);
  fireEvent.click(
    screen.getByRole("button", { name: "Task: Another task, Building" })
  );
  fireEvent.click(screen.getByRole("button", { name: "Close task" }));
  expect(where()).toBe("/agents/a1?project=p1");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(where()).toBe("/agents/a1?from=before");
});

it("retains the actual task panel inert during close, while restoring focus immediately", () => {
  vi.useFakeTimers();
  renderStream("/agents/a1?project=p1");
  const row = screen.getByRole("button", { name: /^Task:/ });
  row.focus();
  fireEvent.click(row);
  const close = screen.getByRole("button", { name: "Close task" });
  close.focus();
  fireEvent.click(close);
  expect(document.activeElement).toBe(row);
  const panel = screen.getByTestId("task-panel");
  expect(panel.textContent).toContain("tsk_1");
  expect(panel.closest("[inert]")).not.toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => {
    vi.advanceTimersByTime(SHEET_SETTLE_FALLBACK_MS);
  });
  expect(screen.queryByTestId("task-panel")).toBeNull();
});
