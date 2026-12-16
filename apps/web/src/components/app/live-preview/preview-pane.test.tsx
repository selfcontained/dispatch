// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttachmentList } from "../chat/chat-attachment-views";
import { api } from "@/lib/api";
import { feedbackText } from "./feedback";
import { openPreviewWindow, windowPreview } from "./window";
import { PREVIEW_LOAD_TIMEOUT_MS, PreviewPane } from "./preview-pane";
import { connectInspector, readInspection } from "./inspect";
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

const target = {
  agentId: "child",
  title: "Shop",
  url: "/shop?token=private&view=list",
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.mocked(api).mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("copies and links to the posted URL separately from opening its author's preview", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const open = vi.fn();
  render(
    <OpenPreview.Provider value={open}>
      <AttachmentList
        block={{
          author: { kind: "agent", agentId: "child" },
          toAgentId: "parent",
          attachments: [
            {
              type: "preview",
              previewId: "prv_fixture0002",
              port: 3000,
              path: "/",
              runnerLabel: null,
              openUrl: "/api/v1/previews/prv_fixture0002/open",
              url: target.url,
              title: target.title,
            },
          ],
        }}
        ctx={{ agentId: "parent", onOpenFile: vi.fn() }}
      />
    </OpenPreview.Provider>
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
    new URL(target.url, location.origin).href
  );
  expect(screen.getByRole("link").getAttribute("target")).toBe("_blank");
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(button("Preview here · Shop"));
  expect(open).toHaveBeenCalledWith(target);
  expect(screen.getByRole("link").getAttribute("href")).toBe(target.url);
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

function setup() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const close = vi.fn();
  const renderPane = (running = true) => (
    <QueryClientProvider client={client}>
      <PreviewPane
        target={target}
        agentName="Child"
        running={running}
        onClose={close}
        viewControl={null}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(renderPane());
  const frame = screen.getByTitle("Live preview of Shop") as HTMLIFrameElement;
  expect(button("Markup").hasAttribute("disabled")).toBe(true);
  fireEvent.load(frame);
  fireEvent.click(button("Markup"));
  const layer = button(/Mark preview/);
  return { frame, layer, close, stop: () => rerender(renderPane(false)) };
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

it("keeps the frame mounted, edits and deletes a note and disables sending to a stopped agent", async () => {
  const { frame, layer, stop } = setup();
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
  expect(api).not.toHaveBeenCalled();
});

it("retires markers after a keyboard scroll inside the frame and keeps the note editable", async () => {
  const { frame, layer } = setup();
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
  const { frame, layer } = setup();
  await add(layer, "Check the totals");
  const inaccessible = vi
    .spyOn(frame, "contentDocument", "get")
    .mockReturnValue(null);
  fireEvent.click(button("Markup"));
  inaccessible.mockRestore();
  fireEvent.click(button("Markup"));
  expect(screen.queryByRole("button", { name: "Edit note 1" })).toBeNull();
  button("Review 1 note");
});

it("sends an optional introduction with all notes and retains the draft on retry", async () => {
  const { layer } = setup();
  await add(layer, "Move @parent");
  const message = screen.getByRole("textbox", {
    name: "Optional message for this batch",
  });
  const intro = "  Start with mobile.\nAsk @parent for context.  ";
  fireEvent.change(message, { target: { value: intro } });
  await add(layer, "Increase contrast");
  vi.mocked(api)
    .mockResolvedValueOnce({ file: { id: 7 } })
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValueOnce({ held: true, delivered: null });
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Couldn’t confirm the post.");
  expect((message as HTMLTextAreaElement).value).toBe(intro);
  fireEvent.click(button("Send feedback to Child"));
  await screen.findByText("Feedback queued");
  const [upload, first, retry] = vi.mocked(api).mock.calls;
  expect(upload[0]).toBe("/api/v1/agents/child/files");
  const file = (upload[1]?.body as FormData).get("file") as File;
  const evidence = JSON.parse(await file.text());
  expect(evidence.previewUrl).not.toContain("private");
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
  const { layer } = setup();
  await add(layer, "Bigger text");
  vi.mocked(api)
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
  expect(api).toHaveBeenCalledTimes(3);
  const [, first, edited] = vi.mocked(api).mock.calls;
  const original = JSON.parse(String(first[1]?.body));
  expect(original.text).toBe("Live preview feedback\n\n1. Bigger text");
  const updated = JSON.parse(String(edited[1]?.body));
  expect(updated.id).not.toBe(original.id);
  expect(updated).toMatchObject({
    text: "Live preview feedback\n\nMobile only\n\n1. Bigger text",
    attachments: [{ fileId: 8 }],
  });
});

it("labels the Dispatch window separately from the direct site link", async () => {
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
  const popOut = button("Pop out preview with Markup");
  expect(popOut.textContent?.trim()).toBe("Pop out");
  const site = screen.getByRole("link", { name: "Open site in a new tab" });
  expect(site.textContent?.trim()).toBe("Open site");
  expect(site.getAttribute("href")).toBe(target.url);
  expect(site.getAttribute("target")).toBe("_blank");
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
  const frame = screen.getByTitle("Live preview of Shop");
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
  const popOut = async () => {
    fireEvent.keyDown(button("Preview options"), { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", {
      name: "Pop out with Markup",
    });
    screen.getByRole("menuitem", { name: "Open site in new tab" });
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

it("opens an independent window without leaking the preview URL in navigation", () => {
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
  expect(openPreviewWindow({ ...target, url: "javascript:bad()" })).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(openPreviewWindow(target)).toBe(true);
  expect(child.opener).toBeNull();
  expect(replace).toHaveBeenCalledWith("/preview");
  expect(windowPreview()).toBeNull();
  const [key, value] = setItem.mock.calls[0];
  sessionStorage.setItem(key, value);
  expect(windowPreview()).toEqual(target);
  sessionStorage.setItem(
    key,
    JSON.stringify({ ...target, url: "//other.test" })
  );
  expect(windowPreview()).toBeNull();
  sessionStorage.removeItem(key);
});

it("suppresses the touch click that could hit a newly opened note editor", () => {
  const { layer } = setup();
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

it("fails immediately without a spinner when HTTPS Dispatch opens a plain HTTP LAN preview", () => {
  const lanTarget = {
    agentId: "child",
    title: "LAN Dev",
    url: "http://192.168.1.110:38423/agents/seed-agent-running-main",
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PreviewPane
        target={lanTarget}
        agentName="Child"
        running
        pageProtocol="https:"
        onClose={vi.fn()}
        viewControl={null}
      />
    </QueryClientProvider>
  );

  expect(screen.queryByTitle("Live preview of LAN Dev")).toBeNull();
  expect(screen.queryByText("Loading preview…")).toBeNull();
  expect(screen.getByText("Preview requires HTTPS")).toBeTruthy();
  expect(button("Markup").hasAttribute("disabled")).toBe(true);
  const openLink = screen.getByRole("link", { name: "Open in a new tab" });
  expect(openLink.getAttribute("href")).toBe(lanTarget.url);
  expect(openLink.getAttribute("target")).toBe("_blank");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("allows loopback HTTP previews on an HTTPS page and recovers on retry after an iframe error", () => {
  const localTarget = {
    agentId: "child",
    title: "Local Dev",
    url: "http://127.0.0.1:38423/agents/seed-agent-running-main",
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PreviewPane
        target={localTarget}
        agentName="Child"
        running
        pageProtocol="https:"
        onClose={vi.fn()}
        viewControl={null}
      />
    </QueryClientProvider>
  );

  const frame = screen.getByTitle(
    "Live preview of Local Dev"
  ) as HTMLIFrameElement;
  expect(frame.getAttribute("src")).toBe(localTarget.url);

  fireEvent.error(frame);
  expect(screen.getByText("Couldn’t load preview")).toBeTruthy();
  expect(screen.queryByTitle("Live preview of Local Dev")).toBeNull();
  expect(
    screen.getByRole("link", { name: "Open in a new tab" }).getAttribute("href")
  ).toBe(localTarget.url);

  fireEvent.click(button("Retry"));
  const retried = screen.getByTitle("Live preview of Local Dev");
  fireEvent.load(retried);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(button("Markup").hasAttribute("disabled")).toBe(false);
});

it("transitions to a clear failure state on timeout while letting a slow frame still recover on load", () => {
  vi.useFakeTimers();
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PreviewPane
          target={target}
          agentName="Child"
          running
          onClose={vi.fn()}
          viewControl={null}
        />
      </QueryClientProvider>
    );
    const frame = screen.getByTitle("Live preview of Shop");
    expect(screen.getByText("Loading preview…")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(PREVIEW_LOAD_TIMEOUT_MS);
    });

    expect(screen.getByText("Couldn’t load preview")).toBeTruthy();
    expect(screen.queryByText("Loading preview…")).toBeNull();
    expect(frame.getAttribute("aria-hidden")).toBe("true");
    expect(frame.getAttribute("tabindex")).toBe("-1");
    expect(frame.className).toContain("invisible");
    expect(
      screen
        .getByRole("link", { name: "Open in a new tab" })
        .getAttribute("href")
    ).toBe(target.url);
    expect(button("Retry")).toBeTruthy();

    // A slow cold-start server finishing after the timeout still recovers.
    fireEvent.load(frame);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(frame.getAttribute("aria-hidden")).toBeNull();
    expect(frame.getAttribute("tabindex")).toBe("0");
    expect(frame.className).not.toContain("invisible");
    expect(button("Markup").hasAttribute("disabled")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
