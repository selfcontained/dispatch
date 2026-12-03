/** The drawer's width until someone drags it, and what a reset goes back to. */
export const DRAWER_WIDTH_PX = 400;

// Narrowest the drawer goes: the left sidebar's width (320). A thread's
// review findings, composer and attachment rows are laid out for a phone's
// width, and 320 is the narrowest phone we render them at, so nothing in
// the drawer has to learn a narrower layout.
export const DRAWER_MIN_WIDTH_PX = 320;

// The left navigation sidebar's width while it is open, until someone drags
// its right edge, and what a reset goes back to.
export const NAV_SIDEBAR_WIDTH_PX = 320;

// How far the left sidebar's edge may be dragged. Below 240 agent names and
// the header's controls truncate to nothing; above 480 the sidebar starts
// taking the centre column's room on an ordinary laptop screen.
export const NAV_SIDEBAR_MIN_WIDTH_PX = 240;
export const NAV_SIDEBAR_MAX_WIDTH_PX = 480;

/**
 * The widest the sidebar may be in a viewport this wide. It always leaves a
 * usable centre column plus the narrowest drawer, so a width saved on a big
 * monitor can't squeeze the chat away in a small window; the saved width
 * comes back whole when the window does.
 */
export function navSidebarMaxWidth(viewportWidth: number): number {
  const reserve = DRAWER_PINNED_CENTRE_MIN_PX + DRAWER_MIN_WIDTH_PX;
  return Math.max(
    NAV_SIDEBAR_MIN_WIDTH_PX,
    Math.min(NAV_SIDEBAR_MAX_WIDTH_PX, viewportWidth - reserve)
  );
}

export function clampNavSidebarWidth(
  width: number,
  viewportWidth: number
): number {
  if (!Number.isFinite(width)) {
    return Math.min(NAV_SIDEBAR_WIDTH_PX, navSidebarMaxWidth(viewportWidth));
  }
  return Math.round(
    Math.min(
      Math.max(width, NAV_SIDEBAR_MIN_WIDTH_PX),
      navSidebarMaxWidth(viewportWidth)
    )
  );
}

// A floating drawer slides over everything, so the only thing it must
// leave is a strip for its own left edge: the resize handle sits on that
// edge, and 48 keeps it on screen with a touch target's worth of page
// beside it to aim at, and a sliver of what is underneath so the drawer
// never reads as the whole window.
export const DRAWER_EDGE_GUTTER_PX = 48;

// A pinned drawer takes its width out of the centre column until the centre
// reaches about a phone's width. Beyond that, an intentional resize overlaps
// the centre instead of stopping: this reserve is the point where overlap
// starts, not the drawer's maximum width.
export const DRAWER_PINNED_CENTRE_MIN_PX = 320;

/** What a pinned drawer leaves the rest of the row, by left sidebar state. */
export function drawerPinnedReserve(
  navSidebarOpen: boolean,
  navSidebarWidth: number = NAV_SIDEBAR_WIDTH_PX
): number {
  return DRAWER_PINNED_CENTRE_MIN_PX + (navSidebarOpen ? navSidebarWidth : 0);
}

/**
 * The widest the drawer may be in a viewport this wide, leaving `reserve`.
 * Never below the default, so a narrow window keeps the drawer it always
 * had rather than one squeezed under its old size.
 */
export function drawerMaxWidth(viewportWidth: number, reserve: number): number {
  return Math.max(DRAWER_WIDTH_PX, viewportWidth - reserve);
}

export function clampDrawerWidth(
  width: number,
  viewportWidth: number,
  reserve: number
): number {
  if (!Number.isFinite(width)) return DRAWER_WIDTH_PX;
  return Math.round(
    Math.min(
      Math.max(width, DRAWER_MIN_WIDTH_PX),
      drawerMaxWidth(viewportWidth, reserve)
    )
  );
}
