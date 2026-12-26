import type { Frame } from "@playwright/test";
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
    return (rect = { x: 0, y: 0, ...viewport }) =>
      new Promise<{ image: Blob | null; failure?: string }>((resolve) => {
        port1.onmessage = ({ data }) => {
          if (data.id === id) resolve(data);
        };
        port1.postMessage({ id: ++id, capture: { viewport, rect } });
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
        <test-editor style="background:none">private</test-editor>
        <div contenteditable style="background:none"><test-card></test-card></div>
        <script>
          customElements.define("test-card", class extends HTMLElement {
            connectedCallback() {
              this.attachShadow({mode:"open"}).innerHTML =
                '<span style="display:block;height:20px;background:red;visibility:visible!important">private</span>';
            }
          });
          customElements.define("test-editor", class extends HTMLElement {
            connectedCallback() {
              this.attachShadow({mode:"open"}).innerHTML =
                this.matches("[contenteditable], [role]")
                  ? '<span style="display:block;background:red;visibility:visible!important">private</span>'
                  : '<input value="private" style="display:block;width:100%;height:20px;border:0;background:red">';
            }
          });
        </script>
  `
  );
  const counts = await capture.evaluate(async (take) => {
    const { image: png } = await take();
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

const modernColors = [
  "color-mix(in srgb, red 35%, blue)",
  "oklch(0.7 0.2 140)",
  "oklab(0.6 0.15 0.05)",
  "lab(60% 40 20)",
  "lch(60% 50 40)",
  "color(srgb 0.9 0.4 0.1)",
];

test("captures modern CSS colors inside and outside the selection", async ({
  page,
  baseURL,
}) => {
  const { capture } = await openPreview(
    page,
    baseURL,
    `<style>body { margin: 0 } div { height: 20px }</style>
     ${modernColors.map((css) => `<div style="background:${css}"></div>`).join("")}
     <div style="height:400px"></div>
     ${modernColors.map((css) => `<div style="border:1px solid ${css}"></div>`).join("")}`
  );
  const colors = await capture.evaluate(async (take, css) => {
    const { image: png, failure } = await take();
    if (!png) throw new Error(failure);
    const image = await createImageBitmap(png);
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const scale = image.height / 180;
    const pixel = (x: number, y: number) => [
      ...ctx.getImageData(x, y, 1, 1).data.slice(0, 3),
    ];
    const painted = css.map((_, row) => pixel(20, (row * 20 + 10) * scale));
    // The browser's own painting of each color is the reference.
    const expected = css.map((color) => {
      ctx.fillStyle = "#010203";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return pixel(0, 0);
    });
    return css.map((color, row) => ({
      color,
      painted: painted[row],
      expected: expected[row],
    }));
  }, modernColors);
  for (const { color, painted, expected } of colors) {
    expect(expected, `${color} is supported`).not.toEqual([1, 2, 3]);
    painted.forEach((value, channel) =>
      expect(
        Math.abs(value - expected[channel]),
        `${color} painted as rgb(${painted}), not rgb(${expected})`
      ).toBeLessThanOrEqual(3)
    );
  }
});

/** Take a capture and read its colors at these preview coordinates. */
function captureColors(
  capture: Awaited<ReturnType<typeof openPreview>>["capture"],
  points: Array<[x: number, y: number]>,
  rect = { x: 0, y: 0, width: 240, height: 180 }
) {
  return capture.evaluate(
    async (take, { at, rect }) => {
      const { image: png, failure } = await take(rect);
      if (!png) throw new Error(failure);
      const image = await createImageBitmap(png);
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const scale = image.height / rect.height;
      return at.map(([x, y]) =>
        [
          ...ctx
            .getImageData((x - rect.x) * scale, (y - rect.y) * scale, 1, 1)
            .data.slice(0, 3),
        ].join()
      );
    },
    { at: points, rect }
  );
}

const red = "255,0,0";
const lime = "0,255,0";
const blue = "0,0,255";
const white = "255,255,255";

// One glyph, "A": a solid square as big as the font size.
const blockFont = Buffer.from(
  "AAEAAAAKAIAAAwAgT1MvMkUhRcUAAAEoAAAAYGNtYXAADACUAAABkAAAADRnbHlmA24F4AAAAcwAAAAaaGVhZDGgthoAAACsAAAANmhoZWEHCgMiAAAA5AAAACRobXR4A+gAAAAAAYgAAAAGbG9jYQANAAAAAAHEAAAABm1heHAABAAGAAABCAAAACBuYW1lAIdKyAAAAegAAAA8cG9zdAADAAAAAAIkAAAAIAABAAAAAQAAmgX8oV8PPPUAAwPoAAAAAOdQuXEAAAAA51C5cQAA/zgD6AMgAAAAAwACAAAAAAAAAAEAAAMg/zgAAAPoAAAAAAPoAAEAAAAAAAAAAAAAAAAAAAABAAEAAAACAAQAAQAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwPoAZAABQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAPz8/PwAAAEEAQQMg/zgAAAMgAMgAAAAAAAAAAAAAAAAAAAAgAAAD6AAAAAAAAAAAAAIAAAADAAAAFAADAAEAAAAUAAQAIAAAAAQABAABAAAAQf//AAAAQf///8AAAQAAAAAAAAAAAA0AAAABAAD/OAPoAyAAAwAAFREhEQPoyAPo/BgAAAAAAAAEADYAAQAAAAAAAQABAAAAAQAAAAAAAgABAAEAAwABBAkAAQACAAIAAwABBAkAAgACAARCUgBCAFIAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
  "base64"
);

test("captures without downloading the page's assets again", async ({
  page,
  baseURL,
}) => {
  const counts: Record<string, number> = {};
  // Later requests hang, so a capture that needs one can't look right.
  const serve = async (
    name: string,
    contentType: string,
    body: string | Buffer,
    answers = 1
  ) => {
    counts[name] = 0;
    await page.route(`**/capture-assets/${name}`, (route) => {
      if (++counts[name] <= answers)
        return route.fulfill({
          contentType,
          headers: { "cache-control": "no-store" },
          body,
        });
    });
  };
  const svg = (fill: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="30"><rect width="240" height="30" fill="${fill}"/></svg>`;
  await serve(
    "page.css",
    "text/css",
    `@import url("nested/font.css");
     body { margin: 0 } div { height: 30px } img { display: block; height: 30px }
     .box { background: lime }`
  );
  await serve(
    "nested/font.css",
    "text/css",
    `@font-face { font-family: Block; src: url("block.ttf") }
     .text { font: 30px/30px Block; color: blue }`
  );
  // The page loads the font, then Markup fetches its bytes once.
  await serve("nested/block.ttf", "font/ttf", blockFont, 2);
  await serve("icon.svg", "image/svg+xml", svg("red"));
  await serve("photo.svg", "image/svg+xml", svg("blue"));
  await page.route("**/capture-assets/pending.svg", () => {});
  const { capture, frame } = await openPreview(
    page,
    baseURL,
    `<link rel="stylesheet" href="/capture-assets/page.css">
     <div class="box"></div>
     <div class="text">AAAA</div>
     <x-icon></x-icon>
     <img src="/capture-assets/photo.svg">
     <script>
       customElements.define("x-icon", class extends HTMLElement {
         connectedCallback() {
           this.attachShadow({ mode: "open" }).innerHTML =
             '<img style="display:block" src="/capture-assets/icon.svg">';
         }
       });
     </script>`
  );
  // An image the page itself is still waiting for must not hold it up.
  await frame.evaluate(() => {
    const image = new Image();
    image.src = "/capture-assets/pending.svg";
    document.body.append(image);
  });
  for (let i = 0; i < 2; i++)
    expect(
      await captureColors(capture, [
        [20, 15],
        // Corners of the glyph: any other font leaves them white.
        [2, 32],
        [118, 58],
        [20, 75],
        [20, 105],
      ])
    ).toEqual([lime, blue, blue, red, blue]);
  expect(counts).toMatchObject({
    "page.css": 1,
    "nested/font.css": 1,
    "nested/block.ttf": 2,
  });
  // Cloning an image starts a request before its pixels can be swapped in.
  // It is dropped unanswered, so what counts is that both images painted.
});

