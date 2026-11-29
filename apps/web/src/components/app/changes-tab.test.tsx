// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { MemoryRouter, useLocation, useNavigationType } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StreamFeedResponse } from "@dispatch/shared";

import type { Agent } from "@/components/app/types";
import type { DiffFindingsProps } from "@/components/app/diff-review-annotation-props";
import {
  blockEntry,
  findingBlock,
  launchBlock,
  reviewBlock,
} from "@/test-utils/blocks";
import type { DiffFile, FileDiffResponse } from "@/hooks/use-agent-diff";
import {
  diffFileTreeOpenAtom,
  diffHideTestFilesAtom,
  diffViewStateAtomFamily,
  diffViewTypeAtom,
  reviewDraftAtomFamily,
} from "@/lib/store";

import { ChangesTab } from "./changes-tab";

// ChangesTab is the orchestration layer between the diff query, the persisted
// per-agent view/review state, the file tree and the diff renderer. The
// renderer itself (UnifiedDiffView + useDiffWidgets) has its own suite, so it
// is replaced here by a stub that (a) records the props routed to it per file
// and (b) reproduces the one piece of react-diff-view DOM this file reaches
// into — the `data-change-key` cells the deep-link line scroll queries for.
// Everything else (DiffPane, FileDiffSection, FileTree, ReviewModeBar) mounts
// for real, because the wiring between them is what is under test.
const { diffViewProps } = vi.hoisted(() => ({
  diffViewProps: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@/lib/api", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api")>("@/lib/api")),
  api: vi.fn(),
}));

// The file sections and the file tree animate open/closed; strip the animation
// layer so collapsed subtrees mount and unmount synchronously in jsdom.
vi.mock("framer-motion", async (importOriginal) => {
  const { createFramerMotionMock } =
    await import("@/test-utils/framer-motion-mock");
  return createFramerMotionMock(importOriginal);
});

vi.mock("@/components/app/unified-diff-view", async () => {
  const React = await import("react");
  const { DiffEditorStateContext } =
    await import("@/components/app/diff-editor-state");
  const { computeNewLineNumber, getChangeKey, parseDiff } =
    await import("react-diff-view");

  return {
    UnifiedDiffView: (props: Record<string, unknown>) => {
      const filePath = props.filePath as string;
      diffViewProps.set(filePath, {
        ...props,
        editorBuffers: React.useContext(DiffEditorStateContext),
      });

      const drafts = (props.draftComments ?? []) as { id: string }[];
      const selection = props.lineSelection as {
        filePath: string;
        startLine: number;
      } | null;

      const changes = parseDiff(props.diffText as string, {
        nearbySequences: "zip",
      })[0]?.hunks.flatMap((hunk) => hunk.changes);

      return React.createElement(
        "div",
        {
          "data-testid": `diff-view:${filePath}`,
          "data-view-type": props.viewType,
          "data-diff-text": props.diffText,
          "data-review-mode": String(props.reviewMode ?? false),
          "data-comment-open": String(props.commentOpen),
          "data-drafts": drafts.map((d) => d.id).join(","),
          "data-selection": selection
            ? `${selection.filePath}:${selection.startLine}`
            : "",
        },
        React.createElement(
          "table",
          null,
          React.createElement(
            "tbody",
            null,
            (changes ?? []).map((change) => {
              const key = getChangeKey(change);
              return React.createElement(
                "tr",
                { key },
                React.createElement("td", {
                  "data-change-key": key,
                  "data-new-line": String(computeNewLineNumber(change)),
                })
              );
            })
          )
        )
      );
    },
  };
});

const { api } = await import("@/lib/api");
const apiMock = vi.mocked(api);

const AGENT_ID = "agent-1";
const OTHER_AGENT_ID = "agent-2";

// New-side line numbers this fixture produces:
//   1 `const a = 1;`    (normal)
//   - `const b = 2;`    (delete — no new-side line)
//   2 `const b = 3;`    (insert)
//   3 `const c = 4;`    (insert)
//   4 `console.log(a);` (normal)
const DIFF = `diff --git a/f b/f
index 1111111..2222222 100644
--- a/f
+++ b/f
@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 console.log(a);
`;

function diffFile(path: string, overrides: Partial<DiffFile> = {}): DiffFile {
  return {
    path,
    status: "modified",
    added: 2,
    deleted: 1,
    diff: DIFF,
    truncated: false,
    // The server classifies; this stands in for what it would send. Kept
    // deliberately crude so these tests exercise the tab's use of the flag,
    // not a second copy of the real rule.
    isTest: /\.(?:test|spec)\./.test(path),
    ...overrides,
  };
}

