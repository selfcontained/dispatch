import { vi } from "vitest";
// Capture the instance constructed by runners/local.ts, not another workload.
const fallback = vi.hoisted(() => ({
  workload: undefined as
    | ReturnType<
        (typeof import("../../../../packages/runner/src/workload/agents/checkout-worker.js"))["createCheckoutWorkload"]
      >
    | undefined,
}));
vi.mock(
  "../../../../packages/runner/src/workload/agents/checkout-worker.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../../packages/runner/src/workload/agents/checkout-worker.js")
      >();
    return {
      ...actual,
      createCheckoutWorkload: () => {
        const workload = actual.createCheckoutWorkload();
        fallback.workload = workload;
        return workload;
      },
    };
  }
);

export { fallback };