test("keeps var() shorthands that browsers can't serialize", async ({
  page,
  baseURL,
}) => {
  let loads = 0;
  await page.route("**/capture-shorthand.css", (route) => {
    // The page's own load, then the source text Markup fetches once.
    if (++loads <= 2)
      return route.fulfill({
        contentType: "text/css",
        headers: { "cache-control": "no-store" },
        body: `:root { --fill: lime } body { margin: 0 }
          .linked { height: 60px; background: var(--fill); background-repeat: no-repeat }`,
      });
  });
  const { capture } = await openPreview(
    page,
    baseURL,
    `<link rel="stylesheet" href="/capture-shorthand.css">
     <style>.inline { height: 60px; background: var(--fill); background-repeat: no-repeat }</style>
     <div class="linked"></div><div class="inline"></div>`
  );
  for (let i = 0; i < 2; i++)
    expect(
      await captureColors(capture, [
        [20, 30],
        [20, 90],
      ])
    ).toEqual([lime, lime]);
  expect(loads).toBe(2);
});

test("keeps cross-origin styles and their place in the cascade", async ({
  page,
  baseURL,
}) => {
  await page.route("**/capture-theme.css", (route) =>
    route.fulfill({
      contentType: "text/css",
      body: ".early, .late, .imported { background: lime }",
    })
  );
  const theme = new URL("/capture-theme.css", baseURL);
  theme.hostname = "localhost";
  const box = (name: string) => `<div class="${name}"></div>`;
  const colors = async (head: string) => {
    const { capture } = await openPreview(
      page,
      baseURL,
      `<style>body { margin: 0 } div { height: 60px }</style>
       ${head}${box("early")}${box("late")}${box("imported")}`
    );
    return captureColors(capture, [
      [20, 30],
      [20, 90],
      [20, 150],
    ]);
  };
  const before = "<style>.early { background: red }</style>";
  const after = "<style>.late { background: blue }</style>";
  expect(
    await colors(`${before}<link rel="stylesheet" href="${theme}">${after}`)
  ).toEqual([lime, blue, lime]);
  await page.unrouteAll();
  await page.route("**/capture-theme.css", (route) =>
    route.fulfill({
      contentType: "text/css",
      body: ".early, .late, .imported { background: lime }",
    })
  );
  expect(
    await colors(`${before}<style>@import url("${theme}");</style>${after}`)
  ).toEqual([lime, blue, lime]);
});

