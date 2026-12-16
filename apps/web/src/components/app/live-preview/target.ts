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

export function isLoopbackHost(hostname: string): boolean {
  const bare = (
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname
  ).toLowerCase();
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = bare.startsWith("::ffff:") ? bare.slice(7) : bare;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    ipv4
  );
}

export function isMixedContentUrl(
  url: URL,
  pageProtocol = window.location.protocol
): boolean {
  return (
    pageProtocol === "https:" &&
    url.protocol === "http:" &&
    !isLoopbackHost(url.hostname)
  );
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
