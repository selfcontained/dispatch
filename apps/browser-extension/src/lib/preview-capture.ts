import html2canvas from "html2canvas";
import { editableSelector } from "./element-context";
import type { Rect } from "./preview-inspector";

const privateFields = `input, textarea, select, option, output, ${editableSelector}`;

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
    throw new Error("Preview selection unavailable");

  // html2canvas measures text with a 1px image in its own document.
  // Temporarily undo Tailwind's block image reset for that probe.
  const baseline = document.createElement("style");
  baseline.textContent =
    'body > div > img[width="1"][height="1"][src^="data:image/gif"] { display: inline !important }';
  baseline.setAttribute("data-html2canvas-ignore", "");
  document.head.append(baseline);
  let container: Element | undefined;
  const cleanup = () => {
    baseline.remove();
    container?.remove();
  };
  signal?.addEventListener("abort", cleanup, { once: true });
  try {
    const previous = doc.body.lastElementChild;
    const rendering = html2canvas(doc.documentElement, {
      x: Math.round(view.scrollX + x),
      y: Math.round(view.scrollY + y),
      width,
      height,
      scale: Math.min(2, view.devicePixelRatio, 1600 / Math.max(width, height)),
      // Leave time to finish the PNG before the inspector deadline.
      imageTimeout: 1500,
      logging: false,
      // Frames reload before onclone. html2canvas also strips attributes
      // from custom element hosts, so identify private hosts here.
      ignoreElements: (el) =>
        el.matches("iframe, object, embed, [data-html2canvas-ignore]") ||
        (el.localName.includes("-") && el.matches(privateFields)),
      onclone(clone) {
        signal?.throwIfAborted();
        // Hide private subtrees without moving the surrounding layout.
        const masked = `${privateFields}, :is(${privateFields}) *`;
        for (const el of clone.querySelectorAll<HTMLElement>(masked)) {
          el.style.setProperty("visibility", "hidden", "important");
        }
        const style = clone.createElement("style");
        style.textContent =
          "* { animation: none !important; transition: none !important }";
        clone.head.append(style);
      },
    });
    // html2canvas 1.4 appends its frame synchronously but only calls
    // onclone after images and fonts load. Own just this call's frame,
    // including when those resources never finish loading.
    const added = doc.body.lastElementChild;
    if (
      added !== previous &&
      added?.matches("iframe.html2canvas-container[data-html2canvas-ignore]")
    )
      container = added;
    const canvas = await rendering;
    signal?.throwIfAborted();
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) =>
          png ? resolve(png) : reject(new Error("Preview encoding failed")),
        "image/png"
      );
    });
  } finally {
    signal?.removeEventListener("abort", cleanup);
    cleanup();
  }
}
