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
    port.onmessage = ({ data }) => {
      if (!Number.isFinite(data?.x) || !Number.isFinite(data?.y)) return;
      const result = inspect(document, data, data.detail === true);
      port.postMessage({ id: data.id, result });
    };
    port.postMessage("ready");
  }
  window.addEventListener("message", connect);
  return () => window.removeEventListener("message", connect);
}
