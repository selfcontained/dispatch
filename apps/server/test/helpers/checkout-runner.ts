import { shouldSkipAutomaticMacPathProbe } from "../../src/shared/mac-path-privacy.js";
import {
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { checkoutHandlers } from "../../../../packages/runner/src/core/checkout.js";
import type { StoredBinding } from "../../../../packages/runner/src/local/bindings.js";
import { checkoutWorkload, workspaceWorkload } from "./checkout-workload.js";
import { createLaunchFolderProbes } from "../../../../packages/runner/src/workload/agents/local-workspace-probes.js";
import type { CheckoutCommandRunners } from "../../src/runners/directory.js";
import type { CheckoutSession } from "../../src/runners/local.js";
/** Unit-test transport serving core handlers; production has no controller workload. */
export function testCheckoutRunners(
  agent?:
    | Partial<CheckoutSession>
    | ((id: string) => Partial<CheckoutSession> | undefined)
): CheckoutCommandRunners {
  const store = {
    get: async (id: string): Promise<StoredBinding | null> => {
      const row = typeof agent === "function" ? agent(id) : agent;
      return row && (row.id ?? "") === id
        ? {
            version: 1,
            session: id,
            path: row.cwd!,
            currentPath: row.workspacePath ?? null,
            checkout: {
              path: row.worktreePath ?? row.cwd!,
              ownership: row.worktreePath ? "owned" : "external",
              branch: row.worktreeBranch ?? null,
              base: null,
            },
            source: "import",
          }
        : null;
    },
    origin: async () => null,
  };
  const handlers = checkoutHandlers(store, {
    workload: checkoutWorkload,
    workspace: workspaceWorkload,
  });
  const probes = createLaunchFolderProbes((path, home) =>
    shouldSkipAutomaticMacPathProbe(path, home)
  );
  const peer = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    call: (async (op, input, options) => {
      if (op === "path.resolve") {
        const { path, ...rest } = input as { path: string };
        return "automatic" in rest && rest.automatic
          ? probes.inspect(path)
          : workspaceWorkload.resolvePath(path, rest);
      }
      if (op === "path.complete") return probes.complete(input as never);
      if (op === "git.remoteHeads") return probes.remoteHeads(input as never);
      const handler = handlers[op];
      if (!handler)
        throw new RunnerCallError({ code: "unsupported", message: op });
      return handler(
        input as never,
        { signal: options?.signal, emit: () => {} } as never
      );
    }) as Runner["call"],
  } as unknown as Runner;
  return { child: () => peer };
}
