import { previewUrl, type PreviewTarget } from "./target";

const key = "dispatch:preview-window";

// Only the new tab gets the target. A pasted /preview link can't load a
// caller-supplied frame, and preview tokens stay out of history and logs.
export function openPreviewWindow(target: PreviewTarget): boolean {
  if (!previewUrl(target.url)) return false;
  let popup: Window | null = null;
  try {
    popup = window.open("", "_blank", "popup,width=1100,height=860");
    if (!popup || popup.closed) return false;
    popup.opener = null;
    popup.sessionStorage.setItem(key, JSON.stringify(target));
    popup.location.replace("/preview");
    return true;
  } catch {
    popup?.close();
    return false;
  }
}

export function windowPreview(): PreviewTarget | null {
  if (window.parent !== window) return null;
  try {
    const target = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      typeof target?.agentId === "string" &&
      target.agentId &&
      typeof target.title === "string" &&
      typeof target.url === "string" &&
      previewUrl(target.url)
    )
      return target;
  } catch {
    // Missing or unavailable per-tab storage is the empty state.
  }
  return null;
}
