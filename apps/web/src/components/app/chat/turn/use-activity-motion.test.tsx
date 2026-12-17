// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useReadingPosition } from "./use-activity-motion";

const close = () => undefined;
function Reader({ open = true }: { open?: boolean }) {
  const { dock, end, reveal } = useReadingPosition(
    open ? "text" : null,
    false,
    close
  );
  return (
    <div data-chat-scroll data-testid="scroll">
      <div ref={reveal} data-testid="transcript">
        Progress paragraphs
      </div>
      <div ref={dock} data-testid="dock">
        Activity controls
      </div>
      <div ref={end} data-testid="end" />
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("clips expanded progress at the sticky dock, restores it at the end, and clears clipping on close", () => {
  let pinned = true;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const bounds =
        this.dataset.testid === "transcript"
          ? { top: 0, bottom: 1000 }
          : this.dataset.testid === "dock"
            ? { top: pinned ? 400 : 1000, bottom: pinned ? 480 : 1080 }
            : { top: 0, bottom: 1100 };
      return {
        ...bounds,
        x: 0,
        y: bounds.top,
        left: 0,
        right: 400,
        width: 400,
        height: bounds.bottom - bounds.top,
        toJSON: () => bounds,
      };
    }
  );
  const view = render(<Reader />);
  const transcript = screen.getByTestId("transcript");
  expect(transcript.style.clipPath).toBe("inset(0 0 600px 0)");
  pinned = false;
  fireEvent.scroll(screen.getByTestId("scroll"));
  expect(transcript.style.clipPath).toBe("inset(0 0 0px 0)");
  pinned = true;
  fireEvent.scroll(screen.getByTestId("scroll"));
  expect(transcript.style.clipPath).toBe("inset(0 0 600px 0)");
  view.rerender(<Reader open={false} />);
  expect(transcript.style.clipPath).toBe("");
});
