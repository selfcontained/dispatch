import { createProviderPlansReporter as createReporter } from "../../src/agents/provider-plans-reporter.js";
import {
  loadProviderPlans,
  createProviderPlansReporter as createWorkloadReporter,
  type ProviderPlanOptions,
} from "../../../../packages/runner/src/workload/agents/provider-plans.js";

export function createProviderPlansReporter(
  options: Omit<ProviderPlanOptions, "now"> & {
    load?: () => ReturnType<typeof loadProviderPlans>;
  },
  cacheMs?: number
) {
  if (!options.load) return createWorkloadReporter(options, cacheMs);
  return createReporter(
    {
      load: options.load ?? (() => loadProviderPlans(options)),
      log: options.log,
    },
    cacheMs
  );
}