type ScrollCall = { element: Element; options: unknown };
let scrollCalls: ScrollCall[] = [];

function LocationProbe(): JSX.Element {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <div
      data-testid="location"
      data-search={location.search}
      data-nav-type={navigationType}
    />
  );
}

function renderTab(
  options: {
    files?: DiffFile[];
    fileDiff?: FileDiffResponse | Promise<FileDiffResponse>;
    route?: string;
    isMobile?: boolean;
    active?: boolean;
    /** Null while the route's agent waits for the agent list. */
    agentId?: string | null;
    store?: ReturnType<typeof createStore>;
    /** The diff request fails this many times before it answers. */
    diffFailures?: number;
    /** The agent's stream, where the reviews of its work are. */
    feed?: StreamFeedResponse;
  } = {}
) {
  const {
    files = [diffFile("src/app.ts")],
    fileDiff,
    route = "/",
    isMobile,
    active = true,
    store = createStore(),
    feed,
    diffFailures = 0,
    agentId: initialAgentId = AGENT_ID,
  } = options;
  let failuresLeft = diffFailures;

  apiMock.mockImplementation((async (path: string, init?: RequestInit) => {
    if (path === "/api/v1/agents") return { agents: [] };
    if (feed && path.startsWith(`/api/v1/streams/${AGENT_ID}/blocks?`)) {
      return feed;
    }
    if (feed && init?.method === "PATCH") {
      return { block: null };
    }
    if (path.includes("/workspace?"))
      return {
        kind: "svg",
        src: "data:image/svg+xml;base64,PHN2Zy8+",
        text: "<svg/>",
      };
    if (path.includes("/diff/file")) return await fileDiff;
    if (path.includes("/diff?")) {
      if (failuresLeft-- > 0) throw new Error("Failed to compute diff.");
      return { baseRef: "main", files };
    }
    throw new Error(`unexpected request: ${path}`);
  }) as typeof api);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onReviewPosted = vi.fn();

  const tree = (agentId: string | null, tabActive = active) => (
    <QueryClientProvider client={queryClient}>
      <Provider store={store}>
        <MemoryRouter initialEntries={[route]}>
          <LocationProbe />
          <ChangesTab
            agentId={agentId}
            agent={
              agentId
                ? ({ id: agentId, status: "running", cwd: "/work" } as Agent)
                : null
            }
            enabledAgentTypes={["claude"]}
            active={tabActive}
            isMobile={isMobile}
            onReviewPosted={onReviewPosted}
          />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>
  );

  const view = render(tree(initialAgentId));

  return {
    ...view,
    store,
    onReviewPosted,
    // The tab is reused across agents rather than remounted per agent, which
    // is what makes the pending-scroll handoff below worth pinning.
    switchAgent: (agentId: string) => view.rerender(tree(agentId)),
    setActive: (value: boolean) => view.rerender(tree(AGENT_ID, value)),
  };
}

/** Props most recently routed to the stub renderer for one file. */
function propsFor(filePath: string): Record<string, unknown> {
  const props = diffViewProps.get(filePath);
  if (!props) throw new Error(`no diff view rendered for ${filePath}`);
  return props;
}

function callDiffViewProp(
  filePath: string,
  name: string,
  ...args: unknown[]
): void {
  const handler = propsFor(filePath)[name] as (...a: unknown[]) => void;
  act(() => handler(...args));
}

async function waitForFile(path: string): Promise<void> {
  await screen.findByTestId(`diff-view:${path}`);
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  window.localStorage.clear();
  diffViewProps.clear();
  scrollCalls = [];

  // jsdom defines neither of these, so assigning is not spying and
  // vi.restoreAllMocks() would not undo it — both are removed by hand in
  // afterEach so no test in this file can observe a leftover from another.
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: function (this: Element, options: unknown) {
      scrollCalls.push({ element: this, options });
    },
  });
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    writable: true,
    value: {
      escape: (value: string) =>
        value.replace(/[^\w-]/g, (char) => `\\${char}`),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  apiMock.mockReset();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  Reflect.deleteProperty(globalThis, "CSS");
});

