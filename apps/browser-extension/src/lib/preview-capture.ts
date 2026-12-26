import html2canvas from "html2canvas-pro";
import { editableSelector } from "./element-context";
import { captureAssets } from "./preview-assets";
import { CaptureError, type Rect } from "./preview-inspector";
import { captureState } from "./preview-state";

const privateFields = `input, textarea, select, option, output, ${editableSelector}`;

// Text can wait this long for a web font before using a fallback.
const FONT_BUDGET_MS = 1500;

/** Hide private subtrees without moving the surrounding layout. */
function maskPrivate(root: Document | ShadowRoot, hidden = false) {
  const masked = hidden ? "*" : `${privateFields}, :is(${privateFields}) *`;
  for (const el of root.querySelectorAll<HTMLElement>(masked))
    el.style?.setProperty("visibility", "hidden", "important");
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot)
      maskPrivate(el.shadowRoot, hidden || !!el.closest(privateFields));
  }
}

/** Render only the visible selection in this preview's own document. */
export async function renderPreviewCrop(
  doc: Document,
  rect: Rect,
  viewport: { width: number; height: number },
  signal?: AbortSignal
): Promise<Blob> {
  signal?.throwIfAborted();
  const view = doc.defaultView;
  const { x, y, width, height } = rect;
  if (
    !view ||
    ![x, y, width, height, viewport.width, viewport.height].every(
      Number.isSafeInteger
    ) ||
    Math.abs(viewport.width - view.innerWidth) > 1 ||
    Math.abs(viewport.height - view.innerHeight) > 1 ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    x + width > viewport.width ||
    y + height > viewport.height ||
    doc.designMode === "on" ||
    doc.documentElement.matches(`[data-html2canvas-ignore], ${privateFields}`)
  )
    throw new CaptureError("viewport", "Preview selection unavailable");

  const scale = Math.min(
    2,
    view.devicePixelRatio,
    1600 / Math.max(width, height)
  );
  const assets = await captureAssets(doc, rect, scale);
  const state = captureState(doc, rect);
  signal?.throwIfAborted();
  let container: HTMLIFrameElement | undefined;
  const cleanup = () => container?.remove();
  signal?.addEventListener("abort", cleanup, { once: true });
  try {
    const previous = doc.body.lastElementChild;
    const rendering = html2canvas(doc.documentElement, {
      x: Math.round(view.scrollX + x),
      y: Math.round(view.scrollY + y),
      width,
      height,
      scale,
      // CSS background images still load. Give up on them, not the capture.
      imageTimeout: 1500,
      logging: false,
      signal,
      // Frames reload before onclone. html2canvas also turns custom element
      // hosts into plain elements, so leave out private hosts here.
      ignoreElements(el) {
        const ignored =
          el.matches("iframe, object, embed, [data-html2canvas-ignore]") ||
          ((el.localName.includes("-") || !!el.shadowRoot) &&
            el.matches(privateFields)) ||
          assets.skips(el);
        if (!ignored) state.visit(el);
        return ignored;
      },
      async onclone(clone) {
        maskPrivate(clone);
        const style = clone.createElement("style");
        style.textContent =
          "* { animation: none !important; transition: none !important; scroll-behavior: auto !important; scroll-snap-type: none !important }";
        clone.head.append(style);
        await assets.addFonts(clone, FONT_BUDGET_MS);
        state.restoreScroll(clone);
      },
    });
    // html2canvas appends its frame synchronously, then waits for it to load.
    // Supply its assets before anything is requested, and own just this
    // call's frame in case those resources never finish loading.
    const added = doc.body.lastElementChild;
    if (
      added !== previous &&
      added?.matches("iframe.html2canvas-container[data-html2canvas-ignore]")
    ) {
      container = added as HTMLIFrameElement;
      state.mount(container.contentDocument!);
      assets.mount(container.contentDocument!);
    }
    const canvas = await rendering;
    signal?.throwIfAborted();
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) =>
          png
            ? resolve(png)
            : reject(new CaptureError("encoding", "Preview encoding failed")),
        "image/png"
      );
    });
  } finally {
    signal?.removeEventListener("abort", cleanup);
    cleanup();
  }
}
