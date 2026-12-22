// @vitest-environment happy-dom
import html2canvas from "html2canvas";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderPreviewCrop } from "./preview-capture";

vi.mock("html2canvas", () => ({ default: vi.fn() }));

const viewport = { width: 1000, height: 800 };
const rect = { x: 120, y: 30, width: 350, height: 200 };
const render = vi.mocked(html2canvas);

beforeEach(() => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(viewport.width);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(viewport.height);
  vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(3);
  const canvas = document.createElement("canvas");
  canvas.toBlob = (done, type) => done(new Blob(["crop"], { type }));
  render.mockResolvedValue(canvas);
});

afterEach(() => {
  vi.restoreAllMocks();
  render.mockReset();
});

it("renders the selected scrolled region as a bounded PNG", async () => {
  vi.spyOn(window, "scrollX", "get").mockReturnValue(50);
  vi.spyOn(window, "scrollY", "get").mockReturnValue(380);
  const png = await renderPreviewCrop(document, rect, viewport);
  expect(png.type).toBe("image/png");
  expect(render.mock.calls[0][1]).toMatchObject({
    x: 170,
    y: 410,
    width: 350,
    height: 200,
    scale: 2,
  });
  await renderPreviewCrop(document, { x: 0, y: 0, ...viewport }, viewport);
  expect(render.mock.calls[1][1]?.scale).toBe(1.6);
});

it("rejects invalid bounds and stale viewports before cloning", async () => {
  for (const invalid of [
    { x: -1 },
    { y: NaN },
    { width: Infinity },
    { height: 0 },
    { y: 0.5 },
    { width: 881 },
    { height: 771 },
  ]) {
    await expect(
      renderPreviewCrop(document, { ...rect, ...invalid }, viewport)
    ).rejects.toThrow();
  }
  await expect(
    renderPreviewCrop(document, rect, { ...viewport, width: 998 })
  ).rejects.toThrow();
  expect(render).not.toHaveBeenCalled();
  await renderPreviewCrop(document, rect, { width: 999, height: 801 });
  expect(render).toHaveBeenCalledOnce();
});

it("excludes nested frames and opted-out elements, and hides sensitive fields only in the clone", async () => {
  await renderPreviewCrop(document, rect, viewport);
  const { ignoreElements, onclone } = render.mock.calls[0][1]!;
  const clone = document.implementation.createHTMLDocument();
  clone.body.innerHTML = `
    <iframe hidden></iframe><div data-html2canvas-ignore></div>
    <input type="password" value="secret"><textarea>draft</textarea>
    <select><option>secret</option></select>
    <div contenteditable><b style="visibility:visible!important">private</b></div><span>Visible</span>`;
  const [frame, ignored, input, textarea, select, editor, label] =
    clone.body.children;
  expect(ignoreElements!(frame)).toBe(true);
  expect(ignoreElements!(ignored)).toBe(true);
  expect(ignoreElements!(label)).toBe(false);
  onclone!(clone, clone.documentElement);
  for (const field of [
    input,
    textarea,
    select,
    editor,
    editor.firstElementChild,
  ])
    expect((field as HTMLElement).style.visibility).toBe("hidden");
  expect(label.hasAttribute("style")).toBe(false);
  expect(clone.head.textContent).toContain("animation: none");
});

it("restores the live page's image styles when rendering fails", async () => {
  render.mockImplementationOnce(async () => {
    expect(document.head.textContent).toContain("display: inline");
    throw new Error("render failed");
  });
  await expect(renderPreviewCrop(document, rect, viewport)).rejects.toThrow(
    "render failed"
  );
  expect(document.head.textContent).not.toContain("display: inline");
});
