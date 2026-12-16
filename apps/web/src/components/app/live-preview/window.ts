import { isPreviewId } from "@dispatch/shared";
import type { PreviewTarget } from "./target";

const key = "dispatch:preview-window";

// Only the new tab gets the target, by id: the window wakes it itself.
// A pasted /preview link can't load a caller-supplied frame.
export function openPreviewWindow(target: PreviewTarget): boolean {
  if (!isPreviewId(target.previewId)) return false;
  let popup: Window | null = null;
  try {
    popup = window.open("", "_blank", "popup,width=1100,height=860");
    if (!popup || popup.closed) return false;
    popup.opener = null;
    popup.sessionStorage.setItem(
      key,
      JSON.stringify({
        agentId: target.agentId,
        previewId: target.previewId,
        title: target.title,
      })
    );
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
    // Targets saved before managed previews carried only a URL.
    if (
      typeof target?.agentId === "string" &&
      target.agentId &&
      typeof target.title === "string" &&
      isPreviewId(target.previewId)
    )
      return {
        agentId: target.agentId,
        previewId: target.previewId,
        title: target.title,
      };
  } catch {
    // Missing or unavailable per-tab storage is the empty state.
  }
  return null;
}