describe("ChangesTab", () => {
  it("evicts offscreen removed/discarded draft buffers before IDs are reused on a different line", async () => {
    const visibility = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private callback: IntersectionObserverCallback) {}
        observe(el: Element) {
          visibility.set(el, (visible) =>
            this.callback(
              [
                {
                  target: el,
                  isIntersecting: visible,
                } as IntersectionObserverEntry,
              ],
              {} as IntersectionObserver
            )
          );
        }
        disconnect() {}
      }
    );
    const { store } = renderTab();
    const section = await screen.findByTestId(
      "changes-file-section:src/app.ts"
    );
    await waitFor(() => expect(visibility.has(section)).toBe(true));
    act(() => visibility.get(section)!(true));
    await waitForFile("src/app.ts");
    callDiffViewProp("src/app.ts", "onStartReview");
    callDiffViewProp("src/app.ts", "onAddDraft", "src/app.ts", 2, 3, "first");
    const buffers = propsFor("src/app.ts").editorBuffers as Map<
      string,
      unknown
    >;
    buffers.set("new:2:3", "unsaved new comment");
    buffers.set("draft:draft-0:editing", true);
    buffers.set("draft:draft-0:text", "stale edit");
    act(() => visibility.get(section)!(false));
    expect(screen.queryByTestId("diff-view:src/app.ts")).toBeNull();
    callDiffViewProp("src/app.ts", "onRemoveDraft", "draft-0");
    expect(buffers.has("draft:draft-0:editing")).toBe(false);
    expect(buffers.has("draft:draft-0:text")).toBe(false);
    expect(buffers.get("new:2:3")).toBe("unsaved new comment");
    callDiffViewProp("src/app.ts", "onStartReview");
    callDiffViewProp("src/app.ts", "onAddDraft", "src/app.ts", 2, 3, "second");
    buffers.set("draft:draft-1:editing", true);
    buffers.set("draft:draft-1:text", "another stale edit");
    fireEvent.click(screen.getByRole("button", { name: "Cancel review" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Discard review" })
    );
    expect([...buffers.keys()]).toEqual(["new:2:3"]);
    callDiffViewProp("src/app.ts", "onStartReview");
    callDiffViewProp(
      "src/app.ts",
      "onAddDraft",
      "src/app.ts",
      4,
      4,
      "new review"
    );
    expect(store.get(reviewDraftAtomFamily(AGENT_ID)).drafts[0]).toMatchObject({
      id: "draft-0",
      startLine: 4,
    });
    act(() => visibility.get(section)!(true));
    await waitForFile("src/app.ts");
    expect(
      screen.getByTestId("diff-view:src/app.ts").getAttribute("data-drafts")
    ).toBe("draft-0");
    expect(buffers.has("draft:draft-0:text")).toBe(false);
  });

  it("restores the latest scroll after returning to a cached tab", async () => {
    const store = createStore();
    const view = renderTab({ store });
    await waitForFile("src/app.ts");
    const pane = screen.getByTestId("changes-diff-pane");
    pane.scrollTop = 432;
    fireEvent.scroll(pane);
    view.setActive(false);
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).scrollTop).toBe(432);
    view.setActive(true);
    await waitForFile("src/app.ts");
    expect(screen.getByTestId("changes-diff-pane").scrollTop).toBe(432);
  });

  it("unmounts offscreen contents and waits for the correct file's line to mount", async () => {
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private callback: IntersectionObserverCallback) {}
        observe(el: Element) {
          observers.set(el, this.callback);
        }
        disconnect() {}
      }
    );
    renderTab({
      files: [diffFile("src/app.ts"), diffFile("src/util.ts")],
      route: "/?file=src/util.ts&line=3",
    });
    const first = await screen.findByTestId("changes-file-section:src/app.ts");
    const target = screen.getByTestId("changes-file-section:src/util.ts");
    await waitFor(() => expect(observers.size).toBe(2));
    const intersect = (el: Element, visible: boolean) =>
      act(() =>
        observers.get(el)!(
          [
            {
              target: el,
              isIntersecting: visible,
            } as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver
        )
      );
    expect(screen.queryByTestId("diff-view:src/util.ts")).toBeNull();
    intersect(first, true);
    await waitForFile("src/app.ts");
    await waitFor(() =>
      expect(scrollCalls.some((call) => call.element === target)).toBe(true)
    );
    expect(scrollCalls.some((call) => call.element.tagName === "TR")).toBe(
      false
    );
    intersect(target, true);
    await waitForFile("src/util.ts");
    await waitFor(() =>
      expect(
        scrollCalls.some(
          (call) =>
            call.element.tagName === "TR" && target.contains(call.element)
        )
      ).toBe(true)
    );
    intersect(first, false);
    expect(screen.queryByTestId("diff-view:src/app.ts")).toBeNull();
    expect(first.isConnected).toBe(true);
  });

  it("fetches nothing while the tab is inactive", async () => {
    renderTab({ active: false });

    await act(async () => {});

    expect(apiMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("diff-view:src/app.ts")).toBeNull();
  });

  it("shows a loading placeholder until the first diff arrives", async () => {
    renderTab();

    expect(screen.getByText("Loading changes…")).toBeTruthy();

    await waitForFile("src/app.ts");
    expect(screen.queryByText("Loading changes…")).toBeNull();
  });

  it("shows a failed diff as an error, never as no changes, and retries", async () => {
    renderTab({ files: [], diffFailures: 1 });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t load changes.");
    expect(alert.textContent).toContain("Failed to compute diff.");
    expect(screen.queryByText("No changes yet")).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No changes yet")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows loading, never no changes, until the route's agent resolves", async () => {
    const { switchAgent } = renderTab({ files: [], agentId: null });

    expect(screen.getByText("Loading changes…")).toBeTruthy();
    expect(screen.queryByText("No changes yet")).toBeNull();

    switchAgent(AGENT_ID);
    expect(await screen.findByText("No changes yet")).toBeTruthy();
  });

  it("sorts files by path", async () => {
    renderTab({
      files: [diffFile("src/z.ts"), diffFile("src/a.ts")],
    });

    await waitForFile("src/a.ts");

    const rendered = screen
      .getAllByTestId(/^changes-file-section:/)
      .map((el) => el.getAttribute("data-testid"));
    expect(rendered).toEqual([
      "changes-file-section:src/a.ts",
      "changes-file-section:src/z.ts",
    ]);
  });

  it("hides test files unless a deep link targets one", async () => {
    const store = createStore();
    store.set(diffHideTestFilesAtom, true);
    const files = [diffFile("src/app.ts"), diffFile("src/app.test.ts")];

    const first = renderTab({ files, store });
    await waitForFile("src/app.ts");
    expect(screen.queryByTestId("diff-view:src/app.test.ts")).toBeNull();
    first.unmount();

    const store2 = createStore();
    store2.set(diffHideTestFilesAtom, true);
    renderTab({ files, store: store2, route: "/?file=src/app.test.ts" });
    await waitForFile("src/app.test.ts");
  });

  it("distinguishes an all-tests diff from an empty diff", async () => {
    const store = createStore();
    store.set(diffHideTestFilesAtom, true);

    const onlyTests = renderTab({
      files: [diffFile("src/app.test.ts")],
      store,
    });
    expect(await screen.findByText("No non-test changes")).toBeTruthy();
    onlyTests.unmount();

    const noneAtAll = renderTab({ files: [] });
    expect(await screen.findByText("No changes yet")).toBeTruthy();
    noneAtAll.unmount();

    // Hiding tests does not change the wording when there was nothing to hide.
    const emptyStore = createStore();
    emptyStore.set(diffHideTestFilesAtom, true);
    renderTab({ files: [], store: emptyStore });
    expect(await screen.findByText("No changes yet")).toBeTruthy();
  });

  it("follows a file deep link, expands the file and replaces the query string", async () => {
    const store = createStore();
    store.set(diffViewStateAtomFamily(AGENT_ID), {
      collapsedFiles: ["src/app.ts"],
      collapsedDirs: [],
      scrollTop: 0,
    });

    renderTab({ store, route: "/?file=src/app.ts" });
    await waitForFile("src/app.ts");

    const section = screen.getByTestId("changes-file-section:src/app.ts");
    await waitFor(() =>
      expect(
        scrollCalls.some(
          (call) =>
            call.element === section &&
            JSON.stringify(call.options) === JSON.stringify({ block: "start" })
        )
      ).toBe(true)
    );

    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).collapsedFiles).toEqual(
      []
    );

    const probe = screen.getByTestId("location");
    expect(probe.getAttribute("data-search")).toBe("");
    expect(probe.getAttribute("data-nav-type")).toBe("REPLACE");
  });

  it("scrolls a line deep link to the matching diff row", async () => {
    renderTab({ route: "/?file=src/app.ts&line=3" });
    await waitForFile("src/app.ts");

    const targetRow = screen
      .getByTestId("diff-view:src/app.ts")
      .querySelector('td[data-new-line="3"]')
      ?.closest("tr");
    expect(targetRow).toBeTruthy();

    await waitFor(() =>
      expect(
        scrollCalls.some(
          (call) =>
            call.element === targetRow &&
            JSON.stringify(call.options) === JSON.stringify({ block: "center" })
        )
      ).toBe(true)
    );
  });

  it("forces the unified view and closes the file tree on mobile", async () => {
    const mobileStore = createStore();
    mobileStore.set(diffViewTypeAtom, "split");

    const mobile = renderTab({
      store: mobileStore,
      isMobile: true,
      route: "/?file=src/app.ts",
    });
    await waitForFile("src/app.ts");
    expect(
      screen.getByTestId("diff-view:src/app.ts").getAttribute("data-view-type")
    ).toBe("unified");
    await waitFor(() =>
      expect(mobileStore.get(diffFileTreeOpenAtom)).toBe(false)
    );
    mobile.unmount();

    const desktopStore = createStore();
    desktopStore.set(diffViewTypeAtom, "split");
    renderTab({ store: desktopStore, route: "/?file=src/app.ts" });
    await waitForFile("src/app.ts");
    expect(
      screen.getByTestId("diff-view:src/app.ts").getAttribute("data-view-type")
    ).toBe("split");
    // Settle on the nav effect having run — it is what would close the tree.
    await waitFor(() =>
      expect(screen.getByTestId("location").getAttribute("data-search")).toBe(
        ""
      )
    );
    expect(desktopStore.get(diffFileTreeOpenAtom)).toBe(true);
  });

  it("routes a line selection to its own file only and closes the comment box", async () => {
    renderTab({ files: [diffFile("src/app.ts"), diffFile("src/util.ts")] });
    await waitForFile("src/util.ts");

    callDiffViewProp("src/app.ts", "onCommentOpen", true);
    expect(
      screen
        .getByTestId("diff-view:src/util.ts")
        .getAttribute("data-comment-open")
    ).toBe("false");

    callDiffViewProp("src/app.ts", "onLineSelection", {
      filePath: "src/app.ts",
      startLine: 2,
      endLine: 3,
    });

    expect(
      screen.getByTestId("diff-view:src/app.ts").getAttribute("data-selection")
    ).toBe("src/app.ts:2");
    expect(
      screen.getByTestId("diff-view:src/util.ts").getAttribute("data-selection")
    ).toBe("");
    expect(
      screen
        .getByTestId("diff-view:src/app.ts")
        .getAttribute("data-comment-open")
    ).toBe("false");
  });

  it("keeps review drafts per file and leaves review mode when the last one goes", async () => {
    const store = createStore();
    renderTab({
      files: [diffFile("src/app.ts"), diffFile("src/util.ts")],
      store,
    });
    await waitForFile("src/util.ts");

    expect(screen.queryByText("Review mode")).toBeNull();
    callDiffViewProp("src/app.ts", "onStartReview");
    expect(screen.getByText("Review mode")).toBeTruthy();
    expect(screen.getByText("0 comments")).toBeTruthy();

    callDiffViewProp("src/app.ts", "onAddDraft", "src/app.ts", 2, 3, "first");
    callDiffViewProp(
      "src/util.ts",
      "onAddDraft",
      "src/util.ts",
      1,
      1,
      "second"
    );

    expect(screen.getByText("2 comments")).toBeTruthy();
    expect(
      screen.getByTestId("diff-view:src/app.ts").getAttribute("data-drafts")
    ).toBe("draft-0");
    expect(
      screen.getByTestId("diff-view:src/util.ts").getAttribute("data-drafts")
    ).toBe("draft-1");

    callDiffViewProp("src/app.ts", "onUpdateDraft", "draft-0", "edited");
    expect(store.get(reviewDraftAtomFamily(AGENT_ID)).drafts).toEqual([
      {
        id: "draft-0",
        filePath: "src/app.ts",
        startLine: 2,
        endLine: 3,
        comment: "edited",
      },
      {
        id: "draft-1",
        filePath: "src/util.ts",
        startLine: 1,
        endLine: 1,
        comment: "second",
      },
    ]);
    expect(
      JSON.parse(
        window.localStorage.getItem(`dispatch:review-drafts:${AGENT_ID}`) ??
          "{}"
      ).drafts
    ).toHaveLength(2);

    callDiffViewProp("src/app.ts", "onRemoveDraft", "draft-0");
    expect(screen.getByText("1 comment")).toBeTruthy();

    callDiffViewProp("src/util.ts", "onRemoveDraft", "draft-1");
    expect(screen.queryByText("Review mode")).toBeNull();
    expect(store.get(reviewDraftAtomFamily(AGENT_ID)).reviewMode).toBe(false);
  });

  it("discards every draft when the review is cancelled", async () => {
    const store = createStore();
    renderTab({ store });
    await waitForFile("src/app.ts");

    callDiffViewProp("src/app.ts", "onStartReview");
    callDiffViewProp("src/app.ts", "onAddDraft", "src/app.ts", 2, 3, "first");
    expect(screen.getByText("1 comment")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel review" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Discard review" })
    );

    expect(screen.queryByText("Review mode")).toBeNull();
    expect(store.get(reviewDraftAtomFamily(AGENT_ID))).toEqual({
      reviewMode: false,
      drafts: [],
      nextId: 0,
    });
  });

  it("persists a collapsed file and a collapsed directory", async () => {
    const store = createStore();
    renderTab({
      files: [diffFile("src/app.ts"), diffFile("lib/util.ts")],
      store,
    });
    await waitForFile("src/app.ts");

    fireEvent.click(screen.getByRole("button", { name: /^src\/app\.ts/ }));
    expect(screen.queryByTestId("diff-view:src/app.ts")).toBeNull();
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).collapsedFiles).toEqual(
      ["src/app.ts"]
    );

    fireEvent.click(screen.getByRole("button", { name: /^src\/app\.ts/ }));
    expect(screen.getByTestId("diff-view:src/app.ts")).toBeTruthy();
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).collapsedFiles).toEqual(
      []
    );

    fireEvent.click(screen.getByTitle("src"));
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).collapsedDirs).toEqual([
      "src",
    ]);
  });

  it("persists the scroll position after the debounce and on unmount", async () => {
    const store = createStore();
    const view = renderTab({ store });
    await waitForFile("src/app.ts");

    vi.useFakeTimers();
    const pane = screen.getByTestId("changes-diff-pane");
    pane.scrollTop = 120;
    fireEvent.scroll(pane);

    act(() => void vi.advanceTimersByTime(299));
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).scrollTop).toBe(0);
    act(() => void vi.advanceTimersByTime(1));
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).scrollTop).toBe(120);

    // A scroll still inside the debounce window is flushed by the unmount.
    pane.scrollTop = 400;
    fireEvent.scroll(pane);
    act(() => void vi.advanceTimersByTime(100));
    view.unmount();
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).scrollTop).toBe(400);
  });

  it("never replays one agent's pending scroll onto the next", async () => {
    const store = createStore();
    store.set(diffViewStateAtomFamily(OTHER_AGENT_ID), {
      collapsedFiles: [],
      collapsedDirs: [],
      scrollTop: 42,
    });
    const view = renderTab({ store });
    await waitForFile("src/app.ts");

    vi.useFakeTimers();
    const pane = screen.getByTestId("changes-diff-pane");
    pane.scrollTop = 999;
    fireEvent.scroll(pane);
    act(() => void vi.advanceTimersByTime(100));

    // Switching agents inside the debounce window flushes the offset to the
    // agent it was measured on, and disarms the pending write for the next.
    act(() => view.switchAgent(OTHER_AGENT_ID));
    expect(store.get(diffViewStateAtomFamily(AGENT_ID)).scrollTop).toBe(999);

    act(() => void vi.advanceTimersByTime(1000));
    view.unmount();
    expect(store.get(diffViewStateAtomFamily(OTHER_AGENT_ID)).scrollTop).toBe(
      42
    );
  });

  it("restores the persisted scroll position once the diff arrives", async () => {
    const store = createStore();
    store.set(diffViewStateAtomFamily(AGENT_ID), {
      collapsedFiles: [],
      collapsedDirs: [],
      scrollTop: 250,
    });

    renderTab({ store });
    await waitForFile("src/app.ts");

    expect(screen.getByTestId("changes-diff-pane").scrollTop).toBe(250);
  });
});

