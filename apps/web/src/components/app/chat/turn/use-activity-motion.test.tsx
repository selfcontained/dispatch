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
function Reader() {
  const { dock, end, reveal, back, jump } = useReadingPosition(
    "text",
    false,
    close
  );
  return (
    <div data-chat-scroll data-testid="chat-scroll">
      <div ref={reveal} data-testid="reader">
        <div>Progress paragraphs</div>
      </div>
      <div ref={dock}>
        <button onClick={jump}>{back ? "Latest" : "Start"}</button>
      </div>
      <div ref={end} />
      <div data-testid="attachment">Image attachment</div>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function dimensions() {
  let height = 1000;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.dataset.testid === "reader" ? height : 1200;
    }
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  return (next: number) => {
    height = next;
  };
}

it("scrolls progress inside the reader while leaving the chat and attachments in normal flow", () => {
  dimensions();
  render(<Reader />);
  const reader = screen.getByTestId("reader");
  const chat = screen.getByTestId("chat-scroll");
  reader.scrollTo = vi.fn();
  expect(reader.scrollTop).toBe(1000);
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(reader.scrollTo).toHaveBeenCalledWith(
    expect.objectContaining({ top: 0 })
  );
  reader.scrollTop = 100;
  fireEvent.scroll(reader);
  fireEvent.click(screen.getByRole("button", { name: "Latest" }));
  expect(reader.scrollTo).toHaveBeenLastCalledWith(
    expect.objectContaining({ top: 1000 })
  );
  expect(chat.scrollTop).toBe(0);
  expect(reader.style.clipPath).toBe("");
  expect(screen.getByTestId("attachment").previousElementSibling).not.toBe(
    reader
  );
});

it("follows new text at the end and preserves the reader's place while reviewing earlier text", () => {
  const setHeight = dimensions();
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  render(<Reader />);
  const reader = screen.getByTestId("reader");
  setHeight(1200);
  act(() => resize());
  expect(reader.scrollTop).toBe(1200);
  reader.scrollTop = 100;
  fireEvent.scroll(reader);
  setHeight(1400);
  act(() => resize());
  expect(reader.scrollTop).toBe(100);
  expect(screen.getByRole("button", { name: "Latest" })).toBeTruthy();
});
