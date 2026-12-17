import { expect, it } from "vitest";
import https from "node:https";
import type { FastifyInstance } from "fastify";
import { RemoteRunnerService } from "../../../packages/runner-host/src/runners/enrolled/service.js";
import {
  runnerHttpsListener,
  RUNNER_PORT_ROUTES,
} from "../../../apps/server/src/runners/https-listener.js";
import { createRunnerArtifactSource } from "../../../apps/server/src/server/runner-artifacts.js";
import { memoryEnrollment } from "../../../packages/runner-conformance/test/helpers/memory-enrollment.js";

it("enumerates the complete runner exposure and rejects web and MCP routes", async () => {
  const enrolled = memoryEnrollment();
  let app!: FastifyInstance;
  const routes: string[] = [];
  const warnings: string[] = [];
  const build = { revision: "a".repeat(40), version: "1.0.0", compiled: false };
  const source = createRunnerArtifactSource(build);
  const service = new RemoteRunnerService({
    registry: enrolled.registry,
    host: "127.0.0.1",
    endpointHost: "127.0.0.1",
    listenerFactory: runnerHttpsListener({
      build,
      artifacts: () => source,
      log: { warn: (message) => warnings.push(String(message)) },
      observe(instance) {
        app = instance;
        instance.addHook("onRoute", (route) => {
          for (const method of [route.method].flat())
            routes.push(`${method} ${route.url}`);
        });
      },
    }),
    log: { info() {}, warn() {} },
  });
  try {
    await service.startEnrolled();
    for (const peer of ["192.0.2.1", "192.0.2.1", "192.0.2.2"]) {
      app.server.emit("clientError", new Error("invalid HTTP"), {
        remoteAddress: peer,
        destroy() {},
      });
      app.server.emit("tlsClientError", new Error("invalid TLS"), {
        remoteAddress: peer,
        destroy() {},
      });
    }
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("192.0.2.1");
    expect(warnings[1]).toContain("192.0.2.2");
    for (let index = 0; index < 256; index++)
      app.server.emit("clientError", new Error("invalid HTTP"), {
        remoteAddress: `2001:db8::${index}`,
        destroy() {},
      });
    const boundedCount = warnings.length;
    app.server.emit("clientError", new Error("duplicate"), {
      remoteAddress: "2001:db8::255",
      destroy() {},
    });
    expect(warnings).toHaveLength(boundedCount);
    app.server.emit("clientError", new Error("evicted peer"), {
      remoteAddress: "192.0.2.1",
      destroy() {},
    });
    expect(warnings).toHaveLength(boundedCount + 1);
    const expected = RUNNER_PORT_ROUTES.flatMap(([method, path]) => [
      `${method} ${path}`,
      ...(method === "GET" ? [`HEAD ${path}`] : []),
    ]);
    // Routes are observed from the beginning, before any registration.
    expect(routes.sort()).toEqual(expected.sort());
    for (const path of [
      "/api/v1/agents",
      "/api/mcp/agt_test",
      "/api/mcp/jobs/test/agt_test",
      "/api/runners",
      "/api/v1/runners/installer",
    ]) {
      expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(
        404
      );
    }
    for (const route of RUNNER_PORT_ROUTES)
      expect(app.hasRoute({ method: route[0], url: route[1] })).toBe(true);
    expect((await app.inject({ url: "/ping" })).json()).toEqual({
      status: "ok",
    });
    expect((await app.inject({ url: "/runner/v1/ca" })).json().ca).toBe(
      enrolled.ca.cert
    );
    const rejected = await app.inject({
      method: "POST",
      url: "/runner/v1/pair",
      payload: { code: "wrong", publicKey: "bad" },
    });
    expect(rejected.statusCode).toBe(400);
    const port = new URL((await service.artifactEndpoint("127.0.0.1")).origin)
      .port;
    const pinned = await new Promise<string>((resolve, reject) => {
      https
        .get(
          {
            hostname: "127.0.0.1",
            port,
            path: "/runner/v1/ca",
            ca: enrolled.ca.cert,
          },
          (reply) => {
            let body = "";
            reply.on("data", (bytes) => {
              body += bytes;
            });
            reply.once("end", () => resolve(body));
          }
        )
        .on("error", reject);
    });
    expect(JSON.parse(pinned).ca).toBe(enrolled.ca.cert);
  } finally {
    service.close();
    source.stopDownloadChecks();
    await app?.close();
  }
});

