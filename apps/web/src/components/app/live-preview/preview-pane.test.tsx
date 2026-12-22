// @vitest-environment jsdom
import {
  QueryClient,
  QueryClientProvider,
  notifyManager,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PreviewMetadata, PreviewSessionResponse } from "@dispatch/shared";
import { AttachmentList } from "../chat/chat-attachment-views";
import { api } from "@/lib/api";
import {
  applyPreviewClosed,
  broadcastPreviewEvent,
} from "@/hooks/use-previews";
import { feedbackText } from "./feedback";
import { openPreviewWindow, windowPreview } from "./window";
import { PREVIEW_LOAD_TIMEOUT_MS, PreviewPane } from "./preview-pane";
import { connectInspector, readInspection } from "./inspect";
import * as inspector from "./inspect";
import * as screenshots from "./screenshot";
import {
  OpenPreview,
  isLoopbackHost,
  isMixedContentUrl,
  previewUrl,
} from "./target";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: vi.fn(),
}));

const PREVIEW_ID = "prv_fixture0001";
const OPEN_URL = `/api/v1/previews/${PREVIEW_ID}/open`;
// The proxy's ephemeral listener: never part of links or feedback.
const FRAME_ORIGIN = "http://127.0.0.1:41234";
const FRAME_URL = `${FRAME_ORIGIN}/shop?token=private&view=list`;
const target = { agentId: "child", previewId: PREVIEW_ID, title: "Shop" };

function metadata(over: Partial<PreviewMetadata> = {}): PreviewMetadata {
  return {
    id: PREVIEW_ID,
    agentId: "child",
    runnerId: "rnr_fixture",
    runnerLabel: "devbox",
    title: "Shop",
    port: 3000,
    path: "/shop?token=private&view=list",
    status: "open",
    openUrl: OPEN_URL,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    closedAt: null,
    ...over,
  };
}
const readySession = (
  over: Partial<Extract<PreviewSessionResponse, { status: "ready" }>> = {}
): PreviewSessionResponse => ({
  status: "ready",
  frameUrl: FRAME_URL,
  frameOrigin: FRAME_ORIGIN,
  preview: metadata(),
  ...over,
});

let sessions: (PreviewSessionResponse | Error)[];
let batch: Record<string, PreviewMetadata>;
/** Everything that is not a preview read: uploads and posts. */
const feedbackApi = vi.fn();
const sessionCalls = () =>
  vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/session"));
const batchCalls = () =>
  vi
    .mocked(api)
    .mock.calls.filter(([path]) => path.startsWith("/api/v1/previews?ids="));

const button = (name: string | RegExp) => screen.getByRole("button", { name });

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  sessions = [readySession()];
  batch = { [PREVIEW_ID]: metadata() };
  feedbackApi.mockReset();
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (path: string, init) => {
    if (path.endsWith("/session")) {
      const next = sessions.length > 1 ? sessions.shift()! : sessions[0]!;
      if (next instanceof Error) throw next;
      return next;
    }
    if (path.startsWith("/api/v1/previews?ids=")) return { previews: batch };
    return feedbackApi(path, init);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPane(
  props: Partial<Parameters<typeof PreviewPane>[0]> = {},
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
) {
  const view = (running = true) => (
    <QueryClientProvider client={client}>
      <PreviewPane
        target={target}
        agentName="Child"
        running={running}
        onClose={vi.fn()}
        viewControl={null}
        {...props}
      />
    </QueryClientProvider>
  );
  const result = render(view());
  return {
    ...result,
    client,
    rerunning: (running: boolean) => result.rerender(view(running)),
  };
}

it("copies and links to the stable open route separately from opening its author's preview", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const open = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OpenPreview.Provider value={open}>
        <AttachmentList
          block={{
            author: { kind: "agent", agentId: "child" },
            toAgentId: "parent",
            attachments: [
              {
                type: "preview",
                previewId: PREVIEW_ID,
                port: 3000,
                path: "/",
                runnerLabel: null,
                openUrl: OPEN_URL,
                url: OPEN_URL,
                title: "Shop",
              },
            ],
          }}
          ctx={{ agentId: "parent", onOpenFile: vi.fn() }}
        />
      </OpenPreview.Provider>
    </QueryClientProvider>
  );
  const card = screen.getByRole("group", { name: "Shop" });
  expect(
    Array.from(card.querySelectorAll("button, a"), (element) =>
      element.getAttribute("aria-label")
    )
  ).toEqual(["Preview here · Shop", "Open site in a new tab", "Copy link"]);
  fireEvent.click(button("Copy link"));
  await screen.findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledWith(
    new URL(OPEN_URL, location.origin).href
  );
  const link = screen.getByRole("link");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.getAttribute("href")).toBe(OPEN_URL);
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(button("Preview here · Shop"));
  expect(open).toHaveBeenCalledWith(target);
  // Cards read metadata without waking the preview.
  await waitFor(() => expect(batchCalls()).toHaveLength(1));
  expect(batchCalls()[0]![0]).toBe(`/api/v1/previews?ids=${PREVIEW_ID}`);
  expect(sessionCalls()).toHaveLength(0);
});

