// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  drawerPinnedReserve,
  NAV_SIDEBAR_MAX_WIDTH_PX,
  NAV_SIDEBAR_MIN_WIDTH_PX,
  NAV_SIDEBAR_WIDTH_PX,
} from "./drawer-constants";

vi.mock("@/hooks/use-icon-color", () => ({
  useIconColor: () => ({ iconColor: "default" }),
}));
vi.mock("@/hooks/use-instance-name", () => ({
  useInstanceName: () => ({ instanceName: null }),
}));

const noop = () => {};
const STORAGE_KEY = "dispatch:navSidebarWidth";

// The width atom reads storage once, when store.ts is first imported, so
// each test imports a fresh copy after it has set storage up.
async function loadSidebar() {
  vi.resetModules();
  const { NavigationSidebar } = await import("./navigation-sidebar");
  return function Sidebar({
    leftOpen = true,
    isMobile = false,
  }: {
    leftOpen?: boolean;
    isMobile?: boolean;
  }) {
    return (
      <NavigationSidebar
        isMobile={isMobile}
        leftOpen={leftOpen}
        mobileLeftOpen={false}
        setLeftOpen={noop}
        setMobileLeftOpen={noop}
        setMobileDrawerOpen={noop}
        pulsingNavItem={null}
        triggerNavAnimation={noop}
        onNavigate={noop}
      >
        <div />
      </NavigationSidebar>
    );
  };
}

function frameWidth(): number {
  return parseFloat(screen.getByTestId("glass-sidebar-frame").style.width);
}

function drag(handle: HTMLElement, fromX: number, toX: number) {
  fireEvent.pointerDown(handle, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: fromX,
  });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: toX });
}

function release(handle: HTMLElement, x: number) {
  fireEvent.pointerUp(handle, { pointerId: 1, clientX: x });
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
}

beforeEach(() => {
  window.localStorage.clear();
  // Wide enough for the full 240-480 range.
  setViewportWidth(1600);
});

afterEach(() => {
  cleanup();
});

describe("NavigationSidebar resize", () => {
  it("widens as its right edge is dragged right, and keeps the width across a remount", async () => {
    const Sidebar = await loadSidebar();
    const view = render(<Sidebar />);
    expect(frameWidth()).toBe(NAV_SIDEBAR_WIDTH_PX);

    const handle = screen.getByTestId("nav-sidebar-resize-handle");
    drag(handle, 320, 400);
    expect(frameWidth()).toBe(400);
    // Mid-drag the width is the sidebar's own; it is written on release.
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    release(handle, 400);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("400");

    view.unmount();
    render(<Sidebar />);
    expect(frameWidth()).toBe(400);
  });

  it("stops at its minimum and maximum widths", async () => {
    const Sidebar = await loadSidebar();
    render(<Sidebar />);
    const handle = screen.getByTestId("nav-sidebar-resize-handle");

    drag(handle, 320, 2000);
    expect(frameWidth()).toBe(NAV_SIDEBAR_MAX_WIDTH_PX);
    release(handle, 2000);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(
      String(NAV_SIDEBAR_MAX_WIDTH_PX)
    );

    drag(handle, 480, 0);
    expect(frameWidth()).toBe(NAV_SIDEBAR_MIN_WIDTH_PX);
    release(handle, 0);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(
      String(NAV_SIDEBAR_MIN_WIDTH_PX)
    );
  });

  it("clamps an out-of-range stored width", async () => {
    window.localStorage.setItem(STORAGE_KEY, "9000");
    const Sidebar = await loadSidebar();
    render(<Sidebar />);
    expect(frameWidth()).toBe(NAV_SIDEBAR_MAX_WIDTH_PX);
  });

  it("caps a saved width to what a small window leaves room for, and gives it back when the window grows", async () => {
    window.localStorage.setItem(STORAGE_KEY, String(NAV_SIDEBAR_MAX_WIDTH_PX));
    setViewportWidth(900);
    const Sidebar = await loadSidebar();
    render(<Sidebar />);
    // 900 less a usable centre column and the narrowest drawer (320 + 320).
    expect(frameWidth()).toBe(260);
    expect(
      screen
        .getByTestId("nav-sidebar-resize-handle")
        .getAttribute("aria-valuemax")
    ).toBe("260");
    // The saved preference is untouched.
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(
      String(NAV_SIDEBAR_MAX_WIDTH_PX)
    );

    act(() => {
      setViewportWidth(1600);
      window.dispatchEvent(new Event("resize"));
    });
    expect(frameWidth()).toBe(NAV_SIDEBAR_MAX_WIDTH_PX);
  });

  it("never caps below its minimum in a very small window", async () => {
    setViewportWidth(800);
    const Sidebar = await loadSidebar();
    render(<Sidebar />);
    expect(frameWidth()).toBe(NAV_SIDEBAR_MIN_WIDTH_PX);
  });

  it("steps with the arrow keys, jumps with Home and End, and resets on double-click", async () => {
    const Sidebar = await loadSidebar();
    render(<Sidebar />);
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(frameWidth()).toBe(336);
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(frameWidth()).toBe(272);
    fireEvent.keyDown(handle, { key: "End" });
    expect(frameWidth()).toBe(NAV_SIDEBAR_MAX_WIDTH_PX);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(frameWidth()).toBe(NAV_SIDEBAR_MIN_WIDTH_PX);
    expect(handle.getAttribute("aria-valuenow")).toBe(
      String(NAV_SIDEBAR_MIN_WIDTH_PX)
    );

    fireEvent.doubleClick(handle);
    expect(frameWidth()).toBe(NAV_SIDEBAR_WIDTH_PX);
  });

  it("turns page text selection off for the length of a drag", async () => {
    const Sidebar = await loadSidebar();
    render(<Sidebar />);
    const handle = screen.getByTestId("nav-sidebar-resize-handle");

    drag(handle, 320, 360);
    expect(document.body.style.userSelect).toBe("none");
    expect(handle.hasAttribute("data-dragging")).toBe(true);
    const selectStart = new Event("selectstart", { cancelable: true });
    document.dispatchEvent(selectStart);
    expect(selectStart.defaultPrevented).toBe(true);

    release(handle, 360);
    expect(document.body.style.userSelect).toBe("");
    expect(handle.hasAttribute("data-dragging")).toBe(false);
    const afterRelease = new Event("selectstart", { cancelable: true });
    document.dispatchEvent(afterRelease);
    expect(afterRelease.defaultPrevented).toBe(false);
  });

  it("has no handle while closed", async () => {
    const Sidebar = await loadSidebar();
    render(<Sidebar leftOpen={false} />);
    expect(screen.queryByTestId("nav-sidebar-resize-handle")).toBeNull();
  });

  it("reserves the sidebar's dragged width for a pinned drawer", () => {
    expect(drawerPinnedReserve(true, 400)).toBe(720);
    expect(drawerPinnedReserve(false, 400)).toBe(320);
  });
});
