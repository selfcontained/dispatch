import type {
  CaptureRequest,
  CaptureResult,
} from "@dispatch/browser-extension/src/lib/preview-inspector";
import type { Point, Rect } from "./inspect";

type Viewport = CaptureRequest["viewport"];

// The page can change immediately after selection. Ask it for only the
// selected pixels, with enough surrounding context to identify a pin.
export function cropRect(viewport: Viewport, selection: Rect): Rect {
  const { x, y, width, height } = selection;
  const point = !width && !height;
  const w = point ? Math.min(360, viewport.width) : Math.round(width);
  const h = point ? Math.min(220, viewport.height) : Math.round(height);
  return {
    x: Math.max(
      0,
      Math.min(viewport.width - w, Math.round(point ? x - w / 2 : x))
    ),
    y: Math.max(
      0,
      Math.min(viewport.height - h, Math.round(point ? y - h / 2 : y))
    ),
    width: w,
    height: h,
  };
}

// A preview is untrusted. Bound dimensions before decoding, and re-encode
// pixels ourselves so neither metadata nor arbitrary file bytes are forwarded.
async function encodeCrop(png: Blob, rect: Rect, pin?: Point) {
  if (png.type !== "image/png" || png.size > 10 * 1024 * 1024 || png.size < 33)
    return null;
  const header = new DataView(await png.slice(0, 24).arrayBuffer());
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452 ||
    !width ||
    !height ||
    width > 1600 ||
    height > 1600 ||
    width > rect.width * 2 ||
    height > rect.height * 2 ||
    Math.abs(width * rect.height - height * rect.width) >
      rect.width + rect.height
  )
    return null;

  const bitmap = await createImageBitmap(png);
  try {
    if (bitmap.width !== width || bitmap.height !== height) return null;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    if (pin) {
      const scale = width / rect.width;
      ctx.beginPath();
      ctx.arc(
        (pin.x - rect.x) * scale,
        ((pin.y - rect.y) * height) / rect.height,
        10 * scale,
        0,
        2 * Math.PI
      );
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 5 * scale;
      ctx.stroke();
      ctx.strokeStyle = "#dc2626";
      ctx.lineWidth = 3 * scale;
      ctx.stroke();
    }
    return new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png")
    );
  } finally {
    bitmap.close();
  }
}

export async function captureSelection(
  capture: (request: CaptureRequest) => Promise<CaptureResult>,
  viewport: Viewport,
  selection: Rect
) {
  const rect = cropRect(viewport, selection);
  let failure: string | undefined;
  try {
    const result = await capture({ rect, viewport });
    failure = result.failure;
    if (result.image) {
      failure = "encoding: Unusable image";
      const image = await encodeCrop(
        result.image,
        rect,
        selection.width ? undefined : selection
      );
      if (image) return image;
    }
  } catch {
    // A rejected render or unavailable decoder must never block a note.
  }
  // The note only says "Capture failed", so leave the reason here.
  console.warn(`Markup capture failed (${failure ?? "unknown"})`);
  return null;
}
