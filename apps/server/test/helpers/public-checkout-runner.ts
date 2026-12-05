import { afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import {
  RunnerCallError,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type {
  CheckoutCommandRunners,
  CheckoutSession,
} from "@dispatch/runner-host";
import { startPublicRunner } from "./public-runner.js";
const active = new Set<
  Promise<Awaited<ReturnType<typeof startPublicRunner>>>
>();
let unbound: { child: () => Runner } | undefined;
afterEach(async () => {
  unbound = undefined;
  const pending = [...active];
  active.clear();
  await Promise.all(
    pending.map(async (p) => {
      const runner = await p;
      await runner.stop();
    })
  );
});
/** App integration always crosses the host's public lifecycle and operation facade. */
export function testCheckoutRunners(
  agent?:
    | Partial<CheckoutSession>
    | ((id: string) => Partial<CheckoutSession> | undefined)
): { child: () => Runner } {
  // Folder reads have no session binding; share one real runner per test.
  if (!agent && unbound) return unbound;
  const runners = new Map<
    string,
    Promise<Awaited<ReturnType<typeof startPublicRunner>>>
  >();
  let latest: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
  const get = async (input: unknown) => {
    const id =
      (input as { target?: { session?: string }; session?: string }).target
        ?.session ??
      (input as { session?: string }).session ??
      "";
    let pending = runners.get(id);
    if (!pending) {
      const row = typeof agent === "function" ? agent(id) : agent;
      pending = (async () => {
        const home = await mkdtemp("/tmp/app-checkout-home-");
        let runner: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
        try {
          runner = await startPublicRunner({
            env: { HOME: home, PATH: process.env.PATH! },
            agents: row && row.id === id ? [row] : [],
          });
          const stop = runner.stop;
          runner.stop = async () => {
            runners.delete(id);
            await stop();
            await rm(home, { recursive: true, force: true });
          };
          if (row?.id === id && row.cwd) {
            const deadline = Date.now() + 5000;
            while (true) {
              try {
                await runner.lifecycle
                  .connection()!
                  .call("workspace.describe", { session: sessionFromWire(id) });
                break;
              } catch (error) {
                if (
                  !(error instanceof RunnerCallError) ||
                  error.code !== "not_found" ||
                  Date.now() >= deadline
                )
                  throw error;
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
            }
          }
          return runner;
        } catch (error) {
          await runner?.stop();
          await rm(home, { recursive: true, force: true });
          throw error;
        }
      })();
      runners.set(id, pending);
      active.add(pending);
      const created = pending;
      void created.catch(() => active.delete(created));
    }
    latest = await pending;
    return latest.lifecycle.connection()!;
  };
  const peer: Runner = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    describe: () => {
      if (!latest)
        throw new Error(
          "Checkout fixture has not started; use startPublicRunner for discovery tests"
        );
      return latest.lifecycle.connection()!.describe();
    },
    call: async (op, input, options) =>
      (await get(input)).call(op, input, options),
    open: async (op, input, options) =>
      (await get(input)).open(op, input, options),
  };
  const result = { child: () => peer } satisfies CheckoutCommandRunners;
  if (!agent) unbound = result;
  return result;
}
export * from "./checkout-reads.js";
