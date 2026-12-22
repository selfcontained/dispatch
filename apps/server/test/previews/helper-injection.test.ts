import { Readable } from "node:stream";
import { buffer, text } from "node:stream/consumers";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  findInsertion,
  helperTag,
  HELPER_PATH,
  injectedResponseHeaders,
  injectHelper,
  isDocumentNavigation,
  planInjection,
  restrictAcceptEncoding,
} from "../../src/previews/helper-injection.js";

const TAG = helperTag(["https://dispatch.example:6767"]);

async function rewrite(
  chunks: Array<string | Buffer>,
  headers: Array<[string, string]> = [["Content-Type", "text/html"]]
) {
  const plan = planInjection({ status: 200, headers });
  expect(plan).not.toBeNull();
  return text(
    injectHelper(
      Readable.from(
        chunks.map((c) => (typeof c === "string" ? Buffer.from(c) : c))
      ),
      plan!,
      TAG
    )
  );
}

describe("helperTag", () => {
  it("names the helper path and only serialized http(s) origins, escaped", () => {
    expect(TAG).toBe(
      `<script src="${HELPER_PATH}" data-dispatch-origin="https://dispatch.example:6767" data-dispatch-injected></script>`
    );
    expect(
      helperTag([
        "http://10.0.0.2:5173",
        'https://x.example"><script>',
        "javascript:alert(1)",
        "https://x.example/path",
        "*",
      ])
    ).toContain('data-dispatch-origin="http://10.0.0.2:5173"');
  });
});

describe("findInsertion", () => {
  const at = (html: string, final = true) => {
    const index = findInsertion(html, final);
    return index === null
      ? null
      : html.slice(0, index) + "|" + html.slice(index);
  };

  it("goes right after <head>, past doctype, comments and <html>", () => {
    expect(
      at(
        '<!doctype html>\n<!-- <head> --><html lang="en"><head data-x=">"><title>'
      )
    ).toBe(
      '<!doctype html>\n<!-- <head> --><html lang="en"><head data-x=">">|<title>'
    );
    expect(at("\xef\xbb\xbf<HEAD><meta charset=utf-8>")).toBe(
      "\xef\xbb\xbf<HEAD>|<meta charset=utf-8>"
    );
  });

  it("goes where head would open in a document without one", () => {
    expect(at("<!DOCTYPE html><html><body>hi")).toBe(
      "<!DOCTYPE html><html>|<body>hi"
    );
    expect(at("<p>fragment")).toBe("|<p>fragment");
    expect(at("<header>x")).toBe("|<header>x");
    expect(at("plain text")).toBe("|plain text");
    expect(at("")).toBe("|");
  });

  it("waits for more bytes rather than guessing mid-tag", () => {
    for (const prefix of [
      "<!do",
      "<!-- x",
      "<ht",
      "<html",
      "<html lang",
      "<he",
      "<head cl",
    ])
      expect(findInsertion(prefix, false)).toBeNull();
    expect(at("<html lang", true)).toBe("|<html lang");
  });
});

describe("injectHelper", () => {
  it("inserts once into a document streamed across chunk boundaries", async () => {
    const out = await rewrite([
      "<!doctype html><ht",
      "ml><he",
      "ad>",
      "<title>x</title></head><body>",
      "<p>more</p>",
    ]);
    expect(out).toBe(
      `<!doctype html><html><head>${TAG}<title>x</title></head><body><p>more</p>`
    );
  });

  it("handles a document with no head", async () => {
    expect(await rewrite(["<body><p>hi</p></body>"])).toBe(
      `${TAG}<body><p>hi</p></body>`
    );
  });

  it("leaves a page's own helper copy in place (the injected one runs first)", async () => {
    const own =
      '<script src="/dispatch-preview.js" data-dispatch-origin="https://dispatch.example:6767"></script>';
    const out = await rewrite([`<html><head>${own}</head>`]);
    expect(out).toBe(`<html><head>${TAG}${own}</head>`);
    expect(out.indexOf(TAG)).toBeLessThan(out.indexOf(own));
  });

  it("stops holding bytes back once the scan cap is reached", async () => {
    const big = `<!--${"x".repeat(70 * 1024)}`;
    const out = await rewrite([big, "-->rest"]);
    expect(out).toBe(`${TAG}${big}-->rest`);
  });

  it.each([
    ["gzip", (b: Buffer) => zlib.gzipSync(b)],
    ["deflate", (b: Buffer) => zlib.deflateSync(b)],
    ["deflate", (b: Buffer) => zlib.deflateRawSync(b)],
    ["br", (b: Buffer) => zlib.brotliCompressSync(b)],
  ])("decodes a %s response", async (encoding, encode) => {
    const body = encode(Buffer.from("<html><head><title>é</title></head>"));
    const out = await rewrite(
      [body.subarray(0, 5), body.subarray(5)],
      [
        ["Content-Type", "text/html; charset=utf-8"],
        ["Content-Encoding", encoding],
      ]
    );
    expect(out).toBe(`<html><head>${TAG}<title>é</title></head>`);
  });

  it("leaves a UTF-16 document untouched", async () => {
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("<html><head>", "utf16le"),
    ]);
    const out = await buffer(
      injectHelper(Readable.from([body]), { decode: null }, TAG)
    );
    expect(out.equals(body)).toBe(true);
  });
});

