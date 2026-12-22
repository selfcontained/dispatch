import { expect, test, type Page } from "./fixtures";

async function openPreview(
  page: Page,
  baseURL: string | undefined,
  body: string
) {
  const preview = new URL("/capture-frame", baseURL);
  const controller = new URL("/capture-controller", baseURL);
  controller.hostname = "localhost"; // The isolated server uses 127.0.0.1.
  await page.route(controller.href, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<iframe width="240" height="180" src="${preview}"></iframe>`,
    })
  );
  await page.route(preview.href, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        ${body}
        <script src="/dispatch-preview.js" data-dispatch-origin="${controller.origin}"></script>`,
    })
  );
  await page.goto(controller.href, { waitUntil: "load" });
  const capture = await page.evaluateHandle(async (origin) => {
    const { port1, port2 } = new MessageChannel();
    const frame = document.querySelector("iframe")!;
    const viewport = { width: frame.clientWidth, height: frame.clientHeight };
    await new Promise<void>((ready) => {
      port1.onmessage = ({ data }) => {
        if (data === "dispatch:preview-capture-v1") ready();
      };
      frame.contentWindow!.postMessage("dispatch:preview-inspect-v1", origin, [
        port2,
      ]);
    });
    let id = 0;
    return () =>
      new Promise<Blob | null>((resolve) => {
        port1.onmessage = ({ data }) => {
          if (data.id === id) resolve(data.image);
        };
        port1.postMessage({
          id: ++id,
          capture: { viewport, rect: { x: 0, y: 0, ...viewport } },
        });
      });
  }, preview.origin);
  return { capture, frame: page.frame({ url: preview.href })! };
}

test("the packaged preview helper masks private controls and custom editors", async ({
  page,
  baseURL,
}) => {
  const { capture } = await openPreview(
    page,
    baseURL,
    `
        <style>
          body { margin: 0; background: white }
          button, input, textarea, div, test-editor {
            display: block; width: 100px; height: 20px; padding: 0; border: 0; background: red;
          }
          button { background: lime }
        </style>
        <button>Public</button>
        <input type="password" value="private">
        <textarea>private</textarea>
        <div contenteditable>draft</div>
        <test-editor contenteditable>draft</test-editor>
        <test-editor role="textbox">private</test-editor>
        <script>
          customElements.define("test-editor", class extends HTMLElement {
            connectedCallback() {
              this.attachShadow({mode:"open"}).innerHTML =
                '<span style="display:block;background:red;visibility:visible!important">private</span>';
            }
          });
        </script>
  `
  );
  const counts = await capture.evaluate(async (take) => {
    const png = await take();
    if (png?.type !== "image/png")
      throw new Error("Preview helper returned no PNG");
    const image = await createImageBitmap(png);
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    image.close();
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0,
      green = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 220 && data[i + 1] < 35 && data[i + 2] < 35) red++;
      if (data[i + 1] > 220 && data[i] < 35 && data[i + 2] < 35) green++;
    }
    return { red, green };
  });
  expect(counts.green).toBeGreaterThan(1000);
  expect(counts.red).toBe(0);
});

test("each stalled capture removes its own frame and styles at the deadline", async ({
  page,
  baseURL,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  const { capture, frame } = await openPreview(
    page,
    baseURL,
    `<iframe hidden id="keep" class="html2canvas-container"></iframe>`
  );
  // Hold an image open after initial load so the rendering iframe stalls
  // before html2canvas calls onclone. The page owns a separate iframe.
  await page.route("**/stalled-image.png", () => {});
  const requested = page.waitForRequest("**/stalled-image.png");
  await frame.evaluate(() => {
    const image = new Image();
    image.src = "/stalled-image.png";
    document.body.append(image);
  });
  await requested;

  for (let i = 0; i < 2; i++) {
    const response = capture.evaluate(async (take) => (await take()) === null);
    await expect(frame.locator("iframe")).toHaveCount(2);
    await expect(frame.locator("head style")).toHaveCount(1);
    await page.clock.runFor(2500);
    expect(await response).toBe(true);
    expect(await frame.locator("head style").count()).toBe(0);
    expect(
      await frame
        .locator("iframe")
        .evaluateAll((nodes) => nodes.map((node) => node.id))
    ).toEqual(["keep"]);
  }
});
