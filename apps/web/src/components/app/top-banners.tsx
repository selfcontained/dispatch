import { useLayoutEffect, useRef } from "react";

import { ExposureBanner } from "./exposure-banner";
import { MajorUpdateBanner } from "./major-update-banner";

/** The app shell's top banners, stacked, with their total height published. */
export function TopBanners() {
  const stackRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const stack = stackRef.current;
    const shell = stack?.parentElement;
    if (!stack || !shell) return;
    // Floating drawers inherit this offset; keep their tabs and each banner's
    // action reachable even when a banner wraps or safe-area padding changes.
    const measure = () =>
      shell.style.setProperty(
        "--exposure-banner-height",
        `${stack.getBoundingClientRect().height}px`
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stack);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--exposure-banner-height");
    };
  }, []);

  return (
    <div ref={stackRef} className="flex shrink-0 flex-col">
      <ExposureBanner />
      <MajorUpdateBanner />
    </div>
  );
}
