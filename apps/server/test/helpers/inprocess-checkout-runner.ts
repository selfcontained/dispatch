/** Shared fake Runner with directly called checkout/workspace handlers; no runner, host, worker or socket carrier. */
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { CheckoutSession } from "@dispatch/runner-host";
import {
  createInProcessCheckout,
  type CheckoutTestCommand,
  type CheckoutTestInstall,
} from "@dispatch/runner-host/testing";
import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./fake-runner.js";
import {
  withSessionFileBlob,
  readSessionFileBlob,
} from "./runner-host-public.js";
import { defaultRunnerId } from "./runner-host-public.js";
export async function startInProcessCheckoutRunner(
  options: {
    agents?: Array<Partial<CheckoutSession> & { baseBranch?: string | null }>;
    stateRoot?: string;
    execute?: CheckoutTestCommand;
    installDependencies?: CheckoutTestInstall;
  } = {}
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-memory-checkout-"));
  const fixture = createInProcessCheckout(options.stateRoot ?? root, {
    execute: options.execute,
    installDependencies: options.installDependencies,
  });
  const fake = fakeRunner({ now: () => 0 });
  fake.configure(fixture.handlers);
  const describe = () => ({
    ...fake.runner.describe(),
    runnerId: runnerIdFromWire(defaultRunnerId()),
    capabilities: { pathCheckoutViews: true },
  });
  // The public app adapter hands a file path to its local carrier separately.
  // Pair those two calls in memory, then pass the scoped token to the real core.
  const uploads = new Map<
    string,
    {
      promise: Promise<{ path: string; inPlace: { mustExist: boolean } }>;
      resolve(value: { path: string; inPlace: { mustExist: boolean } }): void;
    }
  >();
  const upload = (id: string) => {
    let pending = uploads.get(id);
    if (!pending) {
      let resolve!: (value: {
        path: string;
        inPlace: { mustExist: boolean };
      }) => void;
      const promise = new Promise<{
        path: string;
        inPlace: { mustExist: boolean };
      }>((done) => {
        resolve = done;
      });
      pending = { promise, resolve };
      uploads.set(id, pending);
    }
    return pending;
  };
  const call: typeof fake.session.call = async (op, input, opts) => {
    if (
      op !== "files.put" ||
      !("blob" in input) ||
      typeof input.blob !== "string" ||
      !input.blob.startsWith("file:")
    )
      return fake.session.call(op, input, opts);
    const file = await upload(input.blob).promise;
    uploads.delete(input.blob);
    return withSessionFileBlob(
      {
        path: file.path,
        purpose: file.inPlace.mustExist ? "prompt" : "reference",
        digest: async () => {
          throw new Error("In-place upload must not read the file");
        },
        source: async () => {
          throw new Error("In-place upload must not read the file");
        },
      },
      (blob) => fake.session.call(op, { ...input, blob }, opts)
    );
  };
  const session = {
    ...fake.session,
    describe,
    call,
    async sendBlob(
      id: string,
      source: { path: string; inPlace: { mustExist: boolean } }
    ) {
      upload(id).resolve(source);
    },
    async getFile(
      input: import("@dispatch/runner-protocol/contract").Req<"files.get">,
      signal?: AbortSignal
    ) {
      return readSessionFileBlob(
        (await fake.session.call("files.get", input, { signal })).blob
      );
    },
  };
  try {
    const importAgents = (agents: NonNullable<typeof options.agents>) =>
      fixture.importBindings(
        agents.flatMap((row) =>
          !row.id || !row.cwd
            ? []
            : [
                {
                  session: row.id,
                  path: row.cwd,
                  iconRoot:
                    row.launchCwd ?? row.gitContext?.repoRoot ?? row.cwd,
                  currentPath:
                    row.workspacePath && row.workspacePath !== row.cwd
                      ? row.workspacePath
                      : null,
                  worktree: row.worktreePath
                    ? {
                        path: row.worktreePath,
                        branch: row.worktreeBranch ?? null,
                        base: row.baseBranch ?? null,
                      }
                    : null,
                },
              ]
        )
      );
    await importAgents(options.agents ?? []);
    return {
      session,
      fixture: fake,
      importAgents,
      freeze: () => fixture.freeze(),
      thaw: async () => fixture.thaw(),
      stop: async () => {
        fake.close();
        fixture.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    fake.close();
    fixture.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
