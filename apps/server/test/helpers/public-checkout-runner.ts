import { afterEach } from "vitest";
import { type Runner } from "@dispatch/runner-protocol/contract";
import type {
  CheckoutCommandRunners,
  CheckoutSession,
} from "@dispatch/runner-host";
import { startInProcessCheckoutRunner } from "./inprocess-checkout-runner.js";
const active = new Set<
  Promise<Awaited<ReturnType<typeof startInProcessCheckoutRunner>>>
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
/** Application callers use the typed fake; handlers execute directly without a carrier. */
export function testCheckoutRunners(
  agent?:
    | Partial<CheckoutSession>
    | ((id: string) => Partial<CheckoutSession> | undefined),
  script: Pick<
    NonNullable<Parameters<typeof startInProcessCheckoutRunner>[0]>,
    "execute"
  > = {}
): { child: () => Runner } {
  // Folder reads have no session binding; share one in-process fixture per test.
  if (!agent && !script.execute && unbound) return unbound;
  const runners = new Map<
    string,
    Promise<Awaited<ReturnType<typeof startInProcessCheckoutRunner>>>
  >();
  let latest:
    | Awaited<ReturnType<typeof startInProcessCheckoutRunner>>
    | undefined;
  const get = async (input: unknown) => {
    const id =
      (input as { target?: { session?: string }; session?: string }).target
        ?.session ??
      (input as { session?: string }).session ??
      "";
    let pending = runners.get(id);
    if (!pending) {
      const row = typeof agent === "function" ? agent(id) : agent;
      pending = startInProcessCheckoutRunner({
        ...script,
        agents: row && row.id === id ? [row] : [],
      }).then((fixture) => {
        const stop = fixture.stop;
        fixture.stop = async () => {
          runners.delete(id);
          await stop();
        };
        return fixture;
      });
      runners.set(id, pending);
      active.add(pending);
      const created = pending;
      void created.catch(() => active.delete(created));
    }
    latest = await pending;
    return latest.session;
  };
  const peer: Runner = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    describe: () => {
      if (!latest)
        throw new Error(
          "Checkout fixture has not started; use startInProcessCheckoutRunner for discovery tests"
        );
      return latest.session.describe();
    },
    call: async (op, input, options) =>
      (await get(input)).call(op, input, options),
    open: async (op, input, options) =>
      (await get(input)).open(op, input, options),
  };
  const result = { child: () => peer } satisfies CheckoutCommandRunners;
  if (!agent && !script.execute) unbound = result;
  return result;
}
export * from "./checkout-reads.js";
