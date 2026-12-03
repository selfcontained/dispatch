import { useSyncExternalStore } from "react";

function subscribeViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/**
 * The window's width, kept current as it resizes. `serverWidth` stands in
 * where there is no window (server render).
 */
export function useViewportWidth(serverWidth: number): number {
  return useSyncExternalStore(
    subscribeViewportWidth,
    () => window.innerWidth,
    () => serverWidth
  );
}