describe("ChangesTab file diff content", () => {
  it("defers a truncated file until it is explicitly loaded", async () => {
    let resolveFileDiff: (value: FileDiffResponse) => void = () => {};
    const pending = new Promise<FileDiffResponse>((resolve) => {
      resolveFileDiff = resolve;
    });

    renderTab({
      files: [
        diffFile("src/large.ts", { diff: null, truncated: true, added: 900 }),
      ],
      fileDiff: pending,
    });

    expect(
      await screen.findByText("Large file (+900 −1) — diff truncated")
    ).toBeTruthy();
    expect(screen.queryByTestId("diff-view:src/large.ts")).toBeNull();
    expect(
      apiMock.mock.calls.some(([path]) => String(path).includes("/diff/file"))
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Load diff" }));
    expect(await screen.findByText("Loading the diff…")).toBeTruthy();

    const fileRequest = apiMock.mock.calls
      .map(([path]) => String(path))
      .find((path) => path.includes("/diff/file"));
    expect(fileRequest).toContain("path=src%2Flarge.ts");
    expect(fileRequest).toContain("force=true");

    resolveFileDiff({
      path: "src/large.ts",
      status: "modified",
      added: 900,
      deleted: 1,
      diff: DIFF,
    });

    const rendered = await screen.findByTestId("diff-view:src/large.ts");
    expect(rendered.getAttribute("data-diff-text")).toBe(DIFF);
  });

  it("explains a missing textual diff differently for deletions and binaries", async () => {
    renderTab({
      files: [
        diffFile("src/gone.ts", { status: "deleted", diff: null }),
        diffFile("logo.png", { diff: null }),
      ],
    });

    await screen.findByTestId("changes-file-section:src/gone.ts");
    expect(
      within(screen.getByTestId("changes-file-section:src/gone.ts")).getByText(
        "File deleted"
      )
    ).toBeTruthy();
    expect(
      within(screen.getByTestId("changes-file-section:logo.png")).getByText(
        "Binary file or no textual diff available"
      )
    ).toBeTruthy();
  });

  it("places each finding block with a path in its file, and resolves it by its own id", async () => {
    const reviewer = { kind: "agent", agentId: "agt_rev" } as const;
    const onCard = reviewBlock({
      id: "rv",
      author: reviewer,
      toAgentId: AGENT_ID,
      threadId: "card",
      replyTo: "card",
      findings: [
        findingBlock(
          "f1",
          {
            severity: "major",
            title: "Off by one",
            body: "",
            path: "src/app.ts",
            line: 3,
          },
          { author: reviewer }
        ),
        findingBlock(
          "f2",
          { severity: "nit", title: "No place", body: "" },
          { author: reviewer }
        ),
      ],
    });
    renderTab({
      route: "/?file=src%2Fapp.ts&thread=card&finding=f1",
      feed: {
        entries: [
          blockEntry(
            launchBlock({ id: "card", toAgentId: "agt_rev", blocks: [onCard] })
          ),
        ],
        hasMore: false,
        nextCursor: null,
        unreadCount: 0,
      },
    });
    await waitForFile("src/app.ts");
    await waitFor(() => expect(propsFor("src/app.ts").findings).toBeTruthy());
    const findings = propsFor("src/app.ts").findings as DiffFindingsProps;
    // Only the finding that names a place, keyed by its block's id.
    expect(
      findings.items.map((item) => [item.key, item.findingId, item.block.id])
    ).toEqual([["f1", "f1", "rv"]]);
    expect(findings.items[0]!.finding.title).toBe("Off by one");
    expect(findings.items[0]!.record?.status).toBe("open");
    // `?file=` with `?finding=` names the one to open in place.
    expect(findings.focusedKey).toBe("f1");

    act(() => findings.onSetState!("f1", { status: "fixed" }));
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith(
        `/api/v1/streams/${AGENT_ID}/blocks/f1/state`,
        {
          method: "PATCH",
          body: JSON.stringify({ state: { status: "fixed" } }),
        }
      )
    );
  });
});

