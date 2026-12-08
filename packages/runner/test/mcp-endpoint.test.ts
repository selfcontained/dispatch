import { afterEach, describe, expect, it, vi } from "vitest";
import { Writable } from "node:stream";
import type { ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { UpcallFailure } from "@dispatch/runner-client/transport/local-socket";
import { McpRelay, createMcpEndpoint } from "../src/local/mcp-endpoint.js";
import { createInProcessUpcallLane } from "../src/testing-upcalls.js";
const closes: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
const input = {
  path: "/mcp/agt_one",
  authorization: "Bearer scoped",
  body: '{ "method": "tools/call", "id": 1 }',
  contentType: "application/json",
};
function response() {
  const chunks: Buffer[] = [];
  const out = new Writable({
    write(chunk, _, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  }) as Writable & {
    status: number;
    headersSent: boolean;
    writeHead(status: number): void;
  };
  out.headersSent = false;
  out.writeHead = (status) => {
    out.status = status;
    out.headersSent = true;
  };
  return {
    out: out as unknown as ServerResponse,
    body: () => Buffer.concat(chunks).toString(),
  };
}
function clock() {
  const timers = new Set<() => void>();
  return {
    timers,
    setTimeout: ((fn: () => void) => {
      timers.add(fn);
      return fn;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((fn: () => void) =>
      timers.delete(fn)) as unknown as typeof clearTimeout,
    expire() {
      for (const fn of [...timers]) fn();
    },
  };
}
it("holds unsent calls, drains in order, and fails after the injected deadline", async () => {
  const time = clock();
  const relay = new McpRelay(time);
  const failed = response();
  const pending = relay.relay(input, failed.out, new AbortController().signal);
  time.expire();
  await pending;
  expect(failed.out.statusCode ?? (failed.out as any).status).toBeDefined();
  expect(failed.body()).toContain("dispatch_unreachable");
  const seen: string[] = [];
  const first = response(),
    second = response();
  const calls = [first, second].map((r, n) =>
    relay.relay(
      { ...input, body: String(n) },
      r.out,
      new AbortController().signal
    )
  );
  relay.connect({
    request: async (value, sink) => {
      seen.push(value.body);
      sink.end("ok");
      return {
        head: { status: 200, contentType: "text/plain" },
        finished: Promise.resolve(),
      };
    },
  });
  await Promise.all(calls);
  expect(seen).toEqual(["0", "1"]);
  expect(time.timers.size).toBe(0);
});
it("never resends tools/call after send; retries the handshake once on a new connection", async () => {
  const relay = new McpRelay(clock());
  let sent = 0;
  const failure = () => {
    sent++;
    throw new UpcallFailure(
      { code: "unknown_outcome", message: "lost" },
      "outcome_unknown"
    );
  };
  relay.connect({ request: async () => failure() });
  const r = response();
  await relay.relay(input, r.out, new AbortController().signal);
  expect(r.body()).toContain("outcome_unknown");
  expect(sent).toBe(1);
  let reconnect!: () => void;
  const dropped = new Promise<void>((resolve) => {
    reconnect = resolve;
  });
  relay.connect({
    request: async () => {
      reconnect();
      return failure();
    },
  });
  const handshake = response();
  const call = relay.relay(
    { ...input, body: '{"id":2,"method":"initialize"}' },
    handshake.out,
    new AbortController().signal
  );
  await dropped;
  await Promise.resolve();
  await Promise.resolve();
  relay.connect({
    request: async (_, sink) => {
      sink.end("initialized");
      return {
        head: { status: 200, contentType: "text/plain" },
        finished: Promise.resolve(),
      };
    },
  });
  await call;
  expect(handshake.body()).toBe("initialized");
  expect(sent).toBe(2);
});
for (const lane of ["local", "remote"] as const)
  describe(`${lane} loopback relay`, () => {
    it("rejects invalid requests locally and streams concurrent large replies unchanged", async () => {
      const seen: unknown[] = [];
      const large = "data: " + "x".repeat(2 * 1024 * 1024) + "\n\n";
      const link = await createInProcessUpcallLane(lane, async (value) => {
        seen.push(value);
        return new Response(large, {
          headers: { "content-type": "text/event-stream" },
        });
      });
      closes.push(link.close);
      const endpoint = await createMcpEndpoint();
      closes.push(endpoint.close);
      endpoint.relay.connect(link.sender);
      const request = (suffix: string, init?: RequestInit) =>
        fetch(endpoint.origin + suffix, {
          ...init,
          headers: { connection: "close", ...init?.headers },
        });
      for (const path of [
        input.path,
        "/mcp/jobs/11111111-1111-4111-8111-111111111111/agt_one",
      ])
        for (const method of ["GET", "DELETE"])
          expect((await request(path, { method })).status).toBe(405);
      expect((await request("/unknown", { method: "POST" })).status).toBe(404);
      expect((await request(input.path, { method: "POST" })).status).toBe(401);
      const oversized = await request(input.path, {
        method: "POST",
        headers: { authorization: input.authorization },
        body: "x".repeat(1024 * 1024 + 1),
      });
      expect(oversized.status).toBe(413);
      expect(seen).toEqual([]);
      await Promise.all(
        ["agt_one", "agt_two", "agt_three"].map(async (agent) => {
          const result = await request(`/mcp/${agent}`, {
            method: "POST",
            headers: {
              authorization: input.authorization,
              "content-type": input.contentType,
            },
            body: input.body,
          });
          expect(result.status).toBe(200);
          expect(await result.text()).toBe(large);
        })
      );
      expect(seen).toHaveLength(3);
      expect(seen[0]).toMatchObject({
        authorization: input.authorization,
        body: input.body,
      });
    });
  });
it("reuses the saved loopback address after a supervisor replacement", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mcp-port-"));
  closes.push(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "port");
  const old = await createMcpEndpoint({ stateFile });
  const origin = old.origin;
  await old.close();
  const next = await createMcpEndpoint({ stateFile });
  closes.push(next.close);
  expect(next.origin).toBe(origin);
});
it("bounds the offline queue and removes cancelled requests", async () => {
  const time = clock();
  const relay = new McpRelay(time);
  const cancel = new AbortController();
  const queued = Array.from({ length: 64 }, () =>
    relay.relay(input, response().out, cancel.signal)
  );
  const overflow = response();
  await relay.relay(input, overflow.out, new AbortController().signal);
  expect(overflow.body()).toContain("queue is full");
  cancel.abort();
  await Promise.all(queued);
  expect(time.timers.size).toBe(0);
});
it("fails a partially streamed reply without retrying it", async () => {
  const relay = new McpRelay(clock());
  const send = vi.fn(async (_value: typeof input, sink: Writable) => {
    sink.write("partial");
    return {
      head: { status: 200, contentType: "text/event-stream" },
      finished: Promise.reject(
        new UpcallFailure(
          { code: "unknown_outcome", message: "lost" },
          "outcome_unknown"
        )
      ),
    };
  });
  relay.connect({ request: send });
  const r = response();
  r.out.on("error", () => {});
  await relay.relay(input, r.out, new AbortController().signal);
  expect(r.out.destroyed).toBe(true);
  expect(send).toHaveBeenCalledOnce();
});
it("notifies once before persisting a replacement port; a free saved port stops nothing", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mcp-conflict-"));
  closes.push(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "port");
  const changed = vi.fn(async () => {});
  const log = vi.fn();
  const old = await createMcpEndpoint({ stateFile });
  closes.push(old.close);
  const next = await createMcpEndpoint({
    stateFile,
    onPortChanged: changed,
    log,
  });
  expect(changed).toHaveBeenCalledExactlyOnceWith(old.origin, next.origin);
  expect(log).toHaveBeenCalledOnce();
  expect(next.origin).not.toBe(old.origin);
  await next.close();
  changed.mockClear();
  const again = await createMcpEndpoint({ stateFile, onPortChanged: changed });
  closes.push(again.close);
  expect(again.origin).toBe(next.origin);
  expect(changed).not.toHaveBeenCalled();
});