describe("planInjection", () => {
  const plan = (status: number, headers: Array<[string, string]>) =>
    planInjection({ status, headers });

  it("rewrites only readable text/html bodies", () => {
    expect(plan(200, [["Content-Type", "text/html; charset=UTF-8"]])).toEqual({
      decode: null,
    });
    expect(plan(404, [["Content-Type", "text/html"]])).not.toBeNull();
    for (const type of [
      "application/json",
      "text/javascript",
      "text/css",
      "image/png",
      "application/xhtml+xml",
      "text/plain",
    ])
      expect(plan(200, [["Content-Type", type]])).toBeNull();
    expect(plan(200, [])).toBeNull();
    expect(plan(204, [["Content-Type", "text/html"]])).toBeNull();
    expect(plan(304, [["Content-Type", "text/html"]])).toBeNull();
    expect(plan(206, [["Content-Type", "text/html"]])).toBeNull();
    expect(
      plan(200, [["Content-Type", "text/html; charset=utf-16"]])
    ).toBeNull();
    expect(
      plan(200, [
        ["Content-Type", "text/html"],
        ["Content-Disposition", "attachment; filename=a.html"],
      ])
    ).toBeNull();
    expect(
      plan(200, [
        ["Content-Type", "text/html"],
        ["Content-Encoding", "compress"],
      ])
    ).toBeNull();
    expect(
      plan(200, [
        ["Content-Type", "text/html"],
        ["Content-Encoding", "gzip, br"],
      ])
    ).toBeNull();
    expect(
      plan(200, [
        ["Content-Type", "text/html"],
        ["Content-Encoding", "gzip"],
      ])?.decode
    ).toBeTypeOf("function");
  });

  it("drops encoding, length and validators once the body changes", () => {
    expect(
      injectedResponseHeaders([
        ["Content-Type", "text/html"],
        ["Content-Encoding", "gzip"],
        ["Content-Length", "10"],
        ["ETag", '"a"'],
        ["Last-Modified", "Tue, 22 Dec 2026 10:00:00 GMT"],
        ["Expires", "Wed, 23 Dec 2026 10:00:00 GMT"],
        ["Content-Security-Policy", "script-src 'self'"],
      ])
    ).toEqual([
      ["Content-Type", "text/html"],
      ["Content-Security-Policy", "script-src 'self'"],
    ]);
  });
});

describe("isDocumentNavigation", () => {
  it("takes GET document and iframe navigations, not fetches or subresources", () => {
    const nav = (method: string, headers: Array<[string, string]>) =>
      isDocumentNavigation(method, headers);
    expect(
      nav("GET", [
        ["Sec-Fetch-Mode", "navigate"],
        ["Sec-Fetch-Dest", "iframe"],
      ])
    ).toBe(true);
    expect(
      nav("GET", [
        ["Sec-Fetch-Mode", "navigate"],
        ["Sec-Fetch-Dest", "document"],
      ])
    ).toBe(true);
    expect(
      nav("POST", [
        ["Sec-Fetch-Mode", "navigate"],
        ["Sec-Fetch-Dest", "iframe"],
      ])
    ).toBe(false);
    expect(nav("HEAD", [["Accept", "text/html"]])).toBe(false);
    expect(
      nav("GET", [
        ["Sec-Fetch-Mode", "cors"],
        ["Sec-Fetch-Dest", "empty"],
        ["Accept", "text/html"],
      ])
    ).toBe(false);
    expect(
      nav("GET", [
        ["Sec-Fetch-Mode", "no-cors"],
        ["Sec-Fetch-Dest", "script"],
      ])
    ).toBe(false);
    // Plain-HTTP LAN: no Fetch Metadata. Only a real navigation qualifies.
    const lanNav: Array<[string, string]> = [
      ["Upgrade-Insecure-Requests", "1"],
      ["Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"],
    ];
    expect(nav("GET", lanNav)).toBe(true);
    expect(
      nav("GET", [["Accept", "text/html,application/xhtml+xml;q=0.9"]])
    ).toBe(false);
    expect(
      nav("GET", [
        ["Upgrade-Insecure-Requests", "1"],
        ["Accept", "*/*"],
      ])
    ).toBe(false);
    // Fragment fetches (Turbo, htmx, XHR) without Fetch Metadata.
    expect(
      nav("GET", [
        [
          "Accept",
          "text/vnd.turbo-stream.html, text/html, application/xhtml+xml",
        ],
      ])
    ).toBe(false);
    expect(
      nav("GET", [
        ["Accept", "text/html, */*"],
        ["HX-Request", "true"],
      ])
    ).toBe(false);
    expect(nav("GET", [...lanNav, ["HX-Request", "true"]])).toBe(false);
    expect(
      nav("GET", [...lanNav, ["X-Requested-With", "XMLHttpRequest"]])
    ).toBe(false);
  });

  it("asks upstream only for encodings the rewrite can decode", () => {
    const out = restrictAcceptEncoding([
      ["Accept", "text/html"],
      ["Accept-Encoding", "gzip, deflate, br, zstd, compress;q=0.1"],
    ]);
    expect(out[0]).toEqual(["Accept", "text/html"]);
    expect(out[1][1]).toMatch(/^gzip, deflate, br(, zstd)?$/);
    expect(restrictAcceptEncoding([["Accept-Encoding", "compress"]])).toEqual(
      []
    );
  });
});
