import { redactUrl } from "@dispatch/browser-extension/src/lib/element-context";
import {
  CONNECT,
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
  const doc = frame.contentDocument;
  if (origin === location.origin && doc) {
    ready();
    return {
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
  let id = 0;
  let pending: ((value: Inspection | null) => void) | undefined;
  port1.onmessage = ({ data }) => {
    if (data === "ready") {
      connected = true;
      ready();
    } else if (data?.id === id) pending?.(readInspection(data.result, origin));
  };
  frame.contentWindow?.postMessage(CONNECT, origin, [port2]);
  return {
    pick(point: Point, detail: boolean): Promise<Inspection | null> {
      pending?.(null);
      if (!connected) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timeout = window.setTimeout(
          () => pending?.(null),
          detail ? 500 : 150
        );
        pending = (result) => {
          window.clearTimeout(timeout);
          pending = undefined;
          resolve(result);
        };
        port1.postMessage({ ...point, detail, id: ++id });
      });
    },
    close() {
      pending?.(null);
      port1.close();
    },
  };
}
