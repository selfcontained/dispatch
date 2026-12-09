import {
  bindingFromRow,
  type SessionBindingRow,
} from "@dispatch/runner-utils/session-bindings";
/** Test-only in-process compositions. No runner, worker or host processes. */
export { createInProcessUpcallLane } from "./testing-upcalls.js";
import type { Readable } from "node:stream";
import { basename, join } from "node:path";
import { readdir, rm } from "node:fs/promises";
import {
  RunnerCallError,
  sessionToWire,
  type CallName,
  type HandlerContext,
  type Req,
  type Res,
  type RunnerHandlers,
} from "@dispatch/runner-protocol/contract";
import { WriteFence, fencedError } from "./local/fence.js";
import { BindingStore } from "./local/bindings.js";
import { checkoutHandlers } from "./core/checkout.js";
import { repositoryClone, workspaceHandlers } from "./core/workspace.js";
import {
  createCheckoutWorkload,
  workspaceWorkload,
} from "./workload/agents/checkout-worker.js";
import { createLaunchFolderProbes } from "./workload/agents/local-workspace-probes.js";
import { repositoryWorkspaceDisposer } from "./local/workspace.js";
import type { ConnectionContext } from "./handlers.js";
import { sessionFileBlob } from "@dispatch/runner-client/session-files";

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
  importBindingRows(
    rows: SessionBindingRow[]
  ): Promise<{ added: number; kept: number; invalid: number }>;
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
  const workspaceCalls = workspaceHandlers(stateRoot, store, workspace);
  const discardWorkspace = repositoryWorkspaceDisposer(
    stateRoot,
    workspaceCalls
  );
  const stateDirectory = (session: string) => {
    if (
      !session ||
      session === "." ||
      session === ".." ||
      basename(session) !== session
    )
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid session state directory",
      });
    return join(stateRoot, session);
  };
  const retire = async (session: string, pending = false) => {
    const directory = stateDirectory(session);
    if (!pending) {
      await store.retire(session);
      await rm(directory, { recursive: true, force: true });
    } else {
      for (const name of await readdir(directory).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }))
        if (name !== "workspace-preparation")
          await rm(join(directory, name), { recursive: true, force: true });
    }
    return {};
  };
  const calls = {
    ...checkoutHandlers(
      store,
      platform,
      repositoryClone(workspace.repository, join(stateRoot, "repositories"))
    ),
    ...workspaceCalls,
    async "session.forget"(request: Req<"session.forget">) {
      return retire(sessionToWire(request.session), true);
    },
    async "session.discard"(
      request: Req<"session.discard">,
      context: ConnectionContext
    ) {
      stateDirectory(sessionToWire(request.session));
      // Use the same managed-checkout disposal policy as the local supervisor.
      await discardWorkspace(request.session, context);
      return retire(sessionToWire(request.session));
    },
    async "session.retire"(request: Req<"session.retire">) {
      return retire(sessionToWire(request.session), request.checkoutPending);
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
    importBindingRows: (rows) =>
      store.import(rows.flatMap((row) => bindingFromRow(row) ?? [])),
  };
}
