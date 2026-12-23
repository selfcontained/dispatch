import { redactUrl } from "@dispatch/browser-extension/src/lib/element-context";
import {
  CAPTURE_READY,
  CAPTURE_TIMEOUT_MS,
  CONNECT,
  capture,
  type CaptureRequest,
  type CaptureResult,
  inspect,
  type Point,
  type Inspection,
} from "@dispatch/browser-extension/src/lib/preview-inspector";
import { previewUrl } from "./target";
export type {
  Point,
  Rect,
  Inspection,
} from "@dispatch/browser-extension/src/lib/preview-inspector";

export function logicalPath(url: URL): string {
  return redactUrl(`${url.pathname}${url.search}${url.hash}`);
}

const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value);
const bounded = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";

// Even on a paired origin the frame is untrusted. Reconstruct the allowed
// fields, never forward arbitrary page data, markup, or routing information.
export function readInspection(
  raw: Inspection | undefined,
  origin: string
): Inspection | null {
  if (
    !raw ||
    typeof raw.url !== "string" ||
    !finite(raw.scroll?.x) ||
    !finite(raw.scroll?.y)
  )
    return null;
  const url = previewUrl(raw.url);
  if (!url || url.origin !== origin) return null;
  // Keep the logical path only: the proxy's origin and ephemeral port mean
  // nothing to the agent and must not end up in posted feedback.
  const result: Inspection = {
    url: logicalPath(url).slice(0, 4096),
    scroll: { x: raw.scroll.x, y: raw.scroll.y },
  };
  const box = raw.rect;
  if (
    !box ||
    ![box.x, box.y, box.width, box.height].every(finite) ||
    box.width <= 0 ||
    box.height <= 0
  )
    return result;
  result.rect = { x: box.x, y: box.y, width: box.width, height: box.height };
  const node = raw.element;
  if (node && typeof node.selector === "string") {
    result.element = {
      tagName: bounded(node.tagName, 64),
      selector: bounded(node.selector, 512),
      xpath: bounded(node.xpath, 4096),
      role: bounded(node.role, 128) || null,
      accessibleName: bounded(node.accessibleName, 200) || null,
      text: bounded(node.text, 240),
    };
  }
  return result;
}

export function connectInspector(
  frame: HTMLIFrameElement,
  origin: string,
  ready: () => void
) {
  const doc = origin === location.origin ? frame.contentDocument : null;
  if (doc) {
    ready();
    return {
      canCapture: true,
      capture: (request: CaptureRequest) => capture(doc, request),
      pick: async (point: Point, detail: boolean) => {
        try {
          return readInspection(inspect(doc, point, detail), origin);
        } catch {
          return null;
        }
      },
      close() {},
    };
  }
  const { port1, port2 } = new MessageChannel();
  let connected = false;
  let canCapture = false;
  let id = 0;
  // Hover requests supersede one another. A committed selection can ask for
  // both element details and the crop without either canceling the other.
  const pending = new Map<
    number,
    (data?: { result?: Inspection; image?: unknown; failure?: unknown }) => void
  >();
  let lastPick: number | undefined;
  port1.onmessage = ({ data }) => {
    if (data === "ready") {
      connected = true;
      ready();
    } else if (data === CAPTURE_READY) {
      canCapture = connected;
    } else {
      pending.get(data?.id)?.(data);
    }
  };
  frame.contentWindow?.postMessage(CONNECT, origin, [port2]);
  return {
    get canCapture() {
      return canCapture;
    },
    capture(request: CaptureRequest): Promise<CaptureResult> {
      if (!canCapture)
        return Promise.resolve({ image: null, failure: "blocked" });
      return new Promise((resolve) => {
        const key = ++id;
        // The helper times out first, unless its page is unresponsive.
        const timeout = window.setTimeout(
          () => pending.get(key)?.({ failure: "timeout: No reply" }),
          CAPTURE_TIMEOUT_MS + 1000
        );
        pending.set(key, (data) => {
          window.clearTimeout(timeout);
          pending.delete(key);
          resolve({
            image: data?.image instanceof Blob ? data.image : null,
            // An older helper gives no reason. No reply means the page left.
            failure:
              bounded(data?.failure, 200) || (data ? "unknown" : "closed"),
          });
        });
        port1.postMessage({ id: key, capture: request });
      });
    },
    pick(point: Point, detail: boolean): Promise<Inspection | null> {
      if (lastPick !== undefined) pending.get(lastPick)?.();
      if (!connected) return Promise.resolve(null);
      return new Promise((resolve) => {
        const key = ++id;
        lastPick = key;
        const timeout = window.setTimeout(
          () => pending.get(key)?.(),
          detail ? 500 : 150
        );
        pending.set(key, (data) => {
          window.clearTimeout(timeout);
          pending.delete(key);
          resolve(readInspection(data?.result, origin));
        });
        port1.postMessage({ ...point, detail, id: key });
      });
    },
    close() {
      connected = canCapture = false;
      pending.forEach((finish) => finish());
      port1.close();
    },
  };
}
