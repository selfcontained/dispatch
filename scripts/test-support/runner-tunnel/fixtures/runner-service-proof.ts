import { startMcpEndpoint } from "../../../../packages/runner/src/local/mcp-lifecycle.js";
import {
  createMcpEndpoint,
  persistMcpPort,
} from "../../../../packages/runner/src/local/mcp-endpoint.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { RUNNER_TUNNEL_PROTOCOL } from "../../../../packages/runner-protocol/src/distribution.js";
import { createRunnerTunnel } from "../../../../packages/runner/src/workload/agents/remote/tunnel.js";
import {
  publicKeyPin,
  issueServer,
} from "../../../../packages/runner-host/src/agents/remote/certificate-authority.js";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactSource } from "../helpers/artifact-source.js";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { connect as connectTls } from "node:tls";
import https from "node:https";
import WebSocket from "ws";
import { Carrier } from "../../../../packages/runner-client/src/transport/websocket.js";
import { authenticateTunnelClient } from "../../../../packages/runner-client/src/transport/tunnel.js";
import { serveOperationSocket } from "../../../../packages/runner/src/local/socket-server.js";
import { RemoteRunnerService } from "../../../../packages/runner-host/src/runners/enrolled/service.js";
import { runnerHttpsListener } from "../../../../apps/server/src/runners/https-listener.js";
import {
  CONTRACT_VERSION,
  sessionFromWire,
  runnerIdFromWire,
  pathFromWire,
} from "../../../../packages/runner-protocol/src/contract/index.js";
import { memoryEnrollment } from "../../../../packages/runner-conformance/test/helpers/memory-enrollment.js";

