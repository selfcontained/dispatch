import { expect, it } from "vitest";
import { sign } from "node:crypto";
import { Carrier } from "@dispatch/runner-client/transport/websocket";
import { tunnelSignature } from "@dispatch/runner-client/transport/tunnel";
import { CONTRACT_VERSION } from "@dispatch/runner-protocol/contract";
import { ManualClock } from "../../runner-client/test/fixtures/runner-tunnel-adapter.js";
import {
  RemoteRunnerService,
  type RunnerListenerFactory,
} from "../../runner-host/src/runners/enrolled/service.js";
import { generateRunnerKey } from "../../runner/src/workload/agents/remote/x509.js";
import { memoryEnrollment } from "./helpers/memory-enrollment.js";

async function harness() {
  const enrolled = memoryEnrollment();
  const clock = new ManualClock();
  let accept!: Parameters<RunnerListenerFactory>[2];
  const service = new RemoteRunnerService({
    registry: enrolled.registry,
    host: "127.0.0.1",
    clock,
    listenerFactory: async (_context, _service, handler) => {
      accept = handler;
      return {
        start: async () => {},
        stop: async () => {},
        address: () => 1234,
        updateContext() {},
      };
    },
    log: { info() {}, warn() {} },
  });
  await service.startEnrolled();
  const open = () => {
    const frames: any[] = [];
    let closed = false;
    const carrier = new Carrier(
      (bytes) => {
        frames.push(JSON.parse(String(bytes)));
      },
      () => {
        closed = true;
        carrier.emit("close");
      },
      () => {
        closed = true;
        carrier.emit("close");
      },
      () => 0
    );
    accept(
      {
        send: (bytes) => carrier.send(bytes),
        close: carrier.close,
        terminate: carrier.terminate,
        get bufferedAmount() {
          return carrier.bufferedAmount;
        },
        onMessage: (receive) => {
          carrier.on("message", receive);
        },
        onClose: (receive) => {
          carrier.on("close", receive);
        },
        onError: (receive) => {
          carrier.on("error", receive);
        },
      },
      "https://127.0.0.1:1234"
    );
    const hello = (
      overrides: Record<string, unknown> = {},
      key = enrolled.key,
      origin = "https://127.0.0.1:1234"
    ) => ({
      type: "hello",
      registration: enrolled.id,
      cert: enrolled.cert,
      contract: CONTRACT_VERSION,
      sig: sign(
        "sha256",
        tunnelSignature(
          frames[0].nonce,
          origin,
          enrolled.id,
          typeof overrides.contract === "number"
            ? overrides.contract
            : CONTRACT_VERSION
        ),
        key
      ).toString("base64"),
      ...overrides,
    });
    return {
      carrier,
      frames,
      hello,
      get closed() {
        return closed;
      },
    };
  };
  return { ...enrolled, clock, service, open };
}

it("refuses replay, wrong key, unknown identity and wrong origin", async () => {
  const h = await harness();
  const first = h.open();
  const replay = first.hello();
  first.carrier.deliver(JSON.stringify(replay));
  expect(first.frames[1].type).toBe("welcome");
  const repeated = h.open();
  repeated.carrier.deliver(JSON.stringify(replay));
  expect(repeated.frames.at(-1).reason).toBe("bad_signature");
  const wrongKey = h.open();
  wrongKey.carrier.deliver(
    JSON.stringify(wrongKey.hello({}, generateRunnerKey().key))
  );
  expect(wrongKey.frames.at(-1).reason).toBe("bad_signature");
  expect(wrongKey.closed).toBe(true);
  const wrongOrigin = h.open();
  wrongOrigin.carrier.deliver(
    JSON.stringify(wrongOrigin.hello({}, h.key, "https://wrong.invalid"))
  );
  expect(wrongOrigin.frames.at(-1).reason).toBe("bad_signature");
  expect(wrongOrigin.closed).toBe(true);
  const unknown = h.open();
  unknown.carrier.deliver(
    JSON.stringify(unknown.hello({ registration: "unknown" }))
  );
  expect(unknown.frames.at(-1).reason).toBe("unknown_runner");
  h.service.close();
});

it.each([7, 999])(
  "records unsupported contract %s refusal and bounds unauthenticated lifetime",
  async (contract) => {
    const h = await harness();
    const peer = h.open();
    peer.carrier.deliver(JSON.stringify(peer.hello({ contract })));
    expect(peer.frames.at(-1).reason).toBe("unsupported_contract");
    expect(h.service.lastRefusal(h.id)?.reason).toBe("unsupported_contract");
    const stalled = h.open();
    h.clock.advance(10_000);
    expect(stalled.frames.at(-1).reason).toBe("handshake_timeout");
    expect(stalled.closed).toBe(true);
    h.service.close();
    expect(h.clock.pending).toBe(0);
  }
);

it("revocation and re-key destroy a live tunnel immediately", async () => {
  for (const action of ["revoke", "rekey"]) {
    const h = await harness();
    const peer = h.open();
    peer.carrier.deliver(JSON.stringify(peer.hello()));
    expect(peer.frames[1].type).toBe("welcome");
    // Register the established carrier in the connection gate by answering describe.
    const request = peer.frames.find((frame) => frame.op === "runner.describe");
    peer.carrier.deliver(
      JSON.stringify({
        id: request.id,
        ok: true,
        value: {
          runnerId: h.id,
          displayName: "test",
          build: { version: "" },
          protocol: 1,
          engines: [],
          capabilities: {},
        },
      }) + "\n"
    );
    await Promise.resolve();
    await Promise.resolve();
    if (action === "revoke") await h.service.revoke(h.id);
    else await h.service.pair("test-code", generateRunnerKey().publicKey);
    expect(peer.closed).toBe(true);
    h.service.close();
  }
});

it("heartbeats keep idle tunnels live and a dead peer fails in-flight calls", async () => {
  const { tunnelStream } =
    await import("@dispatch/runner-client/transport/tunnel");
  const { LocalSocketConnection } =
    await import("@dispatch/runner-client/transport/local-socket");
  const clock = new ManualClock();
  const sent: string[] = [];
  const carrier = new Carrier(
    (bytes) => sent.push(String(bytes)),
    () => carrier.emit("close"),
    () => carrier.emit("close"),
    () => 0
  );
  const io = tunnelStream(carrier, clock);
  io.on("error", () => {});
  const connection = LocalSocketConnection.fromAuthenticatedSocket(io);
  const pending = connection.call("engine.list", { refresh: false });
  const failed = expect(pending).rejects.toMatchObject({ code: "unavailable" });
  clock.advance(30_000);
  expect(sent).toContain('{"type":"tunnel_ping"}');
  carrier.deliver('{"type":"tunnel_pong"}');
  clock.advance(30_000);
  expect(io.destroyed).toBe(false);
  carrier.deliver('{"type":"tunnel_ping"}');
  expect(sent).toContain('{"type":"tunnel_pong"}');
  clock.advance(60_000);
  expect(io.destroyed).toBe(true);
  await failed;
});