it("offers SVG previews only for added and modified files, leaving deletions as diffs", async () => {
  renderTab({
    files: [
      diffFile("added.svg", { status: "added" }),
      diffFile("modified.svg"),
      diffFile("deleted.svg", { status: "deleted" }),
      diffFile("regular.ts"),
    ],
  });
  await screen.findByTestId("changes-file-section:added.svg");
  expect(
    within(screen.getByTestId("changes-file-section:added.svg"))
      .getByRole("radio", { name: "Diff" })
      .getAttribute("aria-checked")
  ).toBe("true");
  expect(
    within(screen.getByTestId("changes-file-section:modified.svg")).getByRole(
      "radio",
      { name: "Preview" }
    )
  ).toBeTruthy();
  expect(
    within(screen.getByTestId("changes-file-section:deleted.svg")).queryByRole(
      "radiogroup"
    )
  ).toBeNull();
  expect(
    within(screen.getByTestId("changes-file-section:regular.ts")).queryByRole(
      "radiogroup"
    )
  ).toBeNull();
});

it("keeps SVG Preview through viewport exit/reentry and collapse/reopen", async () => {
  const observers = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(el: Element) {
        observers.set(el, this.callback);
      }
      disconnect() {}
    }
  );
  renderTab({ files: [diffFile("viewbox.svg")] });
  const section = await screen.findByTestId("changes-file-section:viewbox.svg");
  await waitFor(() => expect(observers.has(section)).toBe(true));
  const intersect = (visible: boolean) =>
    act(() =>
      observers.get(section)!(
        [
          {
            target: section,
            time: 0,
            rootBounds: null,
            boundingClientRect: section.getBoundingClientRect(),
            intersectionRect: section.getBoundingClientRect(),
            intersectionRatio: visible ? 1 : 0,
            isIntersecting: visible,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      )
    );
  intersect(true);
  fireEvent.click(within(section).getByRole("radio", { name: "Preview" }));
  await within(section).findByRole("img");
  intersect(false);
  expect(within(section).queryByRole("radiogroup")).toBeNull();
  intersect(true);
  expect(
    within(section)
      .getByRole("radio", { name: "Preview" })
      .getAttribute("aria-checked")
  ).toBe("true");
  const collapse = within(section).getByRole("button", {
    name: /^viewbox\.svg\+/,
  });
  fireEvent.click(collapse);
  expect(within(section).queryByRole("radiogroup")).toBeNull();
  fireEvent.click(collapse);
  expect(
    within(section)
      .getByRole("radio", { name: "Preview" })
      .getAttribute("aria-checked")
  ).toBe("true");
  await within(section).findByRole("img");
});

