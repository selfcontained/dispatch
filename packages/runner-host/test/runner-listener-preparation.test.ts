import http from "node:http";
import * as net from "node:net";
import { Duplex, PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteRunnerService } from "../src/runners/enrolled/service.js";

vi.mock("node:net", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Both TCP hops are stream doubles. Exercise the real accept/classify/relay/
// forward code, with a deferred artifact source and an injected fake clock.
function fixture(
  install = false,
  statusCode = 200,
  endBody = true,
  completeRequest = true
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const prepared = Promise.withResolvers<void>();
  const source = { get: vi.fn(() => prepared.promise) };
  const log = { info: vi.fn(), warn: vi.fn() };
  const service = new RemoteRunnerService({ log } as never, {
    host: "127.0.0.1",
    port: 9999,
    tls: false,
  });
  const internals = service as any;
  vi.spyOn(internals, "ensureProxy").mockResolvedValue(1234);
  vi.spyOn(internals, "listenerOrigin").mockReturnValue(
    "https://controller.example:56787"
  );
  let forwardedHeaders: http.OutgoingHttpHeaders = {};
  let outboundRequest: Writable | undefined;
  let response = "";
  let incoming: http.IncomingMessage | undefined;
  const client = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      response += String(chunk);
      done();
    },
  });
  const wire = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      done();
      const parserSocket = Object.assign(
        new Duplex({
          read() {},
          write(chunk, _encoding, written) {
            wire.push(chunk);
            written();
          },
        }),
        { remotePort: 5555 }
      );
      const request = new http.IncomingMessage(parserSocket as net.Socket);
      request.method = "GET";
      request.url =
        "/api/v1/runner-artifacts/abcdef123/dispatch-runner-linux-x64.tar.gz";
      if (install) request.url = "/install";
      request.headers["x-dispatch-runner-listener"] =
        "https://attacker.example";
      request.headers["x-dispatch-runner-listener-proof"] = "forged";
      request.complete = completeRequest;
      if (completeRequest) request.push(null);
      else request.headers["content-length"] = "100";
      incoming = request;
      const reply = new http.ServerResponse(request);
      reply.assignSocket(parserSocket as net.Socket);
      internals.proxy.emit("request", request, reply);
    },
  });
  Object.assign(wire, { localPort: 5555 });
  vi.mocked(net.connect).mockImplementation((() => {
    queueMicrotask(() => wire.emit("connect"));
    return wire;
  }) as never);
  vi.spyOn(http, "request").mockImplementation(((
    options: { headers: http.OutgoingHttpHeaders },
    callback: Function
  ) => {
    forwardedHeaders = options.headers;
    const upstream = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
      final(done) {
        done();
        void source.get().then(() => {
          if (upstream.destroyed) return;
          const reply = Object.assign(new PassThrough(), {
            statusCode,
            headers: {
              "content-disposition": 'attachment; filename="runner.tar.gz"',
            },
          });
          callback(reply);
          if (endBody) reply.end("payload");
          else reply.write("payload");
        });
      },
      autoDestroy: false,
    });
    outboundRequest = upstream;
    return upstream;
  }) as never);
  internals.accept(client);
  client.push(
    Buffer.from(
      "GET /api/v1/runner-artifacts/abcdef123/dispatch-runner-linux-x64.tar.gz HTTP/1.1\r\n\r\n"
    )
  );
  return {
    client,
    service,
    forwardedHeaders: () => forwardedHeaders,
    failUpstream: (error: Error) => outboundRequest!.emit("error", error),
    finishRequestBody() {
      incoming!.complete = true;
      incoming!.push(Buffer.alloc(100));
      incoming!.push(null);
    },
    source,
    prepared,
    log,
    response: () => response,
    cleanup() {
      client.destroy();
      wire.destroy();
      service.close();
    },
  };
}

it("keeps TLS alive past the old 10 s accept deadline while the artifact source prepares", async () => {
  const f = fixture();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.source.get).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(f.client.destroyed).toBe(false);
    expect(f.response()).toBe("");
    f.prepared.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.response()).toContain("200 OK");
    expect(f.response()).toContain("payload");
  } finally {
    f.cleanup();
  }
});

