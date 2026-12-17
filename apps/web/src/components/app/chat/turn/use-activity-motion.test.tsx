// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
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
      <div data-testid="chat-feed">
        <div data-testid="activity-wrapper">
          <div ref={reveal} data-testid="transcript">
            Progress paragraphs
          </div>
          <div ref={dock} data-testid="dock">
            Activity controls
          </div>
          <div ref={end} data-testid="end" />
        </div>
      </div>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

it("refreshes the clip when earlier content grows without scrolling or resizing the turn", () => {
  let earlierHeight = 0;
  let resize!: () => void;
  const observe = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = observe;
      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const top =
        this.dataset.testid === "dock"
          ? 400
          : this.dataset.testid === "transcript"
            ? earlierHeight
            : 0;
      const bottom =
        this.dataset.testid === "transcript" ? 1000 + earlierHeight : 480;
      return {
        x: 0,
        y: top,
        top,
        bottom,
        left: 0,
        right: 400,
        width: 400,
        height: bottom - top,
        toJSON: () => ({}),
      };
    }
  );
  render(<Reader />);
  const transcript = screen.getByTestId("transcript");
  expect(observe).toHaveBeenCalledWith(screen.getByTestId("chat-feed"));
  expect(transcript.style.clipPath).toBe("inset(0 0 600px 0)");
  earlierHeight = 145;
  act(() => resize());
  expect(transcript.style.clipPath).toBe("inset(0 0 745px 0)");
  expect(screen.getByTestId("scroll").scrollTop).toBe(0);
});