it("mutes a card whose preview closed and never opens a dead pane", async () => {
  batch = { [PREVIEW_ID]: metadata({ status: "closed" }) };
  const open = vi.fn();
  const attachment = {
    type: "preview" as const,
    previewId: PREVIEW_ID,
    port: 3000,
    path: "/",
    runnerLabel: null,
    openUrl: OPEN_URL,
    url: OPEN_URL,
    title: "Shop",
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OpenPreview.Provider value={open}>
        <AttachmentList
          block={{
            author: { kind: "agent", agentId: "child" },
            toAgentId: null,
            attachments: [attachment],
          }}
          ctx={{ agentId: "child", onOpenFile: vi.fn() }}
        />
      </OpenPreview.Provider>
    </QueryClientProvider>
  );
  const card = screen.getByRole("group", { name: "Shop" });
  await waitFor(() =>
    expect(card.getAttribute("data-preview-status")).toBe("closed")
  );
  screen.getByText("Closed");
  expect(card.querySelectorAll("button, a")).toHaveLength(0);
  expect(open).not.toHaveBeenCalled();
});

it("renders a legacy URL-only preview as a plain external link", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OpenPreview.Provider value={vi.fn()}>
        <AttachmentList
          block={{
            author: { kind: "agent", agentId: "child" },
            toAgentId: null,
            attachments: [
              {
                type: "preview",
                url: "https://staging.example.test/",
                title: "Staging",
              } as never,
            ],
          }}
          ctx={{ agentId: "child", onOpenFile: vi.fn() }}
        />
      </OpenPreview.Provider>
    </QueryClientProvider>
  );
  expect(screen.queryByRole("group", { name: "Staging" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Preview here/ })).toBeNull();
  screen.getByTestId("chat-attachment-link");
  expect(screen.getByRole("link").getAttribute("href")).toBe(
    "https://staging.example.test/"
  );
  expect(api).not.toHaveBeenCalled();
});

it("rejects unsafe targets and accepts only bounded context for the preview origin", () => {
  for (const value of [
    "//site",
    "/\\site",
    "javascript:alert(0)",
    "data:text/html,test",
    "https://user:pass@example.test",
  ])
    expect(previewUrl(value)).toBeNull();
  const raw = {
    url: "https://shop.test/cart?token=secret&order=1",
    scroll: { x: 0, y: 5 },
    rect: { x: 1, y: 2, width: 3, height: 4 },
    element: {
      tagName: "button",
      selector: "#pay",
      xpath: "//button",
      role: null,
      accessibleName: null,
      text: "a".repeat(500),
      outerHTML: "<input value='private'>",
    },
    to: "attacker",
  };
  expect(readInspection(raw, "https://other.test")).toBeNull();
  const result = readInspection(raw, "https://shop.test");
  expect(result?.element?.text).toHaveLength(240);
  expect(result?.url).toContain("order=1");
  expect(JSON.stringify(result)).not.toMatch(/secret|private|attacker/);
});

it("keeps the shadow host in both locators when picking in an iframe", async () => {
  const { container } = render(<iframe src="/shop" />);
  const frame = container.querySelector("iframe")!;
  const doc = frame.contentDocument!;
  const host = doc.createElement("div");
  host.setAttribute("data-testid", "shipping");
  doc.append(host);
  const root = host.attachShadow({ mode: "open" });
  expect(root).not.toBeInstanceOf(ShadowRoot);
  const save = doc.createElement("button");
  save.setAttribute("data-testid", "save");
  root.append(save);
  // jsdom gives the iframe its own realm but has no layout or hit testing.
  doc.elementFromPoint = () => host;
  root.elementFromPoint = () => save;
  save.getBoundingClientRect = () => new DOMRect(5, 5, 80, 30);

  const inspector = connectInspector(frame, location.origin, vi.fn());
  const result = await inspector.pick({ x: 10, y: 10 }, true);
  inspector.close();
  expect(result?.element).toMatchObject({
    selector: "[data-testid='shipping'] >>> [data-testid='save']",
    xpath: "//*[@data-testid='shipping'] >>> //*[@data-testid='save']",
  });
});

