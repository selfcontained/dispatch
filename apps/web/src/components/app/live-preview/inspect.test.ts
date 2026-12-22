// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  CAPTURE_READY,
  CAPTURE_TIMEOUT_MS,
  CONNECT,
} from "@dispatch/browser-extension/src/lib/preview-inspector";
import { connectInspector } from "./inspect";

const origin = "https://preview.test";
const request = {
  rect: { x: 20, y: 15, width: 32, height: 20 },
  viewport: { width: 480, height: 320 },
};

function setup() {
  const send = vi.fn();
  const port1 = {
    onmessage: undefined as undefined | ((event: { data: unknown }) => void),
    postMessage: send,
    close: vi.fn(),
  };
  const port2 = {};
  const receive = (data: unknown) => port1.onmessage!({ data });
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port1;
      port2 = port2;
    }
  );
  const connect = vi.fn();
  const frame = {
    contentWindow: { postMessage: connect },
    get contentDocument() {
      throw Error("Cross-origin access");
    },
  } as unknown as HTMLIFrameElement;
  const inspector = connectInspector(frame, origin, vi.fn());
  expect(connect).toHaveBeenCalledWith(CONNECT, origin, [port2]);
  return { inspector, send, receive };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps inspection and image replies separate and ignores stale responses", async () => {
  const { inspector, send, receive } = setup();
  receive("ready");
  receive(CAPTURE_READY);
  const hover = inspector.pick({ x: 2, y: 3 }, false);
  const detail = inspector.pick({ x: 12, y: 8 }, true);
  const image = inspector.capture(request);
  expect(await hover).toBeNull();
  expect(send).toHaveBeenLastCalledWith({ id: 3, capture: request });
  const blob = new Blob(["png"], { type: "image/png" });
  receive({ id: 1, image: blob });
  receive({ id: 3, image: blob });
  receive({
    id: 2,
    result: { url: origin + "/cart", scroll: { x: 0, y: 10 } },
  });
  expect((await image).image).toBe(blob);
  expect(await detail).toMatchObject({ url: "/cart" });
  inspector.close();
});

it("does not ask missing or older inspectors for images", async () => {
  const { inspector, send, receive } = setup();
  expect(inspector.canCapture).toBe(false);
  receive("ready");
  expect((await inspector.capture(request)).image).toBeNull();
  expect(send).not.toHaveBeenCalled();
  inspector.close();
});

it("bounds waiting and drops replies on navigation", async () => {
  vi.useFakeTimers();
  const { inspector, receive } = setup();
  receive("ready");
  receive(CAPTURE_READY);
  const lost = inspector.capture(request);
  await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS + 1000);
  expect(await lost).toEqual({ image: null, failure: "timeout: No reply" });
  const invalid = inspector.capture(request);
  receive({ id: 2, image: { fileId: 12 }, failure: "x".repeat(500) });
  expect(await invalid).toEqual({ image: null, failure: "x".repeat(200) });
  const older = inspector.capture(request);
  receive({ id: 3, image: null });
  expect(await older).toEqual({ image: null, failure: "unknown" });
  const pending = inspector.capture(request);
  inspector.close();
  expect(await pending).toEqual({ image: null, failure: "closed" });
  expect(vi.getTimerCount()).toBe(0);
});