const enrolled = memoryEnrollment();
const build = { revision: "a".repeat(40), version: "1.0.0", compiled: false };
const directory = await mkdtemp(join(tmpdir(), "dispatch-route-payload-"));
const { source, sha256 } = await artifactSource(directory, build);
let instances = 0;
let failNextBind = false;
let bindRetries = 0;
const legacyWarnings: string[] = [];
const service = new RemoteRunnerService({
  registry: enrolled.registry,
  host: "127.0.0.1",
  endpointHost: "127.0.0.1",
  log: { info() {}, warn() {} },
  listenerFactory: runnerHttpsListener({
    build,
    artifacts: () => source,
    clock: {
      after(_ms, run) {
        queueMicrotask(run);
        return () => {};
      },
    },
    log: {
      warn(message) {
        if (String(message).includes("certificate refresh")) bindRetries++;
        else legacyWarnings.push(String(message));
      },
    },
    observe: (instance) => {
      instances++;
      if (failNextBind) {
        failNextBind = false;
        const listen = instance.listen.bind(instance);
        instance.listen = ((..._args: unknown[]) => {
          instance.listen = listen;
          return Promise.reject(new Error("injected EADDRINUSE"));
        }) as typeof instance.listen;
      }
    },
  }),
});
const unhandled: unknown[] = [];
process.on("unhandledRejection", (error) => unhandled.push(error));
try {
  let releasePersistence!: () => void;
  const persistenceRelease = new Promise<void>((resolve) => {
    releasePersistence = resolve;
  });
  let persistenceEntered!: () => void;
  const persistenceStarted = new Promise<void>((resolve) => {
    persistenceEntered = resolve;
  });
  const tools = startMcpEndpoint(
    { stateFile: join(directory, "mcp-port") },
    {
      ready() {
        throw new Error("Cancelled endpoint became ready");
      },
      failed(error) {
        throw error;
      },
    },
    (options) =>
      createMcpEndpoint(options, async (file, port, signal) => {
        persistenceEntered();
        await persistenceRelease;
        await persistMcpPort(file, port, signal);
      })
  );
  await persistenceStarted;
  let toolsStopped = false;
  const stoppingTools = tools.stop().then(() => {
    toolsStopped = true;
  });
  await Promise.resolve();
  assert.equal(toolsStopped, false);
  releasePersistence();
  await stoppingTools;
  assert.equal(
    (await readdir(directory)).some((file) => file.startsWith("mcp-port")),
    false
  );
  await service.startEnrolled();
  const origin = (await service.artifactEndpoint("127.0.0.1")).origin;
  const request = (path: string, method = "GET", body?: unknown) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = https.request(
        new URL(path, origin),
        {
          ca: enrolled.ca.cert,
          method,
          agent: false,
          headers: body ? { "content-type": "application/json" } : {},
        },
        (reply) => {
          let body = "";
          reply.on("data", (bytes) => {
            body += bytes;
          });
          reply.once("end", () => resolve({ status: reply.statusCode!, body }));
        }
      );
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  // A pre-tunnel runner's raw pairing/RPC bytes fail here, while curl-style
  // HTTPS install/download requests on the same port remain usable below.
  await new Promise<void>((resolve, reject) => {
    const socket = connectTls(
      {
        host: "127.0.0.1",
        port: Number(new URL(origin).port),
        ca: enrolled.ca.cert,
      },
      () => socket.write('{"type":"ca_request","version":1}\n')
    );
    socket.on("error", () => resolve());
    socket.on("data", () => {});
    socket.once("close", () => resolve());
  });
  assert.equal(legacyWarnings.length, 1);
  assert.match(legacyWarnings[0], /127\.0\.0\.1/);
  const caFile = join(directory, "ca.pem");
  await writeFile(caFile, enrolled.ca.cert, { mode: 0o600 });
  const curl = async (args: string[]) =>
    (
      await promisify(execFile)("curl", [
        "--max-time",
        "15",
        "--noproxy",
        "*",
        "-fsS",
        ...args,
      ])
    ).stdout;
  const script = await curl([
    "-k",
    "--pinnedpubkey",
    `sha256//${publicKeyPin(enrolled.server.cert)}`,
    `${origin}/install`,
  ]);
  assert(script.includes(origin));
  assert(script.includes(build.revision));
  for (const asset of [
    "install-dispatch-runner-linux-x64.sh",
    "dispatch-runner-linux-x64.tar.gz",
  ]) {
    const body = await curl([
      "--cacert",
      caFile,
      `${origin}/api/v1/runner-artifacts/${build.revision}/${asset}`,
    ]);
    assert.equal(body, "runner proof payload\n");
  }
  const routes: Record<string, number> = {};
  for (const path of [
    "/ping",
    "/install",
    "/runner/v1/ca",
    `/api/v1/runner-artifacts/${build.revision}/install-dispatch-runner-linux-x64.sh`,
    `/api/v1/runner-artifacts/${build.revision}/descriptor-linux-x64.json`,
    `/api/v1/runner-artifacts/${build.revision}/update/1.0.0/linux/x64/${sha256}/manifest.json`,
    `/api/v1/runner-artifacts/${build.revision}/dispatch-runner-linux-x64.tar.gz`,
    `/api/v1/runner-artifacts/${build.revision}/update/1.0.0/linux/x64/${sha256}/dispatch-runner`,
    "/api/runners/connect/conn_test",
  ]) {
    const response = await request(path);
    routes[path] = response.status;
    assert.equal(response.status, 200, `${path}: ${response.body}`);
  }
  assert.equal(
    JSON.parse((await request("/runner/v1/ca")).body).ca,
    enrolled.ca.cert
  );
  const paired = await request("/runner/v1/pair", "POST", {
    code: "test-code",
    publicKey: enrolled.publicKey,
  });
  assert.equal(paired.status, 200);
  routes.pair = paired.status;
  enrolled.cert = JSON.parse(paired.body).cert;
  routes.connect = (
    await request("/api/runners/connect", "POST", { publicKey: "bad" })
  ).status;
  assert.equal((await request("/api/v1/agents")).status, 404);
  assert.equal((await request("/api/mcp/agt_test", "POST", {})).status, 404);
  let bytes = 0;
  const connect = async (contract = CONTRACT_VERSION) => {
    const url = new URL("/runner/v1/tunnel", origin).href.replace(
      /^https:/,
      "wss:"
    );
    let carrier: Carrier;
    let authenticated: Promise<import("node:stream").Duplex> | undefined;
    if (typeof Bun !== "undefined") {
      const transport = createRunnerTunnel({
        endpoint: new URL(origin),
        ca: Buffer.from(enrolled.ca.cert),
        cert: Buffer.from(enrolled.cert),
        key: Buffer.from(enrolled.key),
        build: { version: "proof" },
        contract,
      });
      carrier = transport.carrier;
      authenticated = transport.ready;
    } else {
      const raw = new WebSocket(url, `${RUNNER_TUNNEL_PROTOCOL}.${contract}`, {
        ca: enrolled.ca.cert,
      });
      carrier = new Carrier(
        (bytes) => raw.send(bytes),
        (code) => raw.close(code),
        () => raw.terminate(),
        () => raw.bufferedAmount
      );
      raw.on("message", (bytes) =>
        carrier.deliver(Array.isArray(bytes) ? Buffer.concat(bytes) : bytes)
      );
      raw.on("close", () => carrier.emit("close"));
      raw.on("error", () => carrier.emit("error"));
    }
    const ready = new Promise<void>((resolve) =>
      service.onConnectionChange(() => {
        if (service.available(enrolled.id)) resolve();
      })
    );
    const io = await (authenticated ??
      authenticateTunnelClient(carrier, {
        origin,
        cert: enrolled.cert,
        key: enrolled.key,
        build: { version: "test" },
        contract,
      }));
    io.on("error", () => {});

    serveOperationSocket(
      io,
      { kind: "enrolled" },
      {
        calls: {
          "runner.describe": async () => ({
            runnerId: runnerIdFromWire(enrolled.id),
            displayName: "test",
            build: { version: "" },
            protocol: 1,
            engines: [],
            capabilities: {},
          }),
          "engine.list": async () => ({ entries: [] }),
          "checkout.read": async ({ maxBytes }) => ({
            data: "r".repeat(maxBytes ?? 0),
          }),
          "files.put": async ({ blob }, context) => {
            await context.receiveBlob(
              blob,
              new Writable({
                write(chunk: Buffer, _, done) {
                  bytes += chunk.length;
                  done();
                },
              })
            );
            return { path: pathFromWire("/tmp/proof") };
          },
        },
      }
    );
    await ready;
    return io;
  };
  await assert.rejects(connect(999), /unsupported_contract/);
  assert.equal(
    service.lastRefusal(enrolled.id)?.reason,
    "unsupported_contract"
  );
  let io = await connect();
  for (const size of [4 * 1024 * 1024, 20 * 1024 * 1024]) {
    const reply = await service.call(enrolled.id, "checkout.read", {
      target: { session: sessionFromWire("agt_test"), checkout: "current" },
      path: "/tmp/proof",
      mode: "native",
      encoding: "utf8",
      maxBytes: size,
    });
    assert.equal(reply?.data.length, size);
    assert.equal(io.destroyed, false);
  }
  const size = 100 * 1024 * 1024;
  const transfer = service.putFile(enrolled.id, "agt_test", "proof", {
    size,
    read: async () => {
      throw new Error("Streaming required");
    },
    open: () =>
      Readable.from(
        (function* () {
          for (let remaining = size; remaining > 0; remaining -= 64 * 1024)
            yield Buffer.alloc(64 * 1024, 0x5a);
        })()
      ),
  });
  await Promise.all([
    transfer,
    ...Array.from({ length: 32 }, () =>
      service.call(enrolled.id, "engine.list", { refresh: false })
    ),
  ]);
  assert.equal(bytes, size);
  await service.artifactEndpoint("127.0.0.1");
  assert.equal(instances, 1, "no-op refresh must not rebuild");
  assert.equal(io.destroyed, false);
  const rotated = new Promise<void>((resolve) => io.once("close", resolve));
  Object.assign(enrolled.server, issueServer(enrolled.ca, ["127.0.0.1"]));
  failNextBind = true;
  await service.artifactEndpoint("127.0.0.1");
  await rotated;
  assert.equal(bindRetries, 1);
  assert.equal(instances, 3);
  assert.equal((await request("/ping")).status, 200);
  const servedFingerprint = await new Promise<string | undefined>(
    (resolve, reject) => {
      const socket = connectTls(
        {
          host: "127.0.0.1",
          port: Number(new URL(origin).port),
          ca: enrolled.ca.cert,
        },
        () => {
          const fingerprint = socket.getPeerCertificate().fingerprint256;
          socket.destroy();
          resolve(fingerprint);
        }
      );
      socket.on("error", reject);
    }
  );
  assert.equal(
    servedFingerprint,
    new (await import("node:crypto")).X509Certificate(enrolled.server.cert)
      .fingerprint256
  );
  io = await connect();
  const closed = new Promise<void>((resolve) => io.once("close", resolve));
  await service.revoke(enrolled.id);
  await closed;
  assert.equal(io.destroyed, true);
  assert.deepEqual(unhandled, []);
  process.stdout.write(
    JSON.stringify({
      runtime: typeof Bun === "undefined" ? "Node" : "Bun",
      routes,
      signedEnrolledHandshake: true,
      cancelledMcpStartup: true,
      creditedBytes: bytes,
      preTunnelInstallDownloads: true,
      curlPinnedInstall: true,
      legacyPeerLogged: true,
      largeReplyBytes: [4 * 1024 * 1024, 20 * 1024 * 1024],
      unsupportedContractRecorded: true,
      smallCalls: 32,
      revokeClosed: true,
      certificateRotated: true,
      noOpPreserved: true,
      bindRetried: true,
    }) + "\n"
  );
} finally {
  await service.close();
  source.stopDownloadChecks();
  await rm(directory, { recursive: true, force: true });
}
