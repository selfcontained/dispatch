import { warmCaptureAssets } from "./preview-assets";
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

export class CaptureError extends Error {
  constructor(
    readonly reason: "viewport" | "timeout" | "encoding",
    message: string
  ) {
    super(message);
  }
}

export type CaptureResult = {
  image: Blob | null;
  /** Why there is no image. Never includes page content. */
  failure?: string;
};

// Rendering is local work, so this only ends a stuck or very large page.
export const CAPTURE_TIMEOUT_MS = 5000;

export async function capture(
  doc: Document,
  { rect, viewport }: CaptureRequest
): Promise<CaptureResult> {
  const controller = new AbortController();
  let timer: number | undefined;
  try {
    const image = await Promise.race([
      import("./preview-capture").then(({ renderPreviewCrop }) =>
        renderPreviewCrop(doc, rect, viewport, controller.signal)
      ),
      new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () =>
            reject(
              new CaptureError("timeout", `No image in ${CAPTURE_TIMEOUT_MS}ms`)
            ),
          CAPTURE_TIMEOUT_MS
        );
      }),
    ]);
    return { image };
  } catch (error) {
    return { image: null, failure: describeFailure(error) };
  } finally {
    window.clearTimeout(timer);
    // Also release a still-loading clone.
    controller.abort();
  }
}

/** A screenshot is optional, so a failure is only ever logged. */
function describeFailure(error: unknown) {
  const reason = error instanceof CaptureError ? error.reason : "render";
  const message = error instanceof Error ? error.message : "";
  return `${reason}: ${message.replace(/\b[a-z]+:\S+/gi, "[url]")}`.slice(
    0,
    200
  );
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
          port.postMessage({
            id: data.id,
            image: null,
            failure: "busy: Still rendering the last capture",
          });
          return;
        }
        rendering = true;
        try {
          const result = await capture(document, data.capture);
          port.postMessage({ id: data.id, ...result });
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
    warmCaptureAssets(document);
  }
  window.addEventListener("message", connect);
  return () => window.removeEventListener("message", connect);
}
