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
function Reader({ result = false }: { result?: boolean }) {
  const { dock, end, reveal, back, canScroll, jump } = useReadingPosition(
    "text",
    false,
    close
  );
  return (
    <div data-chat-scroll data-testid="chat-scroll">
      <div ref={reveal} data-testid="reader">
        <div>
          Progress paragraphs
          {result && (
            <div data-answer-start data-testid="answer">
              Long final answer
            </div>
          )}
        </div>
      </div>
      <div ref={dock}>
        {canScroll && (
          <button onClick={jump}>
            {back ? (result ? "Result" : "Latest") : "Start"}
          </button>
        )}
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

it("jumps to the beginning of a multi-screen final answer after earlier progress", () => {
  const setHeight = dimensions();
  setHeight(2000);
  let readerTop = 10;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const top =
        this.dataset.testid === "answer"
          ? readerTop + 700
          : this.dataset.testid === "chat-scroll"
            ? 100
            : readerTop;
      return {
        x: 0,
        y: top,
        top,
        bottom: top + 200,
        left: 0,
        right: 400,
        width: 400,
        height: 200,
        toJSON: () => ({}),
      };
    }
  );
  render(<Reader result />);
  const chat = screen.getByTestId("chat-scroll");
  chat.scrollTop = 200;
  chat.scrollTo = vi.fn();
  const reader = screen.getByTestId("reader");
  reader.scrollTop = 100;
  reader.scrollTo = vi.fn();
  fireEvent.scroll(reader);
  fireEvent.click(screen.getByRole("button", { name: "Result" }));
  expect(reader.scrollTo).toHaveBeenCalledWith(
    expect.objectContaining({ top: 800 })
  );
  expect(chat.scrollTo).toHaveBeenCalledWith(
    expect.objectContaining({ top: 106 })
  );
  vi.mocked(chat.scrollTo).mockClear();
  readerTop = 150;
  fireEvent.click(screen.getByRole("button", { name: "Result" }));
  expect(chat.scrollTo).not.toHaveBeenCalled();
});

it("offers navigation only after the output outgrows the reader", () => {
  const setHeight = dimensions();
  setHeight(100);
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
  expect(screen.queryByRole("button")).toBeNull();
  setHeight(500);
  act(() => resize());
  expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
});

it("keeps Start scrollback when the reader overflows by only 14px and then grows", () => {
  const setHeight = dimensions();
  setHeight(214);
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
  reader.scrollTop = 14;
  fireEvent.scroll(reader);
  reader.scrollTo = vi.fn().mockImplementation((options: ScrollToOptions) => {
    reader.scrollTop = options.top ?? 0;
    fireEvent.scroll(reader);
  });
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(reader.scrollTop).toBe(0);
  expect(screen.getByRole("button", { name: "Latest" })).toBeTruthy();
  setHeight(370);
  act(() => resize());
  expect(reader.scrollTop).toBe(0);
  expect(screen.getByRole("button", { name: "Latest" })).toBeTruthy();
});
