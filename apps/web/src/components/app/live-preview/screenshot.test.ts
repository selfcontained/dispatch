import { afterEach, expect, it, vi } from "vitest";
import { captureSelection, cropRect } from "./screenshot";

const viewport = { width: 800, height: 600 };
const pin = { x: 785, y: 24, width: 0, height: 0 };

function png(width: number, height: number) {
  const header = new DataView(new ArrayBuffer(33));
  header.setUint32(0, 0x89504e47);
  header.setUint32(4, 0x0d0a1a0a);
  header.setUint32(8, 13);
  header.setUint32(12, 0x49484452);
  header.setUint32(16, width);
  header.setUint32(20, height);
  return new Blob([header], { type: "image/png" });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the context inside small viewports and rounds fractional boxes", () => {
  expect(cropRect({ width: 320, height: 180 }, { ...pin, x: 10 })).toEqual({
    x: 0,
    y: 0,
    width: 320,
    height: 180,
  });
  expect(
    cropRect(viewport, { x: 720.4, y: 581.5, width: 79.6, height: 18.5 })
  ).toEqual({ x: 720, y: 581, width: 80, height: 19 });
});

it("re-encodes a bounded crop and puts the ring on the actual tap at the viewport edge", async () => {
  const capture = vi.fn().mockResolvedValue({ image: png(720, 440) });
  const bitmap = { width: 720, height: 440, close: vi.fn() };
  const ctx = {
    drawImage: vi.fn(),
    stroke: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
  };
  const encoded = new Blob(["clean"], { type: "image/png" });
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap));
  vi.stubGlobal("document", {
    createElement: () => ({
      getContext: () => ctx,
      toBlob: (done: BlobCallback) => done(encoded),
    }),
  });
  expect(await captureSelection(capture, viewport, pin)).toBe(encoded);
  expect(capture).toHaveBeenCalledWith({
    rect: { x: 440, y: 0, width: 360, height: 220 },
    viewport,
  });
  expect(ctx.arc).toHaveBeenCalledWith(690, 48, 20, 0, Math.PI * 2);
  expect(bitmap.close).toHaveBeenCalledOnce();
});

it("drops unexpected or oversized frame data before decoding", async () => {
  const decode = vi.fn();
  vi.stubGlobal("createImageBitmap", decode);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const image of [
    new Blob(["not an image"]),
    new Blob([new Uint8Array(40)], { type: "image/png" }),
    png(0, 0),
    png(6000, 4000),
    png(720, 720),
    png(1080, 660),
  ]) {
    expect(
      await captureSelection(async () => ({ image }), viewport, pin)
    ).toBeNull();
    expect(warn).toHaveBeenLastCalledWith(
      "Markup capture failed (encoding: Unusable image)"
    );
  }
  expect(decode).not.toHaveBeenCalled();
});

it("logs why the page returned no image", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failure = "timeout: No image in 5000ms";
  expect(
    await captureSelection(
      async () => ({ image: null, failure }),
      viewport,
      pin
    )
  ).toBeNull();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(`Markup capture failed (${failure})`);
});
