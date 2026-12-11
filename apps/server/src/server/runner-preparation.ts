import type { FastifyReply } from "fastify";
import { RUNNER_PREPARATION_RETRY_MESSAGE } from "../runners/host.js";

export interface PreparationClock {
  after(ms: number, callback: () => void): () => void;
}
const clock: PreparationClock = {
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

export class RunnerPreparing extends Error {
  constructor() {
    super(RUNNER_PREPARATION_RETRY_MESSAGE);
  }
  respond(reply: FastifyReply) {
    return reply.code(503).header("Retry-After", "10").send({
      error: this.message,
      code: "runner_preparing",
    });
  }
}

// Shared by the web port and every generation of the HTTPS runner listener.
// Only the response expires. The source keeps preparing its cached payload.
const budgets = new WeakMap<object, ReturnType<typeof createBudget>>();
export function runnerPreparation(source: object, timer = clock) {
  let budget = budgets.get(source);
  if (!budget) {
    budget = createBudget(timer);
    budgets.set(source, budget);
  }
  return budget;
}

function createBudget(timer: PreparationClock) {
  const pending = new Map<
    string,
    { promise: Promise<unknown>; logged: boolean }
  >();
  return async <T>(
    key: string,
    load: () => Promise<T>,
    warn: () => void
  ): Promise<T> => {
    let task = pending.get(key);
    if (!task) {
      task = { promise: Promise.resolve().then(load), logged: false };
      pending.set(key, task);
      const current = task;
      void task.promise.then(
        () => {
          if (pending.get(key) === current) pending.delete(key);
        },
        () => {
          if (pending.get(key) === current) pending.delete(key);
        }
      );
    }
    let cancel = () => {};
    try {
      return await Promise.race([
        task.promise as Promise<T>,
        new Promise<never>((_, reject) => {
          cancel = timer.after(20_000, () => {
            if (!task.logged) {
              task.logged = true;
              warn();
            }
            reject(new RunnerPreparing());
          });
        }),
      ]);
    } finally {
      cancel();
    }
  };
}
