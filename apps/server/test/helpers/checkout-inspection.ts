import type { CheckoutQuery, CheckoutReply } from "@dispatch/runner-protocol";
import { inspectAgentCheckout } from "./public-checkout-runner.js";
import { testCheckoutRunners } from "./public-checkout-runner.js";
import {
  runnerDirectory,
  defaultRunnerPlacement,
} from "./runner-host-public.js";
import { pathFromWire } from "@dispatch/runner-protocol/contract";
export const defaultBranchFiles = {
  get: async (cwd: string, dirs: string[], wait = false) => ({
    kind: "defaultBranchFiles" as const,
    ...(await runnerDirectory(testCheckoutRunners())
      .for(defaultRunnerPlacement())
      .call("checkout.defaultFiles", {
        target: { path: pathFromWire(cwd) },
        dirs,
        wait,
      })),
  }),
};
export async function inspectCheckout(
  cwd: string,
  query: CheckoutQuery,
  _options?: { recordedBase?: boolean; unresolvedBase?: string }
): Promise<CheckoutReply> {
  if (query.kind === "defaultBranchFiles")
    return defaultBranchFiles.get(cwd, query.directories, query.waitForRefresh);
  const row = {
    id: "agt_inspection_fixture",
    cwd,
    worktreePath: null,
    workspacePath: null,
  };
  return inspectAgentCheckout(row as never, query, testCheckoutRunners(row));
}
