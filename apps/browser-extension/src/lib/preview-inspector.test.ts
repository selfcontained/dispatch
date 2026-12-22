// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { renderPreviewCrop } from "./preview-capture";
import {
  CaptureError,
  CONNECT,
  capture,
  inspect,
  installPreviewInspector,
  trustedOrigins,
} from "./preview-inspector";

vi.mock("./preview-capture", () => ({ renderPreviewCrop: vi.fn() }));
vi.mock("./preview-assets", () => ({ warmCaptureAssets: vi.fn() }));

it("omits custom textbox drafts from the element details sent with a crop", () => {
  document.body.innerHTML = `<section>Message
    <draft-editor role="textbox">private</draft-editor>
  </section>`;
  const section = document.querySelector("section")!;
  const shadow = section
    .querySelector("draft-editor")!
    .attachShadow({ mode: "open" });
  shadow.innerHTML = "<span>secret</span>";
  const hit = vi.spyOn(document, "elementFromPoint");
  try {
    for (const node of [section, shadow.querySelector("span")!]) {
      hit.mockReturnValue(node);
      const result = inspect(document, { x: 10, y: 20 }, true);
      expect(result.element?.text).toBe(node === section ? "Message" : "");
    }
  } finally {
    hit.mockRestore();
  }
});

it("only collects text and locators on selection and omits form values and editable content", () => {
  document.body.innerHTML = `<section data-testid="address">Address
    <input value="secret"><textarea>private</textarea><span contenteditable>draft</span>
    <script>ignored</script></section>`;
  const section = document.querySelector("section")!;
  vi.spyOn(document, "elementFromPoint").mockReturnValue(section);
  const point = { x: 10, y: 20 };
  expect(inspect(document, point, false).element).toBeUndefined();
  const { element } = inspect(document, point, true);
  expect(element).toMatchObject({
    selector: "[data-testid='address']",
    text: "Address",
    xpath: "//*[@data-testid='address']",
  });
  expect(JSON.stringify(element)).not.toMatch(/private|secret|draft|ignored/);
  vi.restoreAllMocks();
});

it("reads a space-separated list of trusted origins", () => {
  expect(
    trustedOrigins(" https://a.example:6767  http://10.0.0.2:6767 ")
  ).toEqual(["https://a.example:6767", "http://10.0.0.2:6767"]);
  expect(trustedOrigins(null)).toEqual([]);
});

it("answers a trusted parent once even when the page has its own copy", () => {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const parentSpy = vi.spyOn(window, "parent", "get").mockReturnValue(parent);
  const topSpy = vi.spyOn(window, "top", "get").mockReturnValue(parent);
  const injected = installPreviewInspector(["https://dispatch.example"]);
  const appCopy = vi.fn();
  window.addEventListener("message", appCopy);
  try {
    const { port1, port2 } = new MessageChannel();
    const readies: unknown[] = [];
    port1.onmessage = ({ data }) => readies.push(data);
    const message = (origin: string) =>
      new MessageEvent("message", {
        data: CONNECT,
        origin,
        source: parent,
        ports: [port2],
      });
    window.dispatchEvent(message("https://evil.example"));
    expect(appCopy).toHaveBeenCalledOnce();
    window.dispatchEvent(message("https://dispatch.example"));
    expect(appCopy).toHaveBeenCalledOnce();
  } finally {
    injected();
    window.removeEventListener("message", appCopy);
    parentSpy.mockRestore();
    topSpy.mockRestore();
  }
});

it("reports why a capture failed without the page's URLs", async () => {
  const request = {
    rect: { x: 0, y: 0, width: 10, height: 10 },
    viewport: { width: 100, height: 100 },
  };
  const render = vi.mocked(renderPreviewCrop);
  render.mockRejectedValueOnce(
    new Error('No "color" for https://app.test/orders?token=1 here')
  );
  expect(await capture(document, request)).toEqual({
    image: null,
    failure: 'render: No "color" for [url] here',
  });
  render.mockRejectedValueOnce(
    new CaptureError("viewport", "Preview selection unavailable")
  );
  expect(await capture(document, request)).toEqual({
    image: null,
    failure: "viewport: Preview selection unavailable",
  });
});