/** Scroll to a row and read where each row on screen is, and its color. */
function showRow(frame: Frame, row: number) {
  return frame.evaluate(async (row) => {
    const rows = [...document.querySelectorAll(".row")];
    let seen = "";
    // Rows render as they appear, which moves them and starts animations.
    // Aim again until a full pass changes nothing. Three rows fill the view
    // exactly, because WebKit can leave one at the edge unrendered.
    for (;;) {
      rows[row].scrollIntoView({ block: "start", behavior: "instant" });
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done))
      );
      const animations = document.getAnimations();
      await Promise.all(animations.map(({ finished }) => finished));
      const shown = rows
        .map((el) => ({
          box: el.getBoundingClientRect(),
          color: getComputedStyle(el.firstElementChild!).backgroundColor,
        }))
        .filter(({ box }) => box.top >= 0 && box.bottom <= innerHeight)
        .map(({ box, color }) => ({
          y: Math.round(box.top + box.height / 2),
          color: color.match(/\d+/g)!.join(),
        }));
      const now = JSON.stringify([shown, animations.length]);
      if (now === seen) return shown;
      seen = now;
    }
  }, row);
}

const inPage =
  "main { position: static; width: auto; height: auto; overflow: visible }";
const fadeIn = "@keyframes show { to { opacity: 1; visibility: visible } }";