it("coalesces certificate rebuilds, preserves no-ops, and retries a failed bind", async () => {
  const { issueServer } =
    await import("../../../packages/runner-host/src/agents/remote/certificate-authority.js");
  const { dialTunnel } =
    await import("../../../packages/runner-conformance/test/helpers/tunnel.js");
  const { ManualClock } =
    await import("../../../packages/runner-client/test/fixtures/runner-tunnel-adapter.js");
  const clock = new ManualClock();
  const enrolled = memoryEnrollment();
  const build = { revision: null, version: "", compiled: false };
  const source = createRunnerArtifactSource({ ...build, revision: "" });
  let listener!: import("../../../packages/runner-host/src/runners/enrolled/service.js").RunnerListener;
  let instances = 0;
  let failNext = false;
  let notifyFailure!: () => void;
  const failed = new Promise<void>((resolve) => {
    notifyFailure = resolve;
  });
  const factory = runnerHttpsListener({
    build,
    artifacts: () => source,
    clock,
    log: { warn: () => notifyFailure() },
    observe(app) {
      instances++;
      if (failNext) {
        failNext = false;
        app.listen = (() =>
          Promise.reject(
            new Error("injected bind failure")
          )) as typeof app.listen;
      }
    },
  });
  const service = new RemoteRunnerService({
    registry: enrolled.registry,
    host: "127.0.0.1",
    endpointHost: "127.0.0.1",
    log: { info() {}, warn() {} },
    listenerFactory: async (...args) => {
      listener = await factory(...args);
      return listener;
    },
  });
  try {
    await service.startEnrolled();
    const endpoint = (await service.artifactEndpoint("127.0.0.1")).origin;
    const io = await dialTunnel({
      endpoint,
      cert: enrolled.cert,
      key: enrolled.key,
      ca: enrolled.ca.cert,
    });
    io.on("error", () => {});
    await service.artifactEndpoint("127.0.0.1");
    expect(instances).toBe(1);
    expect(io.destroyed).toBe(false);
    const closed = new Promise<void>((resolve) => io.once("close", resolve));
    const first = issueServer(enrolled.ca, ["127.0.0.1"]);
    const final = issueServer(enrolled.ca, ["127.0.0.1"]);
    failNext = true;
    const refresh = listener.updateContext({
      ca: enrolled.ca.cert,
      cert: first.cert + enrolled.ca.cert,
      key: first.key,
    });
    const coalesced = listener.updateContext({
      ca: enrolled.ca.cert,
      cert: final.cert + enrolled.ca.cert,
      key: final.key,
    });
    await failed;
    clock.advance(1_000);
    await Promise.all([refresh, coalesced, closed]);
    expect(instances).toBe(3);
    expect(io.destroyed).toBe(true);
    const reconnected = await dialTunnel({
      endpoint,
      cert: enrolled.cert,
      key: enrolled.key,
      ca: enrolled.ca.cert,
    });
    reconnected.on("error", () => {});
    expect(reconnected.destroyed).toBe(false);
    reconnected.destroy();
  } finally {
    await service.close();
    source.stopDownloadChecks();
  }
});

