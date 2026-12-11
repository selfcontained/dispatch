import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInProcessUpcallLane as upcallLane } from "@dispatch/runner-host/testing";
import {
  RunnerCallError,
  type AgentMcpInput,
  type UpcallHandler,
} from "@dispatch/runner-protocol/contract";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.useRealTimers();
});
const input: AgentMcpInput = {
  path: "/mcp/agt_test",
  authorization: "Bearer token",
  body: "{}",
  contentType: "application/json",
};
async function setup(lane: "local" | "remote", handler: UpcallHandler) {
  const link = await upcallLane(lane, handler);
  cleanups.push(link.close);
  return {
    ...link,
    request: (value = input, signal?: AbortSignal) =>
      link.request(value, signal),
  };
}

for (const lane of ["local", "remote"] as const)
  describe(`${lane} upcalls`, () => {
    it("streams a large SSE body and acknowledges delivery", async () => {
      let finished!: Promise<void>;
      const body = "data: " + "x".repeat(2 * 1024 * 1024) + "\n\n";
      const { request } = await setup(lane, async (_, context) => {
        finished = context.responseFinished;
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        });
      });
      expect(await request()).toEqual({
        head: { status: 200, contentType: "text/event-stream" },
        body,
      });
      await finished;
    });
    it("enforces the receiver body limit even if the sender bypasses validation", async () => {
      let called = false;
      const link = await setup(lane, async () => {
        called = true;
        return new Response();
      });
      const reply = new Promise<any>((resolve) => {
        const receive = (chunk: Buffer) => {
          for (const line of chunk.toString().trim().split("\n")) {
            const frame = JSON.parse(line);
            if (frame.up === 900) {
              link.runner.off("data", receive);
              resolve(frame);
            }
          }
        };
        link.runner.on("data", receive);
      });
      link.runner.write(
        JSON.stringify({
          up: 900,
          op: "agent.mcp",
          input: { ...input, body: "é".repeat(1024 * 1024) },
        }) + "\n"
      );
      expect(await reply).toMatchObject({
        up: 900,
        ok: false,
        error: { code: "too_large" },
      });
      expect(called).toBe(false);
    });
    for (const side of ["controller", "runner"] as const)
      it(`fails a partial body when ${side} closes`, async () => {
        let received!: () => void;
        const firstChunk = new Promise<void>((resolve) => {
          received = resolve;
        });
        let delivered!: Promise<void>;
        const link = await setup(lane, async (_, context) => {
          delivered = context.responseFinished;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode("data: partial\n\n")
                );
              },
            }),
            { headers: { "content-type": "text/event-stream" } }
          );
        });
        vi.useFakeTimers();
        const result = await link.sender.request(
          input,
          new Writable({
            write(_, __, done) {
              received();
              done();
            },
          })
        );
        await firstChunk;
        await vi.advanceTimersByTimeAsync(120_000);
        if (side === "controller") link.connection.close();
        else link.runner.destroy();
        await expect(result.finished).rejects.toMatchObject({
          code: "unknown_outcome",
          delivery: "outcome_unknown",
        });
        await delivered;
      });
    it("marks a mid-body peer interrupt as an unknown outcome", async () => {
      let received!: () => void, delivered!: Promise<void>;
      const firstChunk = new Promise<void>((resolve) => {
        received = resolve;
      });
      const link = await setup(lane, async (_, context) => {
        delivered = context.responseFinished;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
            },
          })
        );
      });
      vi.useFakeTimers();
      const reply = await link.sender.request(
        input,
        new Writable({
          write(_, __, done) {
            received();
            done();
          },
        })
      );
      await firstChunk;
      await vi.advanceTimersByTimeAsync(120_000);
      link.connection.streams.interrupt("up:1:body", "cancelled");
      await expect(reply.finished).rejects.toMatchObject({
        code: "cancelled",
        delivery: "outcome_unknown",
      });
      await delivered;
      expect(link.connection.connected).toBe(true);
    });
    it.each(["forbidden", "unavailable"] as const)(
      "preserves typed admission error %s as a failed reply",
      async (code) => {
        const link = await setup(lane, async () => {
          throw new RunnerCallError({ code, message: "Not admitted" });
        });
        await expect(link.request()).rejects.toMatchObject({
          code,
          delivery: "failed",
          message: "Not admitted",
        });
      }
    );
    it("keeps an idle tool response open without a deadline", async () => {
      let release!: () => void, started!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const admitted = new Promise<void>((resolve) => {
        started = resolve;
      });
      let signal!: AbortSignal;
      const link = await setup(lane, async (_, context) => {
        signal = context.signal;
        started();
        await held;
        return new Response("done");
      });
      vi.useFakeTimers();
      const pending = link.request();
      await admitted;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(signal.aborted).toBe(false);
      release();
      expect((await pending).body).toBe("done");
    });
    it("settles a handler error after an unbounded pre-head wait", async () => {
      let started!: () => void,
        release!: () => void,
        responseFinished!: Promise<void>;
      const admitted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const link = await setup(lane, async (_, context) => {
        if (++calls > 1) return new Response("next request");
        responseFinished = context.responseFinished;
        started();
        await held;
        throw new Error("Handler failed");
      });
      vi.useFakeTimers();
      const pending = link.request();
      void pending.catch(() => {});
      await admitted;
      await vi.advanceTimersByTimeAsync(120_000);
      release();
      await expect(pending).rejects.toMatchObject({
        code: "unavailable",
        delivery: "failed",
        message: "Handler failed",
      });
      await responseFinished;
      expect((await link.request()).body).toBe("next request");
    });
    it("preserves the existing blocked receiver's sender-open timeout", async () => {
      const link = await setup(lane, async () => new Response());
      vi.useFakeTimers();
      const transfer = link.connection.streams.receive(
        "existing-blocked-receiver",
        new Writable({
          write(_, __, done) {
            done();
          },
        }),
        undefined,
        { stall: "blocked" }
      );
      const refused = expect(transfer).rejects.toMatchObject({
        code: "timeout",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await refused;
    });
    it("bounds both peers to 64 in-flight upcalls", async () => {
      let admitted = 0,
        allStarted!: () => void,
        release!: () => void;
      const started = new Promise<void>((resolve) => {
        allStarted = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const link = await setup(lane, async () => {
        if (++admitted === 64) allStarted();
        await held;
        return new Response("ok");
      });
      const aborter = new AbortController();
      const pending = Array.from({ length: 64 }, () =>
        link.request(input, aborter.signal)
      );
      const settled = Promise.allSettled(pending);
      await started;
      await expect(link.request()).rejects.toMatchObject({
        code: "unavailable",
        delivery: "not_sent",
      });
      const refused = new Promise<unknown>((resolve) => {
        const receive = (chunk: Buffer) => {
          for (const line of chunk.toString().trim().split("\n")) {
            const frame = JSON.parse(line);
            if (frame.up === 901) {
              link.runner.off("data", receive);
              resolve(frame);
            }
          }
        };
        link.runner.on("data", receive);
      });
      link.runner.write(
        JSON.stringify({ up: 901, op: "agent.mcp", input }) + "\n"
      );
      expect(await refused).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      });
      expect(admitted).toBe(64);
      aborter.abort();
      release();
      await settled;
    });
    it("rejects oversized input before sending", async () => {
      let called = false;
      const { request } = await setup(lane, async () => {
        called = true;
        return new Response();
      });
      await expect(
        request({ ...input, body: "x".repeat(1024 * 1024 + 1) })
      ).rejects.toMatchObject({ code: "too_large" });
      expect(called).toBe(false);
    });
    it("cancels the controller's request", async () => {
      let started!: () => void, cancelled!: () => void;
      const start = new Promise<void>((resolve) => {
        started = resolve;
      });
      const cancel = new Promise<void>((resolve) => {
        cancelled = resolve;
      });
      const { request } = await setup(lane, async (_, { signal }) => {
        started();
        signal.addEventListener("abort", cancelled, { once: true });
        return new Promise(() => {});
      });
      vi.useFakeTimers();
      const aborter = new AbortController();
      const pending = request(input, aborter.signal);
      void pending.catch(() => {});
      await start;
      await vi.advanceTimersByTimeAsync(120_000);
      aborter.abort();
      await expect(pending).rejects.toMatchObject({
        code: "cancelled",
        delivery: "outcome_unknown",
      });
      await cancel;
    });
    for (const side of ["controller", "runner"] as const)
      it(`reports unknown outcome on ${side} close after send`, async () => {
        let started!: () => void;
        const start = new Promise<void>((resolve) => {
          started = resolve;
        });
        const link = await setup(lane, async () => {
          started();
          return new Promise(() => {});
        });
        vi.useFakeTimers();
        const pending = link.request();
        void pending.catch(() => {});
        await start;
        await vi.advanceTimersByTimeAsync(120_000);
        if (side === "controller") link.connection.close();
        else link.runner.destroy();
        await expect(pending).rejects.toMatchObject({
          code: "unknown_outcome",
          delivery: "outcome_unknown",
        });
        await expect(link.request()).rejects.toMatchObject({
          code: "unavailable",
          delivery: "not_sent",
        });
      });
  });
