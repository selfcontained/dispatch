import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Pool } from "pg";
import { scheduledMessageCadence } from "@dispatch/shared";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";
import { ScheduledMessageService } from "../src/scheduled-messages/service.js";
import {
  nextBoundary,
  validateSchedule,
} from "../src/scheduled-messages/validation.js";
import type { AgentManager } from "./helpers/agent-manager.js";
import type { StreamService } from "../src/chat/service.js";
import type {
  PromptOptions,
  PromptSource,
} from "../src/agents/acp/prompt-source.js";

import Fastify from "fastify";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerScheduledMessageTools } from "../src/shared/mcp/scheduled-message-tools.js";
import { registerScheduledMessageRoutes } from "../src/routes/scheduled-messages.js";

let pool: Pool;
const id = "agt_scheduled_test";
let service: ScheduledMessageService;
let source: PromptSource;
let options: PromptOptions;
let accept: () => void;
let settle: () => void;
let reject: (error: Error) => void;
let prompt: ReturnType<typeof vi.fn>;
let live = true;
let notice: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.fn>;
let outcome: ReturnType<typeof vi.fn>;
let refreshNotice: ReturnType<typeof vi.fn>;
const input = () => ({
  title: "Check deployment",
  message: "Check it",
  deliver_at: new Date(Date.now() + 1000).toISOString(),
  interval_seconds: 300,
  stop_when: "Deployment complete",
  max_deliveries: 20,
});
const deliveryWork = new Set<Promise<void>>();
/** Observe the service callback's returned promise, including its serialized DB work. */
function deliverySignal() {
  const signal = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  void finished.promise.catch(() => {});
  const then = signal.promise.then.bind(signal.promise);
  const observe = (run: () => unknown) => {
    let work: Promise<unknown>;
    try {
      work = Promise.resolve(run());
    } catch (error) {
      work = Promise.reject(error);
    }
    void work.then(
      () => finished.resolve(),
      (error) => finished.reject(error)
    );
    return work;
  };
  signal.promise.then = ((
    fulfilled?: (value: void) => unknown,
    rejected?: (error: unknown) => unknown
  ) =>
    then(
      (value) => observe(() => (fulfilled ? fulfilled(value) : value)),
      (error) =>
        observe(() => {
          if (rejected) return rejected(error);
          throw error;
        })
    )) as typeof signal.promise.then;
  return {
    promise: signal.promise,
    resolve() {
      deliveryWork.add(finished.promise);
      signal.resolve();
    },
    reject(error: Error) {
      deliveryWork.add(finished.promise);
      signal.reject(error);
    },
  };
}
async function flush() {
  const work = [...deliveryWork];
  await Promise.all(work);
  for (const flight of work) deliveryWork.delete(flight);
}
afterEach(async () => {
  try {
    await flush();
  } finally {
    service?.stop();
    vi.useRealTimers();
  }
});
beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    "INSERT INTO agents(id,name,cwd,status) VALUES ($1,'Scheduler','/tmp','running')",
    [id]
  );
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await pool.query("DELETE FROM scheduled_messages");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  live = true;
  prompt = vi.fn((_id, _text, s, opts) => {
    source = s;
    options = opts;
    const accepted = deliverySignal(),
      settled = deliverySignal();
    accept = accepted.resolve;
    reject = accepted.reject;
    settle = settled.resolve;
    return { accepted: accepted.promise, settled: settled.promise };
  });
  notice = vi.fn(async () => ({ id: crypto.randomUUID() }));
  warn = vi.fn();
  outcome = vi.fn(async () => {});
  refreshNotice = vi.fn(async () => {});
  // Keep SQL's eligibility clock aligned with the injected application clock.
  // The real query/filter still executes against this suite's isolated database.
  const clockPool = new Proxy(pool, {
    get(target, key, receiver) {
      if (key !== "query") return Reflect.get(target, key, receiver);
      return (sql: string, values: unknown[] = []) => {
        if (!/\bnow\(\)/i.test(sql)) return pool.query(sql, values);
        const clock = `$${values.length + 1}::timestamptz`;
        return pool.query(sql.replace(/\bnow\(\)/gi, clock), [
          ...values,
          new Date(Date.now()).toISOString(),
        ]);
      };
    },
  });
  service = new ScheduledMessageService(
    clockPool,
    {
      getAgent: async () => ({ id, status: "running" }),
      getTerminalAccess: async () => ({ mode: live ? "live" : "inert" }),
      promptAgent: prompt,
    } as unknown as AgentManager,
    {
      scheduledNoticeOutcome: outcome,
      scheduledNoticePending: async () => {},
      scheduledNotice: notice,
      refreshScheduledNotice: refreshNotice,
      resolvePromptSource: async (_id: string, s: PromptSource) => s,
    } as unknown as StreamService,
    { warn }
  );
});
describe("scheduled messages", () => {
  it("accepts exactly 500 trimmed UTF-16 units without truncation", async () => {
    const message = "😀".repeat(250);
    const s = await service.create(id, {
      ...input(),
      message: `  ${message}  `,
      stop_when: "x".repeat(500),
    });
    expect(s.message).toBe(message);
    expect(s.stopWhen).toHaveLength(500);
  });
  it.each(["message", "stop_when"] as const)(
    "rejects oversized agent recurring %s before any write",
    async (field) => {
      const connect = vi.spyOn(pool, "connect");
      try {
        await expect(
          service.create(id, { ...input(), [field]: "x".repeat(501) })
        ).rejects.toThrow("keep context in task/conversation records");
        expect(connect).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
      } finally {
        connect.mockRestore();
      }
      expect(await service.list(id)).toHaveLength(0);
    }
  );
  it("retains long agent one-offs and human recurring reminders", async () => {
    const message = "x".repeat(8000);
    expect(
      (
        await service.create(id, {
          ...input(),
          interval_seconds: undefined,
          message,
        })
      ).message
    ).toBe(message);
    expect(
      (
        await service.create(
          id,
          { ...input(), message, stop_when: "x".repeat(2000) },
          "human"
        )
      ).message
    ).toBe(message);
  });
  it("uses trusted entry-point origin rather than request-body bypasses", async () => {
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    registerScheduledMessageTools(
      {
        registerTool: (
          name: string,
          _config: unknown,
          handler: (input: unknown) => Promise<unknown>
        ) => handlers.set(name, handler),
      } as unknown as McpServer,
      new Set(["schedule_message"]),
      id,
      service
    );
    const long = { ...input(), message: "x".repeat(501) };
    expect(await handlers.get("schedule_message")!(long)).toMatchObject({
      isError: true,
    });
    expect(
      await handlers.get("schedule_message")!({ ...long, origin: "human" })
    ).toMatchObject({ isError: true });
    expect(await service.list(id)).toHaveLength(0);
    const app = Fastify();
    await registerScheduledMessageRoutes(app, service);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/agents/${id}/scheduled-messages`,
        payload: long,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().message).toBe(long.message);
    } finally {
      await app.close();
    }
  });
  it("delivers and cancels existing oversized schedules without creation revalidation", async () => {
    const s = await service.create(id, input());
    const message = "legacy ".repeat(200);
    await pool.query("UPDATE scheduled_messages SET payload=$2 WHERE id=$1", [
      s.id,
      JSON.stringify({ ...s, message, stopWhen: message }),
    ]);
    await service.tick(Date.parse(s.deliverAt));
    expect(prompt).toHaveBeenCalledWith(
      id,
      expect.stringContaining(message),
      expect.anything(),
      expect.anything()
    );
    await service.change(id, s.id, "cancel");
    expect((await service.list(id))[0]!.status).toBe("cancelled");
    reject(new Error("cancelled"));
    settle();
    await flush();
  });

  it("summarizes the earliest eligible delivery per agent and follows schedule changes", async () => {
    expect(await service.upcoming()).toEqual({});
    const later = await service.create(id, {
      ...input(),
      deliver_at: new Date(Date.now() + 120000).toISOString(),
    });
    const early = await service.create(id, {
      ...input(),
      deliver_at: new Date(Date.now() + 60000).toISOString(),
    });
    expect(await service.upcoming()).toEqual({
      [id]: { id: early.id, nextDueAt: early.nextDueAt },
    });
    for (const status of [
      "paused",
      "uncertain",
      "cancelled",
      "completed",
      "expired",
      "limit_reached",
    ]) {
      await pool.query(
        "UPDATE scheduled_messages SET payload = jsonb_set(payload, '{status}', to_jsonb($2::text)) WHERE id=$1",
        [early.id, status]
      );
      expect(await service.upcoming()).toEqual({
        [id]: { id: later.id, nextDueAt: later.nextDueAt },
      });
    }
    await service.change(id, later.id, "pause");
    expect(await service.upcoming()).toEqual({});
    await service.change(id, later.id, "resume");
    expect((await service.upcoming())[id]?.id).toBe(later.id);
    for (const patch of [
      { expiresAt: new Date(Date.now() - 1000).toISOString() },
      { deliveredCount: later.maxDeliveries },
      { nextDueAt: later.expiresAt },
    ]) {
      await pool.query("UPDATE scheduled_messages SET payload=$2 WHERE id=$1", [
        later.id,
        JSON.stringify({ ...later, ...patch }),
      ]);
      expect(await service.upcoming()).toEqual({});
    }
    const dueAt = new Date(Date.now() - 1000).toISOString();
    await pool.query("UPDATE scheduled_messages SET payload=$2 WHERE id=$1", [
      later.id,
      JSON.stringify({
        ...later,
        nextDueAt: later.expiresAt,
        outstanding: { phase: "pending", dueAt },
      }),
    ]);
    expect((await service.upcoming())[id]).toEqual({
      id: later.id,
      nextDueAt: dueAt,
    });
  });
  it.each([
    [90, "Every 1 minute 30 seconds"],
    [100, "Every 1 minute 40 seconds"],
    [7200, "Every 2 hours"],
  ] as const)("formats %s seconds in whole units", (seconds, text) => {
    expect(scheduledMessageCadence(seconds)).toBe(text);
  });
  it("settles unconfirmed delivery presentation when restart suspends submitting work", async () => {
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt));
    await options.beforeSubmit!();
    const blockId = (await service.list(id))[0]!.outstanding!.blockId;
    await service.start();
    service.stop();
    expect(outcome).toHaveBeenCalledWith(blockId, id, false, "uncertain");
    await flush();
    expect((await service.list(id))[0]!.status).toBe("uncertain");
    settle();
  });
  it.each(["completed", "expired", "limit_reached", "cancelled"])(
    "does not rewrite terminal %s history on cancellation",
    async (status) => {
      const s = await service.create(id, input());
      await pool.query(
        "UPDATE scheduled_messages SET payload=jsonb_set(payload,'{status}',to_jsonb($2::text)) WHERE id=$1",
        [s.id, status]
      );
      for (const completed of [false, true]) {
        const result = await service.change(id, s.id, "cancel", completed);
        expect(result.status).toBe(status);
        expect((await service.list(id))[0]!.status).toBe(status);
      }
    }
  );
  it("returns the committed schedule when notice creation fails and recovers its card later", async () => {
    notice.mockRejectedValueOnce(new Error("stream unavailable"));
    const s = await service.create(id, input());
    expect(s.status).toBe("active");
    expect(s.cardId).toBeNull();
    expect(await service.list(id)).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    const paused = await service.change(id, s.id, "pause");
    expect(paused.cardId).not.toBeNull();
    expect((await service.list(id))[0]!.cardId).toBe(paused.cardId);
  });
  it("returns success when saving the card fails after schedule commit", async () => {
    const spy = vi
      .spyOn(pool, "query")
      .mockImplementationOnce(
        () => Promise.reject(new Error("card save unavailable")) as never
      );
    try {
      const s = await service.create(id, input());
      expect(s.status).toBe("active");
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
    expect(await service.list(id)).toHaveLength(1);
  });
  it("collapses four ticks until pickup, counts acceptance, then keeps original cadence", async () => {
    const s = await service.create(id, input());
    const due = Date.parse(s.deliverAt);
    await service.tick(due);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]![1]).toContain("In background, use post");
    expect(await options.beforeSubmit!()).toBe(true);
    accept();
    await flush();
    await service.tick(due + 15 * 60 * 1000);
    let current = (await service.list(id))[0]!;
    expect(current.outstanding?.ticks).toBe(4);
    expect(current.deliveredCount).toBe(1);
    expect(prompt).toHaveBeenCalledTimes(1);
    await service.receipt({
      type: "steering_picked_up",
      agentId: id,
      receiptId: "receipt",
      source,
      at: new Date().toISOString(),
    });
    current = (await service.list(id))[0]!;
    expect(current.outstanding).toBeNull();
    settle();
    await flush();
  });
  it.each(["pickedUp", "settled"] as const)(
    "publishes recurring boundaries during accepted delivery ticks and release by %s",
    async (reason) => {
      let observedNextDueAt: string | undefined;
      refreshNotice.mockImplementation(async () => {
        // Represents an already-mounted summary observer refetching when the
        // card notice arrives: it must see the committed timing immediately.
        observedNextDueAt = (await service.upcoming())[id]?.nextDueAt;
      });
      const schedule = await service.create(id, input());
      const due = Date.parse(schedule.deliverAt);
      await service.tick(due);
      expect(await options.beforeSubmit!()).toBe(true);
      accept();
      await flush();
      expect((await service.list(id))[0]!.outstanding?.phase).toBe("accepted");
      const beforeRelease = (await service.upcoming())[id]!;
      expect(beforeRelease.nextDueAt).toBe(
        new Date(due + 300000).toISOString()
      );
      expect(observedNextDueAt).toBe(beforeRelease.nextDueAt);
      refreshNotice.mockClear();
      observedNextDueAt = undefined;

      const clock = vi.spyOn(Date, "now").mockReturnValue(due + 300001);
      try {
        // Cadence advances while the accepted delivery still waits for pickup.
        await service.tick(Date.now());
        expect((await service.list(id))[0]!.outstanding?.phase).toBe(
          "accepted"
        );
        expect(observedNextDueAt).toBe(new Date(due + 600000).toISOString());
        expect(refreshNotice).toHaveBeenCalledOnce();
        refreshNotice.mockClear();
        observedNextDueAt = undefined;

        // Pickup/settlement crosses another boundary without a scheduler tick.
        const now = due + 600001;
        clock.mockReturnValue(now);
        if (reason === "pickedUp") {
          await service.receipt({
            type: "steering_picked_up",
            agentId: id,
            receiptId: "late-pickup",
            source,
            at: new Date(now).toISOString(),
          });
        } else {
          settle();
        }
        await flush();
        const nextDueAt = new Date(due + 900000).toISOString();
        {
          expect(refreshNotice).toHaveBeenCalledWith(
            id,
            schedule.cardId,
            schedule.id,
            expect.any(String),
            expect.objectContaining({ status: "active", nextDueAt })
          );
        }
        expect(observedNextDueAt).toBe(nextDueAt);
        expect((await service.list(id))[0]!.outstanding).toBeNull();
        expect((await service.upcoming())[id]).toEqual({
          id: schedule.id,
          nextDueAt,
        });
      } finally {
        clock.mockRestore();
      }
    }
  );
  it("cancels unaccepted queued delivery but leaves accepted delivery in place", async () => {
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt));
    await service.change(id, s.id, "cancel");
    expect(options.signal?.aborted).toBe(true);
    expect(await options.beforeSubmit!()).toBe(false);
    reject(new Error("cancelled"));
    settle();
    await flush();
    const other = await service.create(id, input());
    await service.tick(Date.parse(other.deliverAt));
    await options.beforeSubmit!();
    accept();
    await flush();
    await service.change(id, other.id, "cancel");
    const cancelled = (await service.list(id)).find((s) => s.id === other.id)!;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.outstanding?.phase).toBe("accepted");
    expect(cancelled.deliveredCount).toBe(1);
    settle();
    await flush();
  });
  it("enforces expiry at submission, even if the message became due earlier", async () => {
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt));
    await pool.query(
      "UPDATE scheduled_messages SET payload=jsonb_set(payload,'{expiresAt}',to_jsonb($2::text)) WHERE id=$1",
      [s.id, new Date(Date.now() - 1).toISOString()]
    );
    expect(await options.beforeSubmit!()).toBe(false);
    await service.tick();
    expect((await service.list(id))[0]!.status).toBe("expired");
    reject(new Error("expired"));
    settle();
    await flush();
  });
  it("suspends ambiguous acceptance even when paused during submission", async () => {
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt));
    await options.beforeSubmit!();
    await service.change(id, s.id, "pause");
    reject(new Error("connection lost after submission"));
    settle();
    await flush();
    expect((await service.list(id))[0]!.status).toBe("uncertain");
  });

  it("does not resume after its final delivery was accepted while paused", async () => {
    const s = await service.create(id, { ...input(), max_deliveries: 1 });
    await service.tick(Date.parse(s.deliverAt));
    await options.beforeSubmit!();
    await service.change(id, s.id, "pause");
    accept();
    await flush();
    const resumed = await service.change(id, s.id, "resume");
    expect(resumed.status).toBe("limit_reached");
    settle();
    await flush();
  });

  it("returns declined steering to pending for safe queued recovery", async () => {
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt));
    await options.beforeSubmit!();
    await options.onDeferred!();
    expect((await service.list(id))[0]!.outstanding?.phase).toBe("pending");
    await service.change(id, s.id, "cancel");
    reject(new Error("cancelled"));
    settle();
    await flush();
  });

  it("resumes on a future boundary without paused catch-up", async () => {
    const s = await service.create(id, input());
    await service.change(id, s.id, "pause");
    const resumed = await service.change(id, s.id, "resume");
    expect(resumed.status).toBe("active");
    expect(Date.parse(resumed.nextDueAt)).toBeGreaterThan(Date.now());
  });
  it("retains one pending occurrence while offline and recovers it after restart", async () => {
    live = false;
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt) + 15 * 60 * 1000);
    expect(prompt).not.toHaveBeenCalled();
    expect((await service.list(id))[0]!.outstanding?.ticks).toBe(4);
    await service.start();
    service.stop();
    live = true;
    await service.tick();
    expect(prompt).toHaveBeenCalledTimes(1);
    await options.beforeSubmit!();
    accept();
    settle();
    await flush();
  });
  it("suspends ambiguous accepted delivery after restart rather than resending", async () => {
    const s = await service.create(id, input());
    await service.tick(Date.parse(s.deliverAt));
    await options.beforeSubmit!();
    accept();
    await flush();
    await service.start();
    service.stop();
    await flush();
    expect((await service.list(id))[0]!.status).toBe("uncertain");
    expect(prompt).toHaveBeenCalledTimes(1);
    settle();
    await flush();
  });
  it("waits for the one-shot completion commit before reading its outcome", async () => {
    const schedule = await service.create(id, {
      title: "Once",
      message: "Check",
      deliver_at: input().deliver_at,
    });
    await service.tick(Date.parse(schedule.deliverAt));
    await options.beforeSubmit!();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const query = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation((async (
      sql: string,
      values: unknown[]
    ) => {
      if (
        sql.startsWith("UPDATE scheduled_messages SET payload=$2") &&
        JSON.parse(values[1] as string).status === "completed"
      ) {
        entered.resolve();
        await release.promise;
      }
      return query(sql, values);
    }) as typeof pool.query);
    try {
      accept();
      settle();
      let finished = false;
      const drained = flush().then(() => {
        finished = true;
      });
      await entered.promise;
      expect(finished).toBe(false);
      expect((await service.list(id))[0]!.status).toBe("active");
      release.resolve();
      await drained;
      expect((await service.list(id))[0]!.status).toBe("completed");
    } finally {
      release.resolve();
      await flush();
      spy.mockRestore();
    }
  });
  it("ends one-shots automatically and enforces the ten-schedule cap", async () => {
    const s = await service.create(id, {
      title: "Once",
      message: "Check",
      deliver_at: input().deliver_at,
    });
    await service.tick(Date.parse(s.deliverAt));
    await options.beforeSubmit!();
    accept();
    settle();
    await flush();
    expect((await service.list(id))[0]!.status).toBe("completed");
    for (let n = 0; n < 10; n++) await service.create(id, input());
    await expect(service.create(id, input())).rejects.toThrow("ten");
  });
  it("requires bounded recurrence and validates lifetime and timezone", () => {
    const now = Date.now();
    expect(() =>
      validateSchedule({ ...input(), max_deliveries: undefined }, now)
    ).toThrow("Recurring");
    expect(() =>
      validateSchedule(
        { ...input(), expires_at: new Date(now + 8 * 86400000).toISOString() },
        now
      )
    ).toThrow("seven days");
    expect(
      nextBoundary(
        "2026-01-01T00:00:00Z",
        300,
        Date.parse("2026-01-01T00:22:00Z")
      )
    ).toBe("2026-01-01T00:25:00.000Z");
  });
});