async function setup(sameOrigin = false) {
  // jsdom exposes contentDocument even on a cross-origin frame. Use a real
  // same-origin URL in the cases that rely on observing the frame's document.
  if (sameOrigin)
    sessions = [
      readySession({
        frameUrl: new URL("/shop", location.origin).href,
        frameOrigin: location.origin,
      }),
    ];
  const pane = renderPane();
  const frame = (await screen.findByTitle(
    "Live preview of Shop"
  )) as HTMLIFrameElement;
  expect(button("Markup").hasAttribute("disabled")).toBe(true);
  fireEvent.load(frame);
  fireEvent.click(button("Markup"));
  const layer = button(/Mark preview/);
  return { frame, layer, stop: () => pane.rerunning(false) };
}

async function add(layer: HTMLElement, text: string) {
  Object.defineProperties(layer, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  fireEvent.keyDown(layer, { key: "Enter" });
  const input = await screen.findByRole("textbox", { name: "Note" });
  expect(button("Save note").hasAttribute("disabled")).toBe(true);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(button("Save note"));
}

it("shows the feedback bar only while marking up or holding notes", async () => {
  renderPane();
  const frame = await screen.findByTitle("Live preview of Shop");
  fireEvent.load(frame);
  const bar = () => document.querySelector("footer") as HTMLElement;
  expect(bar().classList.contains("hidden")).toBe(true);
  // Status lives in the address pill; the bar isn't needed for it.
  screen.getByText("Live:");
  fireEvent.click(button("Markup"));
  expect(bar().classList.contains("hidden")).toBe(false);
  screen.getByText("Pin a point or drag a box");
  fireEvent.click(button("Markup"));
  expect(bar().classList.contains("hidden")).toBe(true);
});

it("keeps a live crop with the note until removed, without recapturing it", async () => {
  const capture = vi.fn();
  vi.spyOn(inspector, "connectInspector").mockReturnValue({
    canCapture: true,
    pick: vi.fn().mockResolvedValue(null),
    capture,
    close: vi.fn(),
  });
  const crop = vi
    .spyOn(screenshots, "captureSelection")
    .mockResolvedValue(new Blob(["crop"], { type: "image/png" }));
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = () => "blob:crop";
      static revokeObjectURL = revoke;
    }
  );
  const { frame, layer } = await setup();
  await add(layer, "This spot");
  expect(crop).toHaveBeenCalledWith(
    capture,
    { width: 400, height: 300 },
    { x: 200, y: 150, width: 0, height: 0 }
  );
  expect(feedbackApi).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledWith("blob:crop");
  fireEvent.click(button("Markup"));
  expect(screen.getByTitle("Live preview of Shop")).toBe(frame);
  fireEvent.click(button("Review 1 note"));
  fireEvent.click(await screen.findByText("This spot"));
  await screen.findByAltText("Screenshot for note 1");
  fireEvent.click(button("Remove screenshot"));
  fireEvent.click(button("Save note"));
  expect(crop).toHaveBeenCalledOnce();
  feedbackApi
    .mockResolvedValueOnce({ file: { id: 1 } })
    .mockResolvedValueOnce({ delivered: true });
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Feedback posted");
  expect(feedbackApi).toHaveBeenCalledTimes(2);
  expect(
    JSON.parse(feedbackApi.mock.calls[1][1].body).attachments
  ).toHaveLength(1);
});