it("checks the pinned CA before sending a pairing code and rejects an echoed CA behind the wrong leaf", async () => {
  const Fastify = (await import("fastify")).default;
  const { exchangeCode } =
    await import("../../../packages/runner/src/workload/agents/remote/enrollment.js");
  const { X509Certificate } = await import("node:crypto");
  const trusted = memoryEnrollment();
  const attacker = memoryEnrollment();
  const app = Fastify({
    https: {
      key: attacker.server.key,
      cert: attacker.server.cert + attacker.ca.cert,
    },
  });
  let codeSent = false;
  app.get("/runner/v1/ca", async () => ({ ca: trusted.ca.cert }));
  app.post("/runner/v1/pair", async () => {
    codeSent = true;
    return {};
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const address = app.server.address() as { port: number };
    await expect(
      exchangeCode({
        endpoint: `https://127.0.0.1:${address.port}`,
        pin: new X509Certificate(trusted.ca.cert).fingerprint256,
        code: "never-send",
        publicKey: trusted.publicKey,
      })
    ).rejects.toThrow();
    expect(codeSent).toBe(false);
    await expect(
      exchangeCode({
        endpoint: `https://127.0.0.1:${address.port}`,
        pin: new X509Certificate(attacker.ca.cert).fingerprint256,
        code: "never-send",
        publicKey: trusted.publicKey,
      })
    ).rejects.toThrow("pinned runner CA");
    expect(codeSent).toBe(false);
  } finally {
    await app.close();
  }
});

it("the raw socket seam forwards fragment arrays and binary messages", async () => {
  const { wireFrames } =
    await import("../../../packages/runner-client/src/v1/node.js");
  const { dialTunnel } =
    await import("../../../packages/runner-conformance/test/helpers/tunnel.js");
  const enrolled = memoryEnrollment();
  const build = { revision: null, version: "", compiled: false };
  const source = createRunnerArtifactSource({ ...build, revision: "" });
  let app!: FastifyInstance;
  const service = new RemoteRunnerService({
    registry: enrolled.registry,
    host: "127.0.0.1",
    endpointHost: "127.0.0.1",
    log: { info() {}, warn() {} },
    listenerFactory: runnerHttpsListener({
      build,
      artifacts: () => source,
      observe: (value) => {
        app = value;
      },
    }),
  });
  try {
    await service.startEnrolled();
    const endpoint = (await service.artifactEndpoint("127.0.0.1")).origin;
    const connected = new Promise<void>((resolve) =>
      service.onConnectionChange(() => {
        if (service.available(enrolled.id)) resolve();
      })
    );
    const io = await dialTunnel({
      endpoint,
      cert: enrolled.cert,
      key: enrolled.key,
      ca: enrolled.ca.cert,
    });
    io.on("error", () => {});
    const raw = [...app.websocketServer.clients][0]!;
    wireFrames<{ id: number; op?: string }, unknown>(io, (request) => {
      if (!request.op) return;
      const value =
        request.op === "runner.describe"
          ? {
              runnerId: enrolled.id,
              displayName: "binary",
              build: { version: "test" },
              protocol: 1,
              engines: [],
              capabilities: {},
            }
          : { entries: [] };
      const body = Buffer.from(
        JSON.stringify(
          request.op === "runner.health"
            ? {
                id: request.id,
                ok: false,
                error: { code: "unavailable", message: "fixture" },
              }
            : { id: request.id, ok: true, value }
        ) + "\n"
      );
      const at = Math.floor(body.length / 2);
      if (request.op === "runner.describe")
        raw.emit("message", [body.subarray(0, at), body.subarray(at)]);
      else {
        io.write(body.subarray(0, at));
        io.write(body.subarray(at));
      }
    });
    await connected;
    expect(
      await service.call(enrolled.id, "engine.list", { refresh: false })
    ).toEqual({ entries: [] });
    io.destroy();
  } finally {
    await service.close();
    source.stopDownloadChecks();
  }
});

it("serves a preview stream on its own route, pinned to its subprotocol, token and listener", async () => {
  const { createServer } = await import("node:net");
  const { runnerIdFromWire, RunnerCallError } =
    await import("../../../packages/runner-protocol/src/contract/index.js");
  const { serveOperationSocket } =
    await import("../../../packages/runner/src/local/socket-server.js");
  const { PortService } =
    await import("../../../packages/runner/src/core/ports/service.js");
  const { dialTunnel, dialPortTunnel, portRouteCloseCode } =
    await import("../../../packages/runner-conformance/test/helpers/tunnel.js");
  const { issueServer } =
    await import("../../../packages/runner-host/src/agents/remote/certificate-authority.js");
  const enrolled = memoryEnrollment();
  const build = { revision: null, version: "", compiled: false };
  const source = createRunnerArtifactSource({ ...build, revision: "" });
  const factory = runnerHttpsListener({ build, artifacts: () => source });
  let listener!: import("../../../packages/runner-host/src/runners/enrolled/service.js").RunnerListener;
  const service = new RemoteRunnerService({
    registry: enrolled.registry,
    host: "127.0.0.1",
    endpointHost: "127.0.0.1",
    log: { info() {}, warn() {} },
    listenerFactory: async (...args) => (listener = await factory(...args)),
  });
  const target = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const port = (target.address() as { port: number }).port;
  const lease = { pid: process.pid, startTime: "1" };
  try {
    await service.startEnrolled();
    const endpoint = (await service.artifactEndpoint("127.0.0.1")).origin;
    const credentials = {
      endpoint,
      cert: enrolled.cert,
      key: enrolled.key,
      ca: enrolled.ca.cert,
    };
    const ports = new PortService({
      ownership: {
        listeners: async () => [lease],
        peers: async () => [lease],
        inSession: async () => true,
      },
      sessionProcesses: async () => ({ roots: [process.pid] }),
      deniedPorts: () => [],
      dial: (token, signal) =>
        dialPortTunnel({ ...credentials, token, signal }),
    });
    const connected = new Promise<void>((resolve) =>
      service.onConnectionChange(() => {
        if (service.available(enrolled.id)) resolve();
      })
    );
    const io = await dialTunnel(credentials);
    io.on("error", () => {});
    serveOperationSocket(
      io,
      { kind: "enrolled" },
      {
        calls: {
          "runner.describe": () => ({
            runnerId: runnerIdFromWire(enrolled.id),
            displayName: "ports",
            build: { version: "test" },
            protocol: 1,
            engines: [],
            capabilities: { previewTunnel: { version: 1 } },
          }),
          "runner.health": () => {
            throw new RunnerCallError({ code: "unavailable", message: "none" });
          },
          ...ports.calls,
        },
      }
    );
    await connected;

    // The route answers only its own subprotocol, and only a granted token.
    expect(await portRouteCloseCode({ endpoint, ca: enrolled.ca.cert })).toBe(
      4400
    );
    await expect(
      dialPortTunnel({ ...credentials, token: "A".repeat(43) })
    ).rejects.toThrow();

    const { stream, lease: granted } = await service.connectPort(enrolled.id, {
      sessionId: "session-a",
      host: "127.0.0.1",
      port,
    });
    expect(granted).toEqual(lease);
    const echoed = new Promise<string>((resolve) =>
      stream.once("data", (bytes: Buffer) => resolve(String(bytes)))
    );
    stream.write("over the runner listener");
    expect(await echoed).toBe("over the runner listener");

    // Rebuilding the listener ends every stream it carried.
    stream.on("error", () => {});
    const closed = new Promise<void>((resolve) =>
      stream.once("close", resolve)
    );
    const next = issueServer(enrolled.ca, ["127.0.0.1"]);
    await listener.updateContext({
      ca: enrolled.ca.cert,
      cert: next.cert + enrolled.ca.cert,
      key: next.key,
    });
    await closed;
    ports.close();
    io.destroy();
  } finally {
    target.close();
    await service.close();
    source.stopDownloadChecks();
  }
});
