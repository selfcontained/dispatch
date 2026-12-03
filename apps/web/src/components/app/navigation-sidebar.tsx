import { useState } from "react";
import { useAtom, useAtomValue } from "jotai";

import type { DashboardContextValue } from "@/components/app/dashboard-context";
import { type NavSection, SidebarShell } from "@/components/app/sidebar-shell";
import {
  clampNavSidebarWidth,
  NAV_SIDEBAR_MAX_WIDTH_PX,
  NAV_SIDEBAR_MIN_WIDTH_PX,
  NAV_SIDEBAR_WIDTH_PX,
} from "@/components/app/drawer-constants";
import { GlassSidebar } from "@/components/ui/glass-sidebar";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { navSidebarWidthAtom } from "@/lib/store";

/** The left sidebar's saved width, clamped to its bounds. */
export function useNavSidebarWidth(): number {
  const stored = useAtomValue(navSidebarWidthAtom);
  return clampNavSidebarWidth(stored ?? NAV_SIDEBAR_WIDTH_PX);
}

/**
 * The left sidebar's width: the saved preference, or the width mid-drag.
 * The drag width is local and written to the preference on release.
 */
function useResizableNavSidebarWidth() {
  const [stored, setStored] = useAtom(navSidebarWidthAtom);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  return {
    width: clampNavSidebarWidth(dragWidth ?? stored ?? NAV_SIDEBAR_WIDTH_PX),
    min: NAV_SIDEBAR_MIN_WIDTH_PX,
    max: NAV_SIDEBAR_MAX_WIDTH_PX,
    clamp: clampNavSidebarWidth,
    dragging: dragWidth !== null,
    setDragWidth,
    commit: (next: number) => {
      setDragWidth(null);
      setStored(clampNavSidebarWidth(next));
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
