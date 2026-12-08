import http from "node:http";
import Fastify from "fastify";
import { installRequestLifecycle } from "../../src/server/request-lifecycle.js";
import { RecoveryMaintenance } from "../../src/update-recovery/maintenance.js";
import assert from "node:assert/strict";
import { handleMcpRequest } from "../../src/shared/mcp/server.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function runMcpSettlement(
  outcome: "resolve" | "reject" | "unresolved"
) {
  const entered = deferred();
  const release = deferred();
  const handlerDone = deferred();
  const toolDone = deferred();
  let settled = false;
  let mutated = false;
  const maintenance = new RecoveryMaintenance({
    version: "test",
    instance: {
      instanceId: null,
      stateDir: "/unused",
      port: 0,
      macInstanceId: null,
    },
    busyReasons: async () => [],
    stopWriters: async () => {},
    quiesceHosts: async () => [],
    probeDatabase: async () => {
      throw Error("unused");
    },
    boundary: async () => ({
      hostsStopped: true,
      liveHosts: [],
      statePaths: [],
      macBuild: null,
    }),
    exit: () => {
      throw Error("unexpected exit");
    },
    log: { info() {}, warn() {} },
    drainTimeoutMs: 5,
  });
  const app = Fastify();
  installRequestLifecycle(app, {
    started: (req) => maintenance.requestStarted(req, req.method),
    finished: (req) => maintenance.requestFinished(req),
  });
  app.post(
    "/api/fixture-mcp",
    { config: { retireLostAfterHandler: true } },
    async (request, reply) => {
      reply.hijack();
      try {
        await handleMcpRequest(request.raw, reply.raw, request.body, {
          agent: {
            id: "agt_probe",
            cwd: "/tmp",
            type: "claude",
            role: "standard",
            persona: null,
            parentAgentId: null,
            baseBranch: "main",
          },
          repoRoot: null,
          worktreeRoot: null,
          renameSession: async (_id, name) => {
            entered.resolve();
            await release.promise;
            mutated = true;
            toolDone.resolve();
            if (outcome === "reject") throw Error("tool failed");
            return { id: "agt_probe", name };
          },
        });
      } finally {
        settled = true;
        handlerDone.resolve();
      }
    }
  );
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as import("node:net").AddressInfo;
  const client = http.request({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    path: "/api/fixture-mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
  });
  client.on("error", () => {});
  client.on("response", (res) => res.resume());
  try {
    client.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "rename_session", arguments: { name: "Probe" } },
      })
    );
    await entered.promise;
    client.destroy();
    await Promise.race([
      handlerDone.promise,
      new Promise((r) => setTimeout(r, 100)),
    ]);
    assert.equal(mutated, false);
    assert.equal((await maintenance.activity()).busy, true);
    assert.deepEqual(await maintenance.fence({ transactionId: "held" }), {
      ok: false,
      status: 409,
      code: "DRAIN_TIMEOUT",
    });
    assert.equal(
      settled,
      false,
      "HTTP handler must own tool work after disconnect"
    );
    if (outcome !== "unresolved") {
      release.resolve();
      await handlerDone.promise;
      for (let i = 0; i < 200 && (await maintenance.activity()).busy; i++)
        await new Promise((r) => setTimeout(r, 10));
      assert.equal((await maintenance.activity()).busy, false);
      assert.deepEqual(await maintenance.fence({ transactionId: "settled" }), {
        ok: true,
      });
    }
    // "unresolved" deliberately never completes during the assertions. Release
    // only in teardown so no live writer leaks into the test process.
  } finally {
    release.resolve();
    await toolDone.promise;
    await handlerDone.promise;
    client.destroy();
    await app.close();
  }
}

if (process.env.DISPATCH_MCP_SETTLEMENT_FIXTURE === "1") {
  for (const outcome of ["resolve", "reject", "unresolved"] as const) {
    await runMcpSettlement(outcome);
    console.log(`MCP settlement: ${outcome} passed`);
  }
}