for (const [name, css] of Object.entries({
  "a plain scroller": "",
  "smooth scrolling": "main { scroll-behavior: smooth }",
  "unrendered rows":
    ".row { content-visibility: auto; contain-intrinsic-size: auto 90px }",
  "rows that animated in": `${fadeIn} .row { opacity: 0; animation: show 1ms forwards }`,
  "a scroller after a video and an SVG font":
    "main { scroll-behavior: smooth }",
  "a slotted scroller": "main { scroll-behavior: smooth }",
  "an open popover": "main:not(:popover-open) { display: none }",
  "a fixed shell over a locked page": "html, body { overflow: hidden }",
  "a page with a root one screen tall": `html { height: 100%; overflow: hidden auto } ${inPage}`,
  "a page with a body one screen tall": `html, body { height: 100% } body { overflow-x: hidden } ${inPage}`,
  "a body that scrolls itself": `html, body { height: 100%; overflow: hidden } body { overflow-y: auto } ${inPage}`,
  "a body that scrolls as a size container": `html, body { height: 100% } body { overflow: hidden auto; container-type: inline-size } ${inPage}`,
}))
  test(`captures what is on screen in ${name}`, async ({ page, baseURL }) => {
    const { capture, frame } = await openPreview(
      page,
      baseURL,
      `<style>
         body { margin: 0; background: white }
         main { position: fixed; inset: 0; width: 240px; height: 180px;
           margin: 0; padding: 0; border: 0; overflow: hidden auto }
         .row div { height: 60px }
         ${css}
       </style>
       ${name.includes("video") ? "<video></video><svg><font-face></font-face></svg>" : ""}
       <main>${Array.from(
         { length: 60 },
         (_, row) =>
           `<div class="row"><div style="background:rgb(${row * 4},${250 - row * 4},${row % 2 ? 200 : 40})"></div></div>`
       ).join("")}</main>
       <script>
         const main = document.querySelector("main");
         if (${name === "a slotted scroller"}) {
           const host = document.createElement("test-host");
           host.attachShadow({ mode: "open" }).innerHTML = "<slot></slot>";
           main.replaceWith(host);
           host.append(main);
         }
         if (${name === "an open popover"}) {
           main.popover = "manual";
           main.showPopover();
         }
       </script>`
    );
    for (const row of [0, 30, 59]) {
      const expected = await showRow(frame, row);
      const points = expected.map(({ y }): [number, number] => [120, y]);
      const colors = expected.map(({ color }) => color);
      expect(colors).toHaveLength(3);
      expect(await captureColors(capture, points)).toEqual(colors);
      // A smaller selection, as a pin or a drawn area makes.
      expect(
        await captureColors(capture, [points[1]], {
          x: 60,
          y: points[1][1] - 10,
          width: 120,
          height: 20,
        })
      ).toEqual([colors[1]]);
    }
  });

test("captures a sideways-scrolled page with vertical writing", async ({
  page,
  baseURL,
}) => {
  const { capture, frame } = await openPreview(
    page,
    baseURL,
    `<style>
       html { overflow: auto }
       body { margin: 0; writing-mode: vertical-rl }
       div { width: 120px; height: 180px; background: white }
       .on { background: lime }
     </style>
     <div></div><div></div><div class="on"></div><div></div><div></div>`
  );
  await frame.evaluate(() => scrollTo(-120, 0));
  expect(
    await captureColors(capture, [
      [60, 90],
      [180, 90],
    ])
  ).toEqual([lime, white]);
});

for (const [name, css] of Object.entries({
  "slides in": `main { width: 240px; transform: translateX(100%); opacity: 0;
      transition: transform 1000s, opacity 1000s }
    .open main { transform: none; opacity: 1 }`,
  widens: `main { width: 20px; transition: width 1000s }
    .open main { width: 240px }`,
  "fills a closing sidebar": `aside { width: 220px; transition: width 1000s }
    main { flex: 1; min-width: 0 }
    .open aside { width: 0 }`,
}))
  test(`captures the end state of a pane that ${name}`, async ({
    page,
    baseURL,
  }) => {
    const { capture, frame } = await openPreview(
      page,
      baseURL,
      `<style>
         body { display: flex; margin: 0; background: white; overflow: hidden }
         .row { content-visibility: auto; contain-intrinsic-size: auto 60px }
         .row div { height: 60px; background: lime }
         ${css}
       </style>
       <aside></aside>
       <main>${'<div class="row"><div></div></div>'.repeat(3)}</main>`
    );
    const running = await frame.evaluate(async () => {
      // Settle the closed state and render its rows first.
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done))
      );
      document.body.classList.add("open");
      return document.getAnimations().length;
    });
    expect(running).toBeGreaterThan(0);
    expect(
      await captureColors(capture, [
        [10, 90],
        [120, 90],
        [230, 90],
      ])
    ).toEqual([lime, lime, lime]);
  });

