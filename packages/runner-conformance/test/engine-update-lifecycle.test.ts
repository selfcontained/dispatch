import { Duplex, PassThrough } from "node:stream";
import { afterEach, expect, it } from "vitest";
import {
  applied,
  operationOutcome,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { fakeEngineUpdates } from "../../runner/test/helpers/fake-engine-updates.js";
import { engineRunner } from "./helpers/engine-runner.js";
import { serveOperationSocket } from "../../runner/src/local/socket-server.js";
import { engineHandlers } from "../../runner/src/core/engines.js";
import { LocalSocketConnection } from "../../runner-client/src/transport/local-socket.js";
import { checked } from "../src/checked.js";
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function lane(
  name: "local" | "remote",
  host: ReturnType<ReturnType<typeof fakeEngineUpdates>["create"]>
) {
  const port = {
    update: (r: any) => host.start(r, "update"),
    install: (r: any) => host.start(r, "install"),
    operation: (r: any) => host.operation(r),
  };
  if (name === "local") {
    const raw = engineRunner(port as never);
    return checked({
      ...raw,
      call: ((op: any, input: any, options: any) =>
        operationOutcome(op, () =>
          raw.call(op, input, options)
        )) as Runner["call"],
    });
  }
  const toServer = new PassThrough(),
    toClient = new PassThrough();
  const clientSocket = Duplex.from({ readable: toClient, writable: toServer });
  const serverSocket = Duplex.from({ readable: toServer, writable: toClient });
  clientSocket.on("error", () => {});
  serverSocket.on("error", () => {});
  serveOperationSocket(
    serverSocket,
    { kind: "enrolled" },
    { calls: engineHandlers({ engines: port } as never) }
  );
  const client = LocalSocketConnection.fromAuthenticatedSocket(clientSocket);
  cleanup.push(() => {
    client.close();
    serverSocket.destroy();
  });
  return checked({
    call: client.call.bind(client),
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
  } as unknown as Runner);
}
it.each(["local", "remote"] as const)(
  "%s: semantic starts, progress, deduplication and verified completion",
  async (name) => {
    const f = fakeEngineUpdates();
    cleanup.push(() => f.close());
    const host = f.create(),
      runner = lane(name, host);
    const request = { engine: "claude", requestId: "semantic" };
    const start = applied(await runner.call("engine.update", request));
    await f.spawned;
    expect(applied(await runner.call("engine.update", request))).toEqual(start);
    const live = await runner.call("engine.operation", start);
    expect(live).toMatchObject({
      status: "running",
      phase: "updating",
      retryBlocked: true,
    });
    expect(live).not.toHaveProperty("pid");
    f.finish();
    await f.done;
    expect(await runner.call("engine.operation", start)).toMatchObject({
      status: "succeeded",
      retryBlocked: false,
    });
    expect(f.commands).toHaveLength(1);
  }
);
it.each(
  (["local", "remote"] as const).flatMap((name) =>
    ["within", "expired", "gone"].map((mode) => ({ name, mode }))
  )
)("$name: runner restarts mid-update ($mode)", async ({ name, mode }) => {
  const f = fakeEngineUpdates();
  cleanup.push(() => f.close());
  const first = f.create(),
    before = lane(name, first);
  const start = applied(
    await before.call("engine.update", {
      engine: "codex",
      requestId: "restart",
    })
  );
  await f.spawned;
  first.close();
  if (mode === "expired") f.advance(120_001);
  if (mode === "gone") {
    f.children.clear();
    f.setVersion("2.0.0");
  }
  const replacement = f.create();
  await replacement.initialize();
  const after = lane(name, replacement);
  if (mode === "within") {
    expect(await after.call("engine.operation", start)).toMatchObject({
      status: "running",
    });
    f.children.clear();
    f.setVersion("2.0.0");
  }
  expect(await after.call("engine.operation", start)).toMatchObject({
    status: mode === "expired" ? "failed" : "succeeded",
    retryBlocked: false,
  });
  expect(f.commands).toHaveLength(1);
});
it.each([
  "engine.update.inspect",
  "engine.update.spawn",
  "engine.update.release",
  "engine.update.probe",
])("a newer runner refuses an old server's %s cleanly", async (op) => {
  const toServer = new PassThrough(),
    toClient = new PassThrough();
  const serverSocket = Duplex.from({ readable: toServer, writable: toClient });
  serverSocket.on("error", () => {});
  cleanup.push(() => serverSocket.destroy());
  serveOperationSocket(serverSocket, { kind: "enrolled" }, { calls: {} });
  const received = new Promise<any>((resolve) =>
    toClient.once("data", (chunk) => resolve(JSON.parse(chunk.toString())))
  );
  toServer.write(
    JSON.stringify({
      id: 1,
      op,
      input: {
        requestId: "old",
        command: { executable: "never-run", args: [] },
        timeoutMs: 1000,
      },
    }) + "\n"
  );
  expect(await received).toMatchObject({
    id: 1,
    ok: false,
    error: { code: "unsupported" },
  });
});
it.each(
  (["local", "remote"] as const).flatMap((name) =>
    [false, true].map((launched) => ({ name, launched }))
  )
)(
  "$name: a restart before child release permits retry (prior step=$launched)",
  async ({ name, launched }) => {
    const f = fakeEngineUpdates();
    cleanup.push(() => f.close());
    const now = new Date(f.runtime.now()).toISOString();
    await f.journal.save([
      {
        requestId: "gap",
        before: "1.0.0",
        probePath: "fixture",
        launched,
        snapshot: {
          operationId: "gap-op",
          engineId: "claude",
          action: "update",
          status: "running",
          phase: launched ? "updating" : "starting",
          message: "",
          output: "",
          startedAt: now,
          updatedAt: now,
          finishedAt: null,
          retryBlocked: true,
        },
      },
    ]);
    const host = f.create();
    await host.initialize();
    const runner = lane(name, host);
    expect(
      await runner.call("engine.operation", { operationId: "gap-op" })
    ).toMatchObject({ status: "failed", retryBlocked: false });
    f.resetSignals();
    applied(
      await runner.call("engine.update", {
        engine: "codex",
        requestId: "retry-gap",
      })
    );
    await f.spawned;
    expect(f.commands).toHaveLength(1);
  }
);
