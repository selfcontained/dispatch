import { isPreviewId } from "@dispatch/shared";

/** A full browser navigation, for routes the SPA does not own. */
export function navigateDocument(url: string): void {
  window.location.assign(url);
}

/**
 * A `next` target that stays on this app: one leading slash (never `//` or
 * `/\`, which browsers read as another host) and no control characters.
 */
export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw || !/^\/(?![/\\])/.test(raw)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/** The server route that wakes a preview, which the SPA must not swallow. */
export function isPreviewOpenPath(path: string): boolean {
  const match = /^\/api\/v1\/previews\/([^/?#]+)\/open(?:[?#]|$)/.exec(path);
  if (!match) return false;
  try {
    return isPreviewId(decodeURIComponent(match[1]!));
  } catch {
    return false;
  }
}