it("keeps selected element details when rendering fails", async () => {
  const capture = vi.fn().mockRejectedValue(new Error("unsupported CSS"));
  vi.spyOn(inspector, "connectInspector").mockReturnValue({
    canCapture: true,
    pick: vi.fn().mockResolvedValue({
      url: "/",
      scroll: { x: 0, y: 0 },
      rect: { x: 10, y: 10, width: 380, height: 280 },
      element: { accessibleName: "Place order" },
    }),
    capture,
    close: vi.fn(),
  });
  const { layer } = await setup();
  Object.defineProperties(layer, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  fireEvent.keyDown(layer, { key: "Enter" });
  await screen.findByText("Capture failed");
  screen.getByText("Place order");
  expect(capture).toHaveBeenCalledWith({
    viewport: { width: 400, height: 300 },
    rect: { x: 20, y: 40, width: 360, height: 220 },
  });
  expect(feedbackApi).not.toHaveBeenCalled();
});

it("says the page blocked capture when the helper never connected", async () => {
  const capture = vi.fn();
  vi.spyOn(inspector, "connectInspector").mockReturnValue({
    canCapture: false,
    pick: vi.fn().mockResolvedValue(null),
    capture,
    close: vi.fn(),
  });
  const { layer } = await setup();
  Object.defineProperties(layer, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  fireEvent.keyDown(layer, { key: "Enter" });
  await screen.findByText("Page blocked capture");
  expect(screen.queryByText("Screenshot unavailable")).toBeNull();
  expect(capture).not.toHaveBeenCalled();
});

it("keeps the frame mounted, edits and deletes a note and disables sending to a stopped agent", async () => {
  const { frame, layer, stop } = await setup(true);
  await add(layer, "First");
  expect(screen.queryByText("Child")).toBeNull();
  expect(screen.queryByText("Agent stopped")).toBeNull();
  fireEvent.click(button("Markup"));
  expect(screen.queryByRole("button", { name: /Mark preview/ })).toBeNull();
  expect(screen.getByTitle("Live preview of Shop")).toBe(frame);
  fireEvent.click(button("Markup"));
  fireEvent.click(button("Edit note 1"));
  fireEvent.change(screen.getByDisplayValue("First"), {
    target: { value: "Changed" },
  });
  fireEvent.click(button("Save note"));
  stop();
  screen.getByText("Agent stopped");
  expect(button("Send feedback to Child").hasAttribute("disabled")).toBe(true);
  fireEvent.click(button("Edit note 1"));
  screen.getByDisplayValue("Changed");
  fireEvent.click(button("Delete note"));
  expect(screen.queryByRole("button", { name: "Edit note 1" })).toBeNull();
  expect(feedbackApi).not.toHaveBeenCalled();
});

it("retires markers after a keyboard scroll inside the frame and keeps the note editable", async () => {
  const { frame, layer } = await setup(true);
  const doc = frame.contentDocument!;
  const scroller = doc.createElement("main");
  doc.append(scroller);
  await add(layer, "Check the totals");
  expect(document.activeElement).toBe(button("Markup"));
  button("Edit note 1");
  fireEvent.keyDown(layer, { key: "Escape" });
  fireEvent.keyDown(scroller, { key: "PageDown" });
  fireEvent.scroll(scroller, { bubbles: false });
  fireEvent.click(button("Markup"));
  expect(screen.queryByRole("button", { name: "Edit note 1" })).toBeNull();
  fireEvent.click(button("Review 1 note"));
  fireEvent.click(await screen.findByText("Check the totals"));
  screen.getByDisplayValue("Check the totals");
});

it("keeps notes without reusing markers when frame interactions cannot be observed", async () => {
  const { frame, layer } = await setup();
  await add(layer, "Check the totals");
  const inaccessible = vi.spyOn(frame, "contentDocument", "get");
  fireEvent.click(button("Markup"));
  fireEvent.click(button("Markup"));
  expect(inaccessible).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Edit note 1" })).toBeNull();
  button("Review 1 note");
});

it("sends an optional introduction with all notes and retains the draft on retry", async () => {
  const { layer } = await setup();
  await add(layer, "Move @parent");
  const message = screen.getByRole("textbox", {
    name: "Optional message for this batch",
  });
  const intro = "  Start with mobile.\nAsk @parent for context.  ";
  fireEvent.change(message, { target: { value: intro } });
  await add(layer, "Increase contrast");
  feedbackApi
    .mockResolvedValueOnce({ file: { id: 7 } })
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValueOnce({ held: true, delivered: null });
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Couldn’t confirm the post.");
  expect((message as HTMLTextAreaElement).value).toBe(intro);
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Feedback queued");
  const [upload, first, retry] = feedbackApi.mock.calls;
  expect(upload[0]).toBe("/api/v1/agents/child/files");
  const file = (upload[1]?.body as FormData).get("file") as File;
  const raw = await file.text();
  const evidence = JSON.parse(raw);
  // Feedback names the preview logically: never the proxy origin or port.
  expect(evidence.preview).toEqual({
    previewId: PREVIEW_ID,
    title: "Shop",
    port: 3000,
    startPath: "/shop?token=%5Bredacted%5D&view=list",
  });
  expect(raw).not.toMatch(/private|41234|127\.0\.0\.1/);
  expect(feedbackText(evidence.notes, "  \n ")).toBe(
    "Live preview feedback\n\n1. Move @\u200bparent\n\n2. Increase contrast"
  );
  expect(evidence.notes[0]).toMatchObject({
    number: 1,
    note: "Move @parent",
    viewport: { width: 400, height: 300 },
  });
  expect(first).toEqual(retry);
  expect(first[0]).toBe("/api/v1/streams/child/blocks");
  expect(JSON.parse(String(first[1]?.body))).toMatchObject({
    to: "child",
    text: "Live preview feedback\n\nStart with mobile.\nAsk @\u200bparent for context.\n\n1. Move @\u200bparent\n\n2. Increase contrast",
    attachments: [{ fileId: 7 }],
  });
  await waitFor(() =>
    expect(button("Markup").getAttribute("aria-pressed")).toBe("false")
  );
  fireEvent.click(button("Markup"));
  await add(button(/Mark preview/), "Next batch");
  expect(
    (
      screen.getByRole("textbox", {
        name: "Optional message for this batch",
      }) as HTMLTextAreaElement
    ).value
  ).toBe("");
});

it("can send only notes and reuse the upload if a retry adds a message", async () => {
  const { layer } = await setup();
  await add(layer, "Bigger text");
  feedbackApi
    .mockResolvedValueOnce({ file: { id: 8 } })
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValueOnce({ held: false, delivered: true });
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Couldn’t confirm the post.");
  fireEvent.change(
    screen.getByRole("textbox", { name: "Optional message for this batch" }),
    { target: { value: "Mobile only" } }
  );
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Feedback posted");
  expect(feedbackApi).toHaveBeenCalledTimes(3);
  const [, first, edited] = feedbackApi.mock.calls;
  const original = JSON.parse(String(first[1]?.body));
  expect(original.text).toBe("Live preview feedback\n\n1. Bigger text");
  const updated = JSON.parse(String(edited[1]?.body));
  expect(updated.id).not.toBe(original.id);
  expect(updated).toMatchObject({
    text: "Live preview feedback\n\nMobile only\n\n1. Bigger text",
    attachments: [{ fileId: 8 }],
  });
});

it("labels the Dispatch window separately from the open route link", async () => {
  const { PreviewWorkspace } = await import("./workspace");
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1100);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PreviewWorkspace
        target={target}
        agentName="Child"
        running
        onClose={vi.fn()}
      >
        {() => null}
      </PreviewWorkspace>
    </QueryClientProvider>
  );
  // Icon buttons in the toolbar's window group; only Markup carries a label.
  const popOut = button("Pop out preview with Markup");
  expect(popOut.textContent?.trim()).toBe("");
  expect(button("Markup").textContent?.trim()).toBe("Markup");
  // Desktop uses the same Full screen control as small screens.
  expect(button("Full screen")).toBeTruthy();
  const site = await screen.findByRole("link", {
    name: "Open site in a new tab",
  });
  // The address bar copies the same stable link as the chat card.
  expect(button("Copy link")).toBeTruthy();
  // Never the proxy's ephemeral origin: the stable, waking route.
  expect(site.getAttribute("href")).toBe(OPEN_URL);
  expect(site.getAttribute("target")).toBe("_blank");
  expect(site.getAttribute("rel")).toBe("noopener noreferrer");
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  fireEvent.click(popOut);
  expect(open).toHaveBeenCalledWith(
    "",
    "_blank",
    expect.stringContaining("popup")
  );
});

