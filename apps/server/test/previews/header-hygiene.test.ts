import { describe, expect, it } from "vitest";
import {
  buildDownstreamResponseHeaders,
  buildUpstreamRequestHeaders,
  checkFetchPolicy,
  checkServiceWorker,
  formatAuthority,
  tombstoneResponse,
  validateListenerHost,
} from "../../src/previews/header-hygiene.js";
import { getHeader, type HeaderList } from "../../src/previews/http1.js";

const proxyOrigin = "https://192.168.1.20:41000";
const target = { host: "127.0.0.1", port: 5173 };
const names = (headers: HeaderList) => headers.map(([n]) => n.toLowerCase());

describe("validateListenerHost", () => {
  const opts = {
    port: 41000,
    allowedHostnames: ["192.168.1.20", "localhost", "::1", "dispatch.lan"],
    scheme: "https" as const,
  };

  it("accepts allowed names on the bound port, canonicalizing case and IPv6", () => {
    expect(validateListenerHost("192.168.1.20:41000", opts)).toMatchObject({
      ok: true,
      authority: "192.168.1.20:41000",
    });
    expect(validateListenerHost("Dispatch.LAN:41000", opts)).toMatchObject({
      ok: true,
      authority: "dispatch.lan:41000",
    });
    expect(validateListenerHost("[::1]:41000", opts)).toMatchObject({
      ok: true,
      authority: "[::1]:41000",
    });
    expect(validateListenerHost("[0:0:0:0:0:0:0:1]:41000", opts)).toMatchObject(
      { ok: true, authority: "[::1]:41000" }
    );
  });

  it("rejects wrong ports with 421 and unknown names (DNS rebinding) with 403", () => {
    expect(validateListenerHost("192.168.1.20:41001", opts)).toMatchObject({
      ok: false,
      status: 421,
    });
    expect(validateListenerHost("localhost", opts)).toMatchObject({
      ok: false,
      status: 421,
    });
    expect(validateListenerHost("evil.example:41000", opts)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(validateListenerHost("[::2]:41000", opts)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("rejects missing, repeated and malformed Host with 400", () => {
    for (const value of [
      undefined,
      ["a:1", "b:1"],
      "",
      "user@localhost:41000",
      "localhost:41000/path",
      "local host:41000",
    ])
      expect(validateListenerHost(value, opts)).toMatchObject({
        ok: false,
        status: 400,
      });
  });

  it("brackets IPv6 authorities", () => {
    expect(formatAuthority("::1", 80)).toBe("[::1]:80");
    expect(formatAuthority("[::1]", 80)).toBe("[::1]:80");
    expect(formatAuthority("127.0.0.1", 80)).toBe("127.0.0.1:80");
  });
});

describe("checkFetchPolicy with Fetch Metadata", () => {
  const meta = (site: string, mode: string, dest: string): HeaderList => [
    ["Sec-Fetch-Site", site],
    ["Sec-Fetch-Mode", mode],
    ["Sec-Fetch-Dest", dest],
  ];

  it("allows same-origin reads and iframe/document navigations", () => {
    expect(
      checkFetchPolicy({
        method: "GET",
        headers: meta("same-origin", "cors", "empty"),
        proxyOrigin,
      }).ok
    ).toBe(true);
    for (const dest of ["iframe", "document"])
      expect(
        checkFetchPolicy({
          method: "GET",
          headers: meta("cross-site", "navigate", dest),
          proxyOrigin,
        }).ok
      ).toBe(true);
  });

  it("rejects cross-site and same-site subresource reads", () => {
    for (const site of ["cross-site", "same-site"])
      expect(
        checkFetchPolicy({
          method: "GET",
          headers: meta(site, "cors", "empty"),
          proxyOrigin,
        })
      ).toMatchObject({ ok: false, status: 403 });
    expect(
      checkFetchPolicy({
        method: "GET",
        headers: meta("cross-site", "no-cors", "script"),
        proxyOrigin,
      })
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("requires exact Origin and same-origin for writes and upgrades", () => {
    const good: HeaderList = [
      ["Origin", proxyOrigin],
      ...meta("same-origin", "cors", "empty"),
    ];
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(checkFetchPolicy({ method, headers: good, proxyOrigin }).ok).toBe(
        true
      );
    expect(
      checkFetchPolicy({
        method: "GET",
        headers: good,
        proxyOrigin,
        webSocket: true,
      }).ok
    ).toBe(true);
    expect(
      checkFetchPolicy({
        method: "POST",
        headers: [
          ["Origin", proxyOrigin],
          ...meta("same-site", "cors", "empty"),
        ],
        proxyOrigin,
      })
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      checkFetchPolicy({
        method: "POST",
        headers: meta("same-origin", "cors", "empty"),
        proxyOrigin,
      })
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      checkFetchPolicy({
        method: "GET",
        headers: [
          ["Origin", "https://evil.example"],
          ...meta("cross-site", "websocket", "empty"),
        ],
        proxyOrigin,
        webSocket: true,
      })
    ).toMatchObject({ ok: false, status: 403 });
  });
});

describe("checkFetchPolicy without Fetch Metadata (plain-HTTP LAN)", () => {
  it("allows safe reads unless a foreign Origin is present", () => {
    expect(
      checkFetchPolicy({ method: "GET", headers: [], proxyOrigin }).ok
    ).toBe(true);
    expect(
      checkFetchPolicy({
        method: "HEAD",
        headers: [["Origin", proxyOrigin]],
        proxyOrigin,
      }).ok
    ).toBe(true);
    expect(
      checkFetchPolicy({
        method: "GET",
        headers: [["Origin", "http://evil.example"]],
        proxyOrigin,
      })
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("requires an exact Origin for writes and upgrades", () => {
    expect(
      checkFetchPolicy({
        method: "POST",
        headers: [["Origin", proxyOrigin]],
        proxyOrigin,
      }).ok
    ).toBe(true);
    for (const headers of [[], [["Origin", "null"]]] as HeaderList[]) {
      expect(
        checkFetchPolicy({ method: "POST", headers, proxyOrigin })
      ).toMatchObject({ ok: false, status: 403 });
      expect(
        checkFetchPolicy({
          method: "GET",
          headers,
          proxyOrigin,
          webSocket: true,
        })
      ).toMatchObject({ ok: false, status: 403 });
    }
  });
});

it("rejects service worker script requests", () => {
  expect(checkServiceWorker([["Service-Worker", "script"]])).toMatchObject({
    ok: false,
    status: 403,
  });
  expect(checkServiceWorker([["Sec-Fetch-Dest", "serviceworker"]]).ok).toBe(
    false
  );
  expect(checkServiceWorker([["Sec-Fetch-Dest", "script"]]).ok).toBe(true);
});

describe("buildUpstreamRequestHeaders", () => {
  const incoming: HeaderList = [
    ["Host", "192.168.1.20:41000"],
    ["Cookie", "dispatch_session=secret; other=1"],
    ["Connection", "keep-alive, X-Secret-Hop"],
    ["X-Secret-Hop", "drop me"],
    ["Keep-Alive", "timeout=5"],
    ["Proxy-Authorization", "Basic abc"],
    ["TE", "trailers"],
    ["Trailer", "X-T"],
    ["Transfer-Encoding", "chunked"],
    ["Content-Length", "10"],
    ["Upgrade", "h2c"],
    ["Forwarded", "for=6.6.6.6"],
    ["X-Forwarded-For", "6.6.6.6"],
    ["X-Forwarded-Host", "evil"],
    ["Origin", proxyOrigin],
    ["Referer", `${proxyOrigin}/src/app.tsx?v=1`],
    ["Accept", "text/html"],
  ];

  it("strips cookies, hop-by-hop and spoofed forwarding headers and rewrites Host/Origin/Referer", () => {
    const out = buildUpstreamRequestHeaders(incoming, { target, proxyOrigin });
    expect(names(out)).toEqual(["host", "origin", "referer", "accept"]);
    expect(getHeader(out, "host")).toBe("127.0.0.1:5173");
    expect(getHeader(out, "origin")).toBe("http://127.0.0.1:5173");
    expect(getHeader(out, "referer")).toBe(
      "http://127.0.0.1:5173/src/app.tsx?v=1"
    );
  });

  it("leaves an IPv6 zone out of Host, Origin and Referer", () => {
    const zoned = { host: "fe80::1%eth0", port: 5173 };
    const out = buildUpstreamRequestHeaders(incoming, {
      target: zoned,
      proxyOrigin,
    });
    expect(getHeader(out, "host")).toBe("[fe80::1]:5173");
    expect(getHeader(out, "origin")).toBe("http://[fe80::1]:5173");
    expect(getHeader(out, "referer")).toBe(
      "http://[fe80::1]:5173/src/app.tsx?v=1"
    );
    const back = buildDownstreamResponseHeaders(
      [["Location", "http://[fe80::1]:5173/next"]],
      { target: zoned, proxyOrigin }
    );
    expect(getHeader(back, "location")).toBe(`${proxyOrigin}/next`);
  });

  it("drops foreign Referers and keeps foreign Origins verbatim", () => {
    const out = buildUpstreamRequestHeaders(
      [
        ["Host", "x"],
        ["Origin", "https://other.example"],
        ["Referer", "https://dispatch.lan:6767/agents/1"],
      ],
      { target, proxyOrigin }
    );
    expect(getHeader(out, "origin")).toBe("https://other.example");
    expect(getHeader(out, "referer")).toBeUndefined();
  });

  it("keeps WebSocket handshake headers only for upgrades, never Upgrade itself", () => {
    const ws: HeaderList = [
      ["Host", "x"],
      ["Connection", "Upgrade"],
      ["Upgrade", "websocket"],
      ["Sec-WebSocket-Key", "k"],
      ["Sec-WebSocket-Version", "13"],
      ["Sec-WebSocket-Protocol", "vite-hmr"],
      ["Cookie", "a=b"],
    ];
    const upgraded = buildUpstreamRequestHeaders(ws, {
      target: { host: "::1", port: 3000 },
      proxyOrigin,
      webSocket: true,
    });
    expect(names(upgraded)).toEqual([
      "host",
      "sec-websocket-key",
      "sec-websocket-version",
      "sec-websocket-protocol",
    ]);
    expect(getHeader(upgraded, "host")).toBe("[::1]:3000");
    expect(
      names(buildUpstreamRequestHeaders(ws, { target, proxyOrigin }))
    ).toEqual(["host"]);
  });
});

describe("buildDownstreamResponseHeaders", () => {
  it("strips cookies, Clear-Site-Data, HSTS and hop-by-hop; forces no-store; keeps framing policy", () => {
    const out = buildDownstreamResponseHeaders(
      [
        ["Content-Type", "text/html"],
        ["Set-Cookie", "a=1"],
        ["Set-Cookie", "b=2"],
        ["Clear-Site-Data", '"*"'],
        ["Strict-Transport-Security", "max-age=1"],
        ["Connection", "keep-alive, X-Hop"],
        ["X-Hop", "1"],
        ["Keep-Alive", "timeout=5"],
        ["Transfer-Encoding", "chunked"],
        ["Content-Length", "5"],
        ["Cache-Control", "public, max-age=600"],
        ["Alt-Svc", 'h3=":443"'],
        ["X-Frame-Options", "DENY"],
        ["Content-Security-Policy", "frame-ancestors 'none'"],
      ],
      { target, proxyOrigin }
    );
    expect(out).toEqual([
      ["Content-Type", "text/html"],
      ["X-Frame-Options", "DENY"],
      ["Content-Security-Policy", "frame-ancestors 'none'"],
      ["Cache-Control", "no-store"],
    ]);
  });

  it("strips CORS grants for any origin other than proxyOrigin", () => {
    for (const origin of ["*", "https://evil.example", "http://127.0.0.1:5173"])
      expect(
        names(
          buildDownstreamResponseHeaders(
            [
              ["Access-Control-Allow-Origin", origin],
              ["Access-Control-Allow-Credentials", "true"],
            ],
            { target, proxyOrigin }
          )
        )
      ).toEqual(["cache-control"]);
    expect(
      names(
        buildDownstreamResponseHeaders(
          [
            ["Access-Control-Allow-Origin", proxyOrigin],
            ["Access-Control-Allow-Credentials", "true"],
          ],
          { target, proxyOrigin }
        )
      )
    ).toEqual([
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "cache-control",
    ]);
  });

  it("rebases same-target Location redirects onto proxyOrigin only", () => {
    const location = (value: string) =>
      getHeader(
        buildDownstreamResponseHeaders([["Location", value]], {
          target,
          proxyOrigin,
        }),
        "location"
      );
    expect(location("http://127.0.0.1:5173/login?next=/")).toBe(
      `${proxyOrigin}/login?next=/`
    );
    expect(location("http://localhost:5173")).toBe(proxyOrigin);
    expect(location("/relative")).toBe("/relative");
    expect(location("http://127.0.0.1:5174/other")).toBe(
      "http://127.0.0.1:5174/other"
    );
    expect(location("http://127.0.0.1:51730/x")).toBe(
      "http://127.0.0.1:51730/x"
    );
    expect(location("https://accounts.example/")).toBe(
      "https://accounts.example/"
    );
  });

  it("keeps the WebSocket accept/protocol on a 101 but strips Set-Cookie", () => {
    const out = buildDownstreamResponseHeaders(
      [
        ["Upgrade", "websocket"],
        ["Connection", "Upgrade"],
        ["Sec-WebSocket-Accept", "abc"],
        ["Sec-WebSocket-Protocol", "vite-hmr"],
        ["Set-Cookie", "ws=1"],
      ],
      { target, proxyOrigin, webSocket: true }
    );
    expect(names(out)).toEqual([
      "sec-websocket-accept",
      "sec-websocket-protocol",
      "cache-control",
    ]);
  });
});

it("tombstone clears cache and storage but never cookies", () => {
  const gone = tombstoneResponse();
  expect(gone.status).toBe(410);
  const csd = getHeader(gone.headers, "clear-site-data");
  expect(csd).toBe('"cache", "storage"');
  expect(csd).not.toContain("cookies");
});
