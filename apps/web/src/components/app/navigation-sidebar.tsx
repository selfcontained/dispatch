import { useCallback, useState } from "react";
import { useAtom, useAtomValue } from "jotai";

import type { DashboardContextValue } from "@/components/app/dashboard-context";
import { type NavSection, SidebarShell } from "@/components/app/sidebar-shell";
import {
  clampNavSidebarWidth,
  NAV_SIDEBAR_MIN_WIDTH_PX,
  NAV_SIDEBAR_WIDTH_PX,
  navSidebarMaxWidth,
} from "@/components/app/drawer-constants";
import { useViewportWidth } from "@/hooks/use-viewport-width";
import { GlassSidebar } from "@/components/ui/glass-sidebar";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { navSidebarWidthAtom } from "@/lib/store";

// Stands in for the window's width where there is none (server render):
// wide enough for the full range.
const SERVER_VIEWPORT_WIDTH_PX = 1440;

/**
 * The left sidebar's saved width, clamped to its bounds and to what this
 * window leaves room for. The saved value itself is kept as dragged.
 */
export function useNavSidebarWidth(): number {
  const stored = useAtomValue(navSidebarWidthAtom);
  const viewportWidth = useViewportWidth(SERVER_VIEWPORT_WIDTH_PX);
  return clampNavSidebarWidth(stored ?? NAV_SIDEBAR_WIDTH_PX, viewportWidth);
}

/**
 * The left sidebar's width: the saved preference, or the width mid-drag.
 * The drag width is local and written to the preference on release.
 */
function useResizableNavSidebarWidth() {
  const [stored, setStored] = useAtom(navSidebarWidthAtom);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const viewportWidth = useViewportWidth(SERVER_VIEWPORT_WIDTH_PX);
  const clamp = useCallback(
    (width: number) => clampNavSidebarWidth(width, viewportWidth),
    [viewportWidth]
  );
  return {
    width: clamp(dragWidth ?? stored ?? NAV_SIDEBAR_WIDTH_PX),
    min: NAV_SIDEBAR_MIN_WIDTH_PX,
    max: navSidebarMaxWidth(viewportWidth),
    clamp,
    dragging: dragWidth !== null,
    setDragWidth,
    commit: (next: number) => {
      setDragWidth(null);
      setStored(clamp(next));
    },
  };
}

type NavigationSidebarProps = Pick<
  DashboardContextValue,
  | "isMobile"
  | "leftOpen"
  | "mobileLeftOpen"
  | "setLeftOpen"
  | "setMobileLeftOpen"
  | "setMobileDrawerOpen"
  | "pulsingNavItem"
  | "triggerNavAnimation"
> & {
  activeSection?: NavSection;
  onNavigate: (section: NavSection) => void;
  children: React.ReactNode;
};

/**
 * The left navigation sidebar shared by the agents view and every other
 * dashboard section: a GlassSidebar that switches between the desktop panel
 * and the mobile slide-over, wrapping the SidebarShell nav chrome.
 */
export function NavigationSidebar({
  isMobile,
  leftOpen,
  mobileLeftOpen,
  setLeftOpen,
  setMobileLeftOpen,
  setMobileDrawerOpen,
  pulsingNavItem,
  triggerNavAnimation,
  activeSection,
  onNavigate,
  children,
}: NavigationSidebarProps): JSX.Element {
  const sidebarWidth = useResizableNavSidebarWidth();
  return (
    <GlassSidebar
      open={isMobile ? mobileLeftOpen : leftOpen}
      onOpenChange={(open) => {
        if (isMobile) {
          if (open) setMobileDrawerOpen(false);
          setMobileLeftOpen(open);
        } else {
          setLeftOpen(open);
        }
      }}
      side="left"
      width={sidebarWidth.width}
      resizing={sidebarWidth.dragging}
      edge={
        <ResizeHandle
          {...sidebarWidth}
          grows="right"
          resetWidth={NAV_SIDEBAR_WIDTH_PX}
          label="Resize sidebar"
          data-testid="nav-sidebar-resize-handle"
        />
      }
      mobile={isMobile}
      label="Navigation sidebar"
    >
      <SidebarShell
        activeSection={activeSection}
        onNavigate={onNavigate}
        onRequestClose={
          isMobile ? () => setMobileLeftOpen(false) : () => setLeftOpen(false)
        }
        closeButtonIcon={isMobile ? "x" : "chevron"}
        pulsingNavItem={pulsingNavItem}
        triggerNavAnimation={triggerNavAnimation}
      >
        {children}
      </SidebarShell>
    </GlassSidebar>
  );
}
