import { buildXPath, redactUrl, summarizeElement } from "./element-context";

export type Point = { x: number; y: number };
export type Rect = Point & { width: number; height: number };
export type Inspection = {
  url: string;
  scroll: Point;
  rect?: Rect;
  element?: {
    tagName: string;
    selector: string;
    xpath: string;
    role: string | null;
    accessibleName: string | null;
    text: string;
  };
};

export const CONNECT = "dispatch:preview-inspect-v1";

/** Trusted controller origins from a helper tag's `data-dispatch-origin`. */
export function trustedOrigins(attribute: string | null | undefined) {
  return (attribute ?? "").split(/\s+/).filter(Boolean);
}
export const CAPTURE_READY = "dispatch:preview-capture-v1";
export type CaptureRequest = {
  rect: Rect;
  viewport: { width: number; height: number };
};

export async function capture(
  doc: Document,
  { rect, viewport }: CaptureRequest
) {
  const controller = new AbortController();
  let timer: number | undefined;
  try {
    // Images/fonts on the page can stall. A screenshot is optional.
    return await Promise.race([
      import("./preview-capture").then(({ renderPreviewCrop }) =>
        renderPreviewCrop(doc, rect, viewport, controller.signal)
      ),
      new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), 2500);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
    // Also release a still-loading clone, or cancel a late dynamic import.
    controller.abort();
  }
}

export function inspect(
  doc: Document,
  point: Point,
  detail: boolean
): Inspection {
  const view = doc.defaultView!;
  const page = {
    url: redactUrl(view.location.href),
    scroll: { x: view.scrollX, y: view.scrollY },
  };
  let node = doc.elementFromPoint(point.x, point.y);
  while (node?.shadowRoot) {
    const inner = node.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === node) break;
    node = inner;
  }
  if (!node || node.matches("body,html")) return page;
  const { x, y, width, height } = node.getBoundingClientRect();
  const rect = { x, y, width, height };
  if (!detail) return { ...page, rect };
  const { tagName, selector, role, accessibleName, text } =
    summarizeElement(node);
  return {
    ...page,
    rect,
    element: {
      tagName,
      selector,
      xpath: buildXPath(node),
      role,
      accessibleName,
      text,
    },
  };
}

// Only a trusted, top-level Dispatch parent can inspect this dev instance.
// Transfer a private port so that navigation drops access with the document.
export function installPreviewInspector(origins: string[]) {
  function connect(event: MessageEvent) {
    const port = event.ports[0];
    if (
      !port ||
      event.data !== CONNECT ||
      window.parent === window ||
      event.source !== window.parent ||
      window.parent !== window.top ||
      !/^https?:\/\//.test(event.origin) ||
      !origins.includes(event.origin)
    )
      return;
    // One live helper per page: the first that accepts answers. The proxy
    // injects the current helper ahead of any copy the app ships itself, so
    // an app's older or newer copy never sees a handshake it accepted.
    event.stopImmediatePropagation();
    let rendering = false;
    port.onmessage = async ({ data }) => {
      if (data?.capture && Number.isSafeInteger(data.id)) {
        if (rendering) {
          port.postMessage({ id: data.id, image: null });
          return;
        }
        rendering = true;
        try {
          const image = await capture(document, data.capture).catch(() => null);
          port.postMessage({ id: data.id, image });
        } finally {
          rendering = false;
        }
        return;
      }
      if (!Number.isFinite(data?.x) || !Number.isFinite(data?.y)) return;
      const result = inspect(document, data, data.detail === true);
      port.postMessage({ id: data.id, result });
    };
    port.postMessage("ready");
    // Older clients and helpers still use the original inspection handshake.
    port.postMessage(CAPTURE_READY);
  }
  window.addEventListener("message", connect);
  return () => window.removeEventListener("message", connect);
}
