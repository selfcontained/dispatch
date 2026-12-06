/** Test-only checkout/workspace composition. No runner, worker, host or socket carrier. */
import type { Readable } from "node:stream";
import { join } from "node:path";
import {
  RunnerCallError,
  sessionToWire,
  type CallName,
  type HandlerContext,
  type Req,
  type Res,
  type RunnerHandlers,
} from "@dispatch/runner-protocol/contract";
import { WriteFence, fencedError } from "../../runner/src/local/fence.js";
import { BindingStore } from "../../runner/src/local/bindings.js";
import { checkoutHandlers } from "../../runner/src/core/checkout.js";
import {
  repositoryClone,
  workspaceHandlers,
} from "../../runner/src/core/workspace.js";
import {
  createCheckoutWorkload,
  workspaceWorkload,
} from "../../runner/src/workload/agents/checkout-worker.js";
import { createLaunchFolderProbes } from "../../runner/src/workload/agents/local-workspace-probes.js";
import { sessionFileBlob } from "./runners/session-files.js";

// The production fence's Git flag is process-wide. Multiple independent test
// fixtures may coexist; only the last thaw restores their original flag.
const frozenFixtures = new Set<WriteFence>();
let originalLocks: string | undefined;
/** Fixture facts supplied by the controller, never a native process registration. */
export type CheckoutTestBinding = {
  session: string;
  path: string;
  currentPath: string | null;
  iconRoot?: string;
  worktree: { path: string; branch: string | null; base: string | null } | null;
};

export type CheckoutTestCommand = (
  input: Omit<
    Req<"checkout.exec">,
    "target" | "guard" | "requestId" | "env"
  > & {
    env: NodeJS.ProcessEnv;
    directory: string;
    signal?: AbortSignal;
  }
) => Promise<Res<"checkout.exec">>;
export type CheckoutTestInstall = (
  directory: string,
  report: (step: { status: "done" | "failed"; detail: string }) => Promise<void>
) => Promise<void>;
export type InProcessCheckout = {
  handlers: Partial<RunnerHandlers>;
  freeze(): Promise<void>;
  thaw(): void;
  close(): void;
  importBindings(bindings: CheckoutTestBinding[]): Promise<{
    added: number;
    kept: number;
    invalid: number;
  }>;
};

/**
 * Native filesystem/Git fixture facts, called directly behind a scripted Runner.
 * There is no launcher, transport, environment replacement, listener or background
 * watch. Commands and dependency installation require an explicit test script.
 */
export function createInProcessCheckout(
  stateRoot: string,
  script: {
    execute?: CheckoutTestCommand;
    installDependencies?: CheckoutTestInstall;
  } = {}
): InProcessCheckout {
  const store = new BindingStore(stateRoot);
  const fence = new WriteFence();
  const native = createCheckoutWorkload({
    executeCommand:
      script.execute ??
      (async () => {
        throw new RunnerCallError({
          code: "unsupported",
          message: "Script checkout commands explicitly in this test",
        });
      }),
  });
  const workspace = {
    ...workspaceWorkload,
    launchProbes: createLaunchFolderProbes(() => false),
    installDependencies:
      script.installDependencies ??
      (async () => {
        throw new RunnerCallError({
          code: "unsupported",
          message: "Script dependency installation explicitly in this test",
        });
      }),
  };
  const platform = { workspace, workload: native };
  const calls = {
    ...checkoutHandlers(
      store,
      platform,
      repositoryClone(workspace.repository, join(stateRoot, "repositories"))
    ),
    ...workspaceHandlers(stateRoot, store, workspace),
    async "session.retire"(request: Req<"session.retire">) {
      if (!request.checkoutPending)
        await store.retire(sessionToWire(request.session));
      return {};
    },
  };
  const handlers: Partial<RunnerHandlers> = {};
  const inline = async (source: Readable) => {
    const chunks: Buffer[] = [];
    for await (const chunk of source)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("base64");
  };
  const adapt = <K extends CallName>(op: K) => {
    const handler = calls[op] as
      | ((
          input: Req<K>,
          context: Parameters<NonNullable<(typeof calls)[K]>>[1]
        ) => Promise<Res<K>> | Res<K>)
      | undefined;
    if (!handler) return;
    const run = async (input: Req<K>, context: HandlerContext<K>) => {
      const release = fence.enter(op, input);
      if (!release) throw fencedError();
      try {
        return await handler(input, {
          signal: context.signal,
          emit: (event: unknown) => context.emit(event as never),
          receiveBlob: async () => {
            throw new RunnerCallError({
              code: "unsupported",
              message: "No blob carrier in this fixture",
            });
          },
          receiveBlobPath: async (blob: string) => {
            const file = sessionFileBlob(blob);
            return { path: file.path, mustExist: file.purpose === "prompt" };
          },
          sendFile: inline,
        });
      } finally {
        release();
      }
    };
    Object.assign(handlers, { [op]: run });
  };
  for (const op of Object.keys(calls) as CallName[]) adapt(op);
  const thaw = () => {
    if (!fence.frozen) return;
    fence.thaw();
    frozenFixtures.delete(fence);
    if (frozenFixtures.size) process.env.GIT_OPTIONAL_LOCKS = "0";
    else if (originalLocks === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = originalLocks;
  };
  return {
    handlers,
    freeze: () => {
      if (!fence.frozen) {
        if (!frozenFixtures.size)
          originalLocks = process.env.GIT_OPTIONAL_LOCKS;
        frozenFixtures.add(fence);
      }
      return fence.freeze();
    },
    thaw,
    close: thaw,
    importBindings: (bindings) => store.import(bindings),
  };
}
