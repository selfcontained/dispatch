import {
  operationOutcome,
  type OpName,
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { shouldSkipAutomaticMacPathProbe } from "../../src/shared/mac-path-privacy.js";

import { workspaceHandlers } from "../../../../packages/runner/src/core/workspace.js";
import { operationChannel } from "../../../../packages/runner-client/src/session/local-runner.js";
import {
  checkoutOpens,
  checkoutHandlers,
} from "../../../../packages/runner/src/core/checkout.js";
import type {
  BindingStore,
  StoredBinding,
} from "../../../../packages/runner/src/local/bindings.js";
import { checkoutWorkload, workspaceWorkload } from "./checkout-workload.js";
import { createLaunchFolderProbes } from "../../../../packages/runner/src/workload/agents/local-workspace-probes.js";
import type { CheckoutCommandRunners } from "../../../../packages/runner-host/src/runners/directory.js";
import type { CheckoutSession } from "../../../../packages/runner-host/src/runners/local.js";
/** Unit-test transport serving core handlers; production has no controller workload. */
export function testCheckoutRunners(
  agent?:
    | Partial<CheckoutSession>
    | ((id: string) => Partial<CheckoutSession> | undefined)
): CheckoutCommandRunners {
  const current = new Map<string, string | null>();
  const store = {
    get: async (id: string): Promise<StoredBinding | null> => {
      const row = typeof agent === "function" ? agent(id) : agent;
      return row && (row.id ?? "") === id
        ? {
            version: 1,
            session: id,
            path: row.cwd!,
            iconRoot: row.launchCwd ?? row.gitContext?.repoRoot ?? row.cwd!,
            currentPath: current.has(id)
              ? current.get(id)!
              : (row.workspacePath ?? null),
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
    async select(id: string, path: string | null) {
      current.set(id, path);
      return store.get(id);
    },
  };
  const handlers = checkoutHandlers(store, {
    workload: checkoutWorkload,
    workspace: workspaceWorkload,
  });
  const opens = checkoutOpens(store, {
    workload: checkoutWorkload,
    workspace: workspaceWorkload,
  });
  const select = workspaceHandlers(
    "/tmp/checkout-fixture-no-receipts",
    store as unknown as BindingStore,
    workspaceWorkload
  )["workspace.select"]!;
  const probes = createLaunchFolderProbes((path, home) =>
    shouldSkipAutomaticMacPathProbe(path, home)
  );
  const peer = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    async open(
      op: "checkout.watch",
      input: Parameters<NonNullable<(typeof opens)["checkout.watch"]>>[0]
    ) {
      const opened = await opens[op]!(input, {} as never);
      return {
        info: opened.info,
        channel: operationChannel(op, opened.channel),
      };
    },
    call: (async (op, input, options) => {
      return operationOutcome(op as OpName, async () => {
        if (op === "workspace.select")
          return select(input as never, {} as never);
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
      }) as never;
    }) as Runner["call"],
  } as unknown as Runner;
  return { child: () => peer };
}

export * from "./checkout-reads.js";
