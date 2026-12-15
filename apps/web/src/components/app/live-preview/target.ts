import { createContext, useContext } from "react";

export type PreviewTarget = {
  agentId: string;
  url: string;
  title: string;
};

// Only live agent views host a workspace. History and other read-only
// surfaces keep their normal links.
export const OpenPreview = createContext<
  ((target: PreviewTarget) => void) | null
>(null);

export function previewUrl(url: string): URL | null {
  if (/[\t\r\n]/.test(url)) return null;
  try {
    const result = /^\/(?![/\\])/.test(url)
      ? new URL(url, window.location.origin)
      : new URL(url);
    if (
      !["http:", "https:"].includes(result.protocol) ||
      result.username ||
      result.password
    )
      return null;
    return result;
  } catch {
    return null;
  }
}

export function useOpenPreview(
  agentId: string | undefined,
  url: string,
  title?: string
) {
  const open = useContext(OpenPreview);
  if (!open || !agentId || !previewUrl(url)) return null;
  return () => open({ agentId, url, title: title || "Preview" });
}