test("captures nested popovers without disturbing the page", async ({
  page,
  baseURL,
}) => {
  const { capture, frame } = await openPreview(
    page,
    baseURL,
    `<style>
       body { margin: 0; background: white }
       [popover] { inset: 0 auto auto 0; width: 80px; height: 180px; margin: 0;
         padding: 0; border: 0; background: lime }
       #submenu { left: 80px; background: blue }
       #panel { left: 160px; background: lime }
     </style>
     <button id="live">Live</button>
     <div id="menu" popover onbeforetoggle="parent.log?.('beforetoggle')" ontoggle="parent.log?.('toggle')">
       <button popovertarget="submenu" autofocus>More</button>
     </div>
     <div id="submenu" popover><button autofocus>Item</button></div>
     <dialog id="panel" popover="manual"><button>Close</button></dialog>`
  );
  const events = await frame.evaluateHandle(async () => {
    const events: string[] = [];
    document.querySelector<HTMLElement>("#menu")!.showPopover();
    document.querySelector<HTMLElement>("[popovertarget]")!.click();
    document.querySelector<HTMLElement>("#panel")!.showPopover();
    const live = document.querySelector<HTMLElement>("#live")!;
    live.focus();
    await new Promise((done) => setTimeout(done));
    addEventListener("blur", () => events.push("window blur"));
    live.addEventListener("blur", () => events.push("blur"));
    Object.assign(window, { log: (event: string) => events.push(event) });
    return events;
  });
  expect(
    await captureColors(capture, [
      [40, 150],
      [120, 150],
      [200, 150],
    ])
  ).toEqual([lime, blue, lime]);
  expect(await events.jsonValue()).toEqual([]);
  expect(await frame.evaluate(() => document.activeElement?.id)).toBe("live");
});

test("keeps private fields masked in restored content", async ({
  page,
  baseURL,
}) => {
  const { capture, frame } = await openPreview(
    page,
    baseURL,
    `<style>
       ${fadeIn}
       body { margin: 0; background: white }
       main { position: fixed; inset: 0; width: 240px; height: 180px; margin: 0;
         padding: 0; border: 0; overflow: auto; scroll-behavior: smooth }
       .row { height: 60px; content-visibility: auto; contain-intrinsic-size: auto 90px }
       .row > * { display: block; box-sizing: border-box; width: 240px; height: 60px;
         border: 0; opacity: 0; visibility: hidden; background: red;
         animation: show 1ms forwards }
       .row > p { margin: 0; background: lime }
     </style>
     <main popover="manual">
       <div class="row" style="height:600px"><p></p></div>
       <div class="row"><input value="private"></div>
       <div class="row"><div contenteditable><b style="display:block;height:60px;background:red">private</b></div></div>
       <div class="row"><p>Public</p></div>
     </main>
     <script>document.querySelector("main").showPopover()</script>`
  );
  await showRow(frame, 1);
  expect(
    await captureColors(capture, [
      [200, 30],
      [200, 90],
      [200, 150],
    ])
  ).toEqual([white, white, lime]);
});

test("each stalled capture says why and removes its own frame at the deadline", async ({
  page,
  baseURL,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  // A cross-origin sheet can't be read, so the rendering frame loads its own
  // copy. Hold that one open: it stalls before html2canvas calls onclone.
  let loads = 0;
  await page.route("**/capture-stalled.css", (route) => {
    if (++loads === 1)
      return route.fulfill({
        contentType: "text/css",
        body: "p { margin: 0 }",
      });
  });
  const sheet = new URL("/capture-stalled.css", baseURL);
  sheet.hostname = "localhost";
  const { capture, frame } = await openPreview(
    page,
    baseURL,
    `<link rel="stylesheet" href="${sheet}">
     <iframe hidden id="keep" class="html2canvas-container"></iframe>`
  );

  for (let i = 0; i < 2; i++) {
    const response = capture.evaluate((take) => take());
    await expect(frame.locator("iframe")).toHaveCount(2);
    await page.clock.runFor(5000);
    expect(await response).toEqual({
      id: i + 1,
      image: null,
      failure: "timeout: No image in 5000ms",
    });
    expect(
      await frame
        .locator("iframe")
        .evaluateAll((nodes) => nodes.map((node) => node.id))
    ).toEqual(["keep"]);
  }
});
