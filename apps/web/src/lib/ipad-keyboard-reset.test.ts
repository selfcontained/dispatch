// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { installIPadKeyboardReset } from "./ipad-keyboard-reset";

let dispose = () => {};
afterEach(() => {
  dispose();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(ua = "iPad") {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
  vi.spyOn(window, "scrollY", "get").mockReturnValue(470);
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const viewport = new EventTarget();
  Object.assign(viewport, { height: 663 });
  vi.stubGlobal("visualViewport", viewport);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(1133);
  let frame: FrameRequestCallback = () => {};
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frame = cb;
    return 1;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  dispose = installIPadKeyboardReset();
  const input = document.createElement("textarea");
  document.body.append(input);
  input.focus();
  return { scroll, viewport, input, flush: () => frame(0) };
}

it("resets after blur even when the final viewport resize is missing", () => {
  const { input, scroll, flush } = setup();
  input.blur();
  flush();
  expect(scroll).toHaveBeenCalledWith({ left: 0, top: 0, behavior: "instant" });
});

it("preserves keyboard panning during editing and focus transfer", () => {
  const { input, scroll, viewport, flush } = setup();
  viewport.dispatchEvent(new Event("resize"));
  input.blur();
  input.focus();
  flush();
  expect(scroll).not.toHaveBeenCalled();
});

it("recovers with focus retained when viewport expands", () => {
  const { scroll, viewport } = setup();
  Object.assign(viewport, { height: 1133 });
  viewport.dispatchEvent(new Event("resize"));
  expect(scroll).toHaveBeenCalledOnce();
});

it.each(["iPhone", "Desktop"])("leaves %s behavior alone", (ua) => {
  const { input, scroll, flush } = setup(ua);
  input.blur();
  flush();
  window.dispatchEvent(new Event("scroll"));
  expect(scroll).not.toHaveBeenCalled();
});

it("removes recovery listeners on cleanup", () => {
  const { scroll } = setup();
  dispose();
  window.dispatchEvent(new Event("resize"));
  expect(scroll).not.toHaveBeenCalled();
});