it("docks the live page above active chat and preserves both across collapse", async () => {
  const { PreviewWorkspace } = await import("./workspace");
  const client = new QueryClient();
  const view = (open: boolean) => (
    <QueryClientProvider client={client}>
      <PreviewWorkspace
        target={open ? target : null}
        agentName="Child"
        running
        onClose={vi.fn()}
      >
        {(visible, compact) => (
          <input
            aria-label="Message"
            data-active={visible}
            data-compact={compact}
          />
        )}
      </PreviewWorkspace>
    </QueryClientProvider>
  );
  const { rerender } = render(view(false));
  const chat = screen.getByLabelText("Message") as HTMLInputElement;
  fireEvent.change(chat, { target: { value: "Draft" } });
  rerender(view(true));
  const frame = await screen.findByTitle("Live preview of Shop");
  expect(chat.dataset.active).toBe("true");
  expect(chat.dataset.compact).toBe("true");
  fireEvent.click(button("Full screen"));
  expect(chat.dataset.active).toBe("false");
  expect(screen.getByTitle("Live preview of Shop")).toBe(frame);
  expect(screen.queryByRole("button", { name: "Collapse preview" })).toBeNull();
  fireEvent.click(button("Show chat"));
  expect(chat.dataset.active).toBe("true");
  expect(chat.dataset.compact).toBe("true");
  expect(screen.getByDisplayValue("Draft")).toBe(chat);
  expect(screen.getByTitle("Live preview of Shop")).toBe(frame);
  fireEvent.click(button("Full screen"));
  fireEvent.keyDown(button("Show chat"), { key: "Escape" });
  expect(chat.dataset.active).toBe("true");
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  // Close stays one tap away on small screens, not in the overflow.
  expect(button("Close preview")).toBeTruthy();
  const popOut = async () => {
    fireEvent.keyDown(button("Preview options"), { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", {
      name: "Pop out with Markup",
    });
    screen.getByRole("menuitem", { name: "Open site in new tab" });
    expect(
      screen.queryByRole("menuitem", { name: "Close preview" })
    ).toBeNull();
    fireEvent.click(item);
  };
  await popOut();
  screen.getByText(/Allow pop-ups/);
  expect(button("Collapse preview").getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(button("Dismiss"));
  fireEvent.click(button("Collapse preview"));
  expect(chat.dataset.compact).toBe("false");
  expect(chat.dataset.active).toBe("true");
  expect(screen.getByDisplayValue("Draft")).toBe(chat);
  fireEvent.click(button("Expand preview"));
  expect(chat.dataset.compact).toBe("true");
  open.mockReturnValue({
    sessionStorage: { setItem: vi.fn() },
    location: { replace: vi.fn() },
  } as unknown as Window);
  await popOut();
  expect(button("Expand preview").getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByTitle("Live preview of Shop")).toBe(frame);
  rerender(view(false));
  expect(screen.getByDisplayValue("Draft")).toBe(chat);
});

it("opens an independent window by preview id and rejects stale URL-only targets", () => {
  const replace = vi.fn();
  const setItem = vi.fn();
  const child = {
    sessionStorage: { setItem },
    location: { replace },
    opener: window,
  };
  const open = vi
    .spyOn(window, "open")
    .mockReturnValue(child as unknown as Window);
  expect(openPreviewWindow({ ...target, previewId: "javascript:bad()" })).toBe(
    false
  );
  expect(open).not.toHaveBeenCalled();
  expect(openPreviewWindow(target)).toBe(true);
  expect(child.opener).toBeNull();
  expect(replace).toHaveBeenCalledWith("/preview");
  expect(windowPreview()).toBeNull();
  const [key, value] = setItem.mock.calls[0];
  expect(JSON.parse(value)).toEqual(target);
  expect(value).not.toMatch(/http|41234/);
  sessionStorage.setItem(key, value);
  expect(windowPreview()).toEqual(target);
  sessionStorage.setItem(
    key,
    JSON.stringify({ agentId: "child", title: "Shop", url: "/shop" })
  );
  expect(windowPreview()).toBeNull();
  sessionStorage.removeItem(key);
});

it("suppresses the touch click that could hit a newly opened note editor", async () => {
  const { layer } = await setup();
  expect(fireEvent.touchEnd(layer)).toBe(false);
});

it("classifies loopback hosts and HTTPS->HTTP mixed content URLs", () => {
  expect(isLoopbackHost("localhost")).toBe(true);
  expect(isLoopbackHost("app.localhost")).toBe(true);
  expect(isLoopbackHost("127.0.0.1")).toBe(true);
  expect(isLoopbackHost("[::1]")).toBe(true);
  expect(isLoopbackHost("192.168.1.110")).toBe(false);

  expect(
    isMixedContentUrl(
      new URL("http://192.168.1.110:38423/agents/seed"),
      "https:"
    )
  ).toBe(true);
  expect(isMixedContentUrl(new URL("http://127.0.0.1:38423/"), "https:")).toBe(
    false
  );
  expect(
    isMixedContentUrl(
      new URL("https://192.168.1.110:38423/agents/seed"),
      "https:"
    )
  ).toBe(false);
  expect(
    isMixedContentUrl(
      new URL("http://192.168.1.110:38423/agents/seed"),
      "http:"
    )
  ).toBe(false);
});

it("wakes the preview and loads the session frame without a referrer", async () => {
  renderPane();
  screen.getByText("Loading preview…");
  const frame = (await screen.findByTitle(
    "Live preview of Shop"
  )) as HTMLIFrameElement;
  expect(frame.getAttribute("src")).toBe(FRAME_URL);
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(sessionCalls()).toEqual([
    [
      `/api/v1/previews/${PREVIEW_ID}/session`,
      expect.objectContaining({ method: "POST" }),
    ],
  ]);
  // The runner and target port, never the proxy's port.
  expect(screen.getAllByText(/devbox:3000/).length).toBeGreaterThan(0);
  expect(document.body.textContent).not.toContain("41234");
  fireEvent.load(frame);
  expect(button("Markup").hasAttribute("disabled")).toBe(false);
});

it.each([
  {
    status: "closed" as const,
    title: "Preview closed",
    retry: false,
    open: false,
  },
  {
    status: "runner_offline" as const,
    title: "Runner offline",
    retry: true,
    open: false,
  },
  {
    status: "runner_upgrade_required" as const,
    title: "Runner needs an update",
    retry: false,
    open: false,
  },
  {
    status: "proxy_unavailable" as const,
    reason: "password_required",
    title: "Set a password to use previews",
    retry: true,
    open: false,
  },
  {
    status: "proxy_unavailable" as const,
    reason: "external_tls",
    title: "Previews need Dispatch’s own HTTPS",
    retry: true,
    open: false,
  },
  {
    status: "unreachable" as const,
    title: "Dev server not reachable",
    retry: true,
    open: true,
  },
  {
    status: "blocked" as const,
    title: "Preview blocked",
    retry: true,
    open: true,
  },
])(
  "shows $status $reason concisely with only the actions that can help",
  async (row) => {
    sessions = [
      {
        status: row.status,
        reason: row.reason,
        preview: metadata(row.status === "closed" ? { status: "closed" } : {}),
      },
      readySession(),
    ];
    if (row.status === "closed")
      batch = { [PREVIEW_ID]: metadata({ status: "closed" }) };
    renderPane();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(row.title);
    expect(screen.queryByTitle("Live preview of Shop")).toBeNull();
    expect(button("Markup").hasAttribute("disabled")).toBe(true);
    // Never a raw proxy URL; and no tab that would hit the same failure.
    expect(
      screen
        .queryByRole("link", { name: "Open in a new tab" })
        ?.getAttribute("href") ?? null
    ).toBe(row.open ? OPEN_URL : null);
    const toolbarOpen = screen.queryByRole("link", {
      name: "Open site in a new tab",
    });
    if (row.status === "closed" || row.status === "proxy_unavailable")
      expect(toolbarOpen).toBeNull();
    else expect(toolbarOpen?.getAttribute("href")).toBe(OPEN_URL);
    if (row.status === "closed")
      expect(
        screen.queryByRole("button", { name: "Reload preview" })
      ).toBeNull();
    const retry = screen.queryByRole("button", { name: "Retry" });
    expect(!!retry).toBe(row.retry);
    if (retry) {
      fireEvent.click(retry);
      const frame = await screen.findByTitle("Live preview of Shop");
      expect(frame.getAttribute("src")).toBe(FRAME_URL);
      expect(sessionCalls()).toHaveLength(2);
    }
  }
);

it("offers Retry when waking fails outright", async () => {
  sessions = [new TypeError("offline"), readySession()];
  renderPane();
  await screen.findByText("Couldn’t open preview");
  fireEvent.click(button("Retry"));
  await screen.findByTitle("Live preview of Shop");
});

it("drops the frame when the preview closes while it is shown", async () => {
  const { client } = renderPane();
  const frame = await screen.findByTitle("Live preview of Shop");
  fireEvent.load(frame);
  fireEvent.click(button("Markup"));
  act(() => applyPreviewClosed(client, PREVIEW_ID, "child"));
  await screen.findByText("Preview closed");
  expect(screen.queryByTitle("Live preview of Shop")).toBeNull();
  expect(screen.queryByRole("button", { name: /Mark preview/ })).toBeNull();
  expect(button("Markup").hasAttribute("disabled")).toBe(true);
  expect(screen.queryByRole("link", { name: /Open/ })).toBeNull();
});

it("fails immediately without a spinner when HTTPS Dispatch gets a plain HTTP LAN frame", async () => {
  sessions = [
    readySession({
      frameUrl: "http://192.168.1.110:38423/agents/seed-agent-running-main",
      frameOrigin: "http://192.168.1.110:38423",
    }),
  ];
  renderPane({ pageProtocol: "https:" });
  await screen.findByText("Preview requires HTTPS");
  expect(screen.queryByTitle("Live preview of Shop")).toBeNull();
  expect(screen.queryByText("Loading preview…")).toBeNull();
  expect(button("Markup").hasAttribute("disabled")).toBe(true);
  const openLink = screen.getByRole("link", { name: "Open in a new tab" });
  expect(openLink.getAttribute("href")).toBe(OPEN_URL);
  expect(openLink.getAttribute("target")).toBe("_blank");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("allows loopback HTTP frames on an HTTPS page and wakes again on retry after an iframe error", async () => {
  renderPane({ pageProtocol: "https:" });
  const frame = (await screen.findByTitle(
    "Live preview of Shop"
  )) as HTMLIFrameElement;
  expect(frame.getAttribute("src")).toBe(FRAME_URL);

  fireEvent.error(frame);
  expect(screen.getByText("Couldn’t load preview")).toBeTruthy();
  expect(screen.queryByTitle("Live preview of Shop")).toBeNull();
  expect(
    screen.getByRole("link", { name: "Open in a new tab" }).getAttribute("href")
  ).toBe(OPEN_URL);

  fireEvent.click(button("Retry"));
  const retried = await screen.findByTitle("Live preview of Shop");
  expect(sessionCalls()).toHaveLength(2);
  fireEvent.load(retried);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(button("Markup").hasAttribute("disabled")).toBe(false);
});

it("transitions to a clear failure state on timeout while letting a slow frame still recover on load", async () => {
  notifyManager.setScheduler((callback) => callback());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    renderPane();
    await act(() => vi.advanceTimersByTimeAsync(0));
    const retried = screen.getByTitle("Live preview of Shop");
    expect(screen.getByText("Loading preview…")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(PREVIEW_LOAD_TIMEOUT_MS);
    });

    expect(screen.getByText("Couldn’t load preview")).toBeTruthy();
    expect(screen.queryByText("Loading preview…")).toBeNull();
    expect(retried.getAttribute("aria-hidden")).toBe("true");
    expect(retried.getAttribute("tabindex")).toBe("-1");
    expect(retried.className).toContain("invisible");
    const alert = screen.getByRole("alert");
    expect(alert.className).toContain("overflow-y-auto");
    expect(
      screen
        .getByRole("link", { name: "Open in a new tab" })
        .getAttribute("href")
    ).toBe(OPEN_URL);
    expect(button("Retry")).toBeTruthy();

    // A slow cold-start server finishing after the timeout still recovers.
    fireEvent.load(retried);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(retried.getAttribute("aria-hidden")).toBeNull();
    expect(retried.getAttribute("tabindex")).toBe("0");
    expect(retried.className).not.toContain("invisible");
    expect(button("Markup").hasAttribute("disabled")).toBe(false);
  } finally {
    vi.useRealTimers();
    notifyManager.setScheduler((callback) => setTimeout(callback, 0));
  }
});

it("resolves the pop-out window by preview id, polls metadata and follows relayed events", async () => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }))
  );
  sessionStorage.setItem("dispatch:preview-window", JSON.stringify(target));
  feedbackApi.mockImplementation(async (path: string) =>
    path === "/api/v1/agents"
      ? { agents: [{ id: "child", name: "Child", status: "running" }] }
      : null
  );
  const { PreviewWindow } = await import("./preview-window");
  const client = new QueryClient();
  try {
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <PreviewWindow />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const frame = await screen.findByTitle("Live preview of Shop");
    expect(frame.getAttribute("src")).toBe(FRAME_URL);
    await waitFor(() => expect(batchCalls().length).toBeGreaterThan(0));
    await waitFor(() => expect(document.title).toBe("Shop · Dispatch preview"));
    const poll = client
      .getQueryCache()
      .find({ queryKey: ["preview", PREVIEW_ID] })!;
    expect(
      poll.observers.some(
        (observer) => observer.options.refetchInterval === 30_000
      )
    ).toBe(true);
    broadcastPreviewEvent({
      type: "preview.closed",
      previewId: PREVIEW_ID,
      agentId: "child",
    });
    await screen.findByText("Preview closed");
    expect(screen.queryByTitle("Live preview of Shop")).toBeNull();
  } finally {
    sessionStorage.removeItem("dispatch:preview-window");
  }
});
