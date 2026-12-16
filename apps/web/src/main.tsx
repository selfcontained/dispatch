import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { restoreLaunchCache } from "./hooks/launch-target-cache";
import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { router } from "./router";
import { TooltipProvider } from "./components/ui/tooltip";
import { initPWAUpdate } from "./lib/pwa-update";
import { installPreviewInspector } from "@dispatch/browser-extension/src/lib/preview-inspector";
import "./index.css";

if (
  import.meta.env.DEV &&
  window.parent !== window &&
  import.meta.env.VITE_DISPATCH_PREVIEW_ORIGINS
) {
  const origins = String(import.meta.env.VITE_DISPATCH_PREVIEW_ORIGINS)
    .split(",")
    .map((origin) => origin.trim());
  const dispose = installPreviewInspector(origins);
  import.meta.hot?.dispose(dispose);
}

// Document-to-viewport lock for iPad-class devices. CSS handles the bulk of
// it (see index.css @media (pointer: coarse) and (min-width: 744px)), but
// iOS Safari sometimes still lets a touch-drag in non-scrollable areas
// shift the locked body. Preempt those touches: walk from touchstart up the
// tree; if no ancestor is actually scrollable in the gesture direction,
// preventDefault on touchmove so iOS does nothing.
if (!document.documentElement.hasAttribute("data-ios-phone")) {
  const documentLock = window.matchMedia(
    "(pointer: coarse) and (min-width: 744px)"
  );
  let touchStartTarget: Element | null = null;
  let touchStart = { x: 0, y: 0 };
  let axis: "x" | "y" | null = null;
  const scrolls = (value: string) => value === "auto" || value === "scroll";
  document.addEventListener(
    "touchstart",
    (e) => {
      touchStartTarget = (e.target as Element | null) ?? null;
      const touch = e.touches[0];
      touchStart = touch
        ? { x: touch.clientX, y: touch.clientY }
        : { x: 0, y: 0 };
      axis = null;
    },
    { passive: true }
  );
  document.addEventListener(
    "touchmove",
    (e) => {
      // Split View and rotation can cross the CSS lock threshold after boot.
      if (!documentLock.matches) return;
      // The gesture's axis decides which scrollers count: a sideways swipe
      // over a Tasks column must reach the board around it, a vertical one
      // the list it is in. The first few pixels are a finger settling, not a
      // direction, so the axis waits for real travel and then holds for the
      // gesture; until then a scroller in either axis counts. Reading the
      // axis off that jitter cancelled sideways swipes that began slightly
      // vertical over a column too short to scroll.
      const touch = e.touches[0];
      if (!axis && touch) {
        const dx = Math.abs(touch.clientX - touchStart.x);
        const dy = Math.abs(touch.clientY - touchStart.y);
        if (Math.max(dx, dy) >= 10) axis = dx > dy ? "x" : "y";
      }
      let el: Element | null = touchStartTarget;
      while (el && el !== document.body) {
        const style = window.getComputedStyle(el);
        const scrollsX =
          axis !== "y" &&
          scrolls(style.overflowX) &&
          el.scrollWidth > el.clientWidth;
        const scrollsY =
          axis !== "x" &&
          scrolls(style.overflowY) &&
          el.scrollHeight > el.clientHeight;
        const scrollable = scrollsX || scrollsY;
        if (scrollable) {
          return; // touch is in a real scroll container — let it scroll
        }
        el = el.parentElement;
      }
      e.preventDefault();
    },
    { passive: false }
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

restoreLaunchCache(queryClient);

initPWAUpdate();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