it("logs and sends an explicit retry response when artifact preparation exceeds its own deadline", async () => {
  const f = fixture();
  try {
    await vi.advanceTimersByTimeAsync(60_001);
    expect(f.source.get).toHaveBeenCalledOnce();
    expect(f.log.warn).toHaveBeenCalledWith(
      "Runner artifact preparation deadline exceeded"
    );
    expect(f.response()).toContain("503 Service Unavailable");
    expect(f.response()).toContain(
      "Dispatch is still preparing the runner download. Try again in a minute."
    );
    f.prepared.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.response()).not.toContain("200 OK");
  } finally {
    f.cleanup();
  }
});

it("authenticates only this process's signed listener origin", () => {
  const service = new RemoteRunnerService();
  const other = new RemoteRunnerService();
  const origin = "https://controller.example:56787";
  const proof = (service as any).listenerOriginProof(origin).toString("hex");
  const headers = {
    "x-dispatch-runner-listener": origin,
    "x-dispatch-runner-listener-proof": proof,
  };
  try {
    expect(service.trustedListenerOrigin(headers)).toBe(origin);
    expect(
      service.trustedListenerOrigin({ "x-dispatch-runner-listener": origin })
    ).toBeUndefined();
    expect(
      service.trustedListenerOrigin({
        ...headers,
        "x-dispatch-runner-listener": "https://attacker.example",
      })
    ).toBeUndefined();
    expect(
      service.trustedListenerOrigin({
        ...headers,
        "x-dispatch-runner-listener-proof": "0".repeat(64),
      })
    ).toBeUndefined();
    expect(
      service.trustedListenerOrigin({
        ...headers,
        "x-dispatch-runner-listener-proof": "short",
      })
    ).toBeUndefined();
    expect(other.trustedListenerOrigin(headers)).toBeUndefined();
  } finally {
    service.close();
    other.close();
  }
});

it("overwrites inbound markers and signs the origin on the install hop", async () => {
  const f = fixture(true);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(
      f.service.trustedListenerOrigin(
        f.forwardedHeaders() as http.IncomingHttpHeaders
      )
    ).toBe("https://controller.example:56787");
  } finally {
    f.cleanup();
  }
});

it("logs an upstream preparation failure and sends a printable response", async () => {
  const f = fixture();
  const failure = new Error("fixture upstream failure");
  try {
    await vi.advanceTimersByTimeAsync(0);
    f.failUpstream(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.response()).toContain("502 Bad Gateway");
    expect(f.response()).toContain(
      "Dispatch is still preparing the runner download. Try again in a minute."
    );
    expect(f.log.warn).toHaveBeenCalledWith(
      "Runner listener upstream request failed",
      failure
    );
    await vi.advanceTimersByTimeAsync(60_001);
    expect(f.log.warn).toHaveBeenCalledOnce();
  } finally {
    f.cleanup();
  }
});

it("restores the short bound for a stalled non-download response after preparation", async () => {
  const f = fixture(false, 404, false);
  try {
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.client.destroyed).toBe(false);
    f.prepared.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.response()).toContain("404 Not Found");
    await vi.advanceTimersByTimeAsync(10_001);
    expect(f.client.destroyed).toBe(true);
    expect(f.log.warn).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
});

it("keeps the original 10 s bound for an unfinished unauthenticated artifact request body", async () => {
  const f = fixture(true, 200, true, false);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.source.get).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(f.client.destroyed).toBe(true);
    expect(f.log.warn).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
});

it("starts the preparation window when a bounded request body finishes", async () => {
  const f = fixture(true, 200, true, false);
  try {
    await vi.advanceTimersByTimeAsync(9_000);
    expect(f.source.get).not.toHaveBeenCalled();
    f.finishRequestBody();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.source.get).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(f.client.destroyed).toBe(false);
    f.prepared.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.response()).toContain("200 OK");
  } finally {
    f.cleanup();
  }
});