it.each([false, true])(
  "keeps review and settings together (mobile=%s)",
  async (isMobile) => {
    const { store } = renderTab({ isMobile });
    await waitForFile("src/app.ts");
    const toolbar = within(screen.getByTestId("changes-toolbar"));
    expect(
      toolbar
        .getAllByRole("button")
        .map(
          (button) => button.textContent || button.getAttribute("aria-label")
        )
    ).toEqual(["Start review", "Diff settings"]);
    fireEvent.click(toolbar.getByRole("button", { name: "Diff settings" }));
    expect(
      screen.getByRole("radio", { name: "Split" }).hasAttribute("disabled")
    ).toBe(isMobile);
    fireEvent.click(toolbar.getByRole("button", { name: "Diff settings" }));
    fireEvent.click(toolbar.getByRole("button", { name: "Start review" }));
    expect(store.get(reviewDraftAtomFamily(AGENT_ID)).reviewMode).toBe(true);
  }
);

it.each([false, true])(
  "preserves review drafts while changing diff settings (mobile=%s)",
  async (isMobile) => {
    const { store } = renderTab({ isMobile });
    await waitForFile("src/app.ts");
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    callDiffViewProp(
      "src/app.ts",
      "onAddDraft",
      "src/app.ts",
      3,
      3,
      "Keep this draft"
    );
    const before = store.get(reviewDraftAtomFamily(AGENT_ID));
    expect(before.drafts).toHaveLength(1);
    expect(
      within(screen.getByTestId("review-mode-bar"))
        .getAllByRole("button")
        .map(
          (button) => button.getAttribute("aria-label") ?? button.textContent
        )
    ).toEqual(["Cancel review", "Post review", "Diff settings"]);
    expect(
      screen.getByRole("button", { name: "Cancel review" }).textContent
    ).toBe("Cancel");
    fireEvent.click(screen.getByRole("button", { name: "Diff settings" }));
    expect(
      screen.getByRole("radio", { name: "Split" }).hasAttribute("disabled")
    ).toBe(isMobile);
    fireEvent.click(screen.getByTestId("changes-hide-test-files"));
    expect(store.get(diffHideTestFilesAtom)).toBe(true);
    expect(store.get(reviewDraftAtomFamily(AGENT_ID))).toEqual(before);
  }
);
