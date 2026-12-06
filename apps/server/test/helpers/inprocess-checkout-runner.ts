/** Shared fake Runner with directly called checkout/workspace handlers; no runner, host, worker or socket carrier. */
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { CheckoutSession } from "@dispatch/runner-host";
import {
  createInProcessCheckout,
  type CheckoutTestCommand,
} from "@dispatch/runner-host/testing";
import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./fake-runner.js";
import { defaultRunnerId } from "./runner-host-public.js";
export async function startInProcessCheckoutRunner(
  options: {
    agents?: Array<Partial<CheckoutSession> & { baseBranch?: string | null }>;
    stateRoot?: string;
    execute?: CheckoutTestCommand;
  } = {}
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-memory-checkout-"));
  const fixture = createInProcessCheckout(options.stateRoot ?? root, {
    execute: options.execute,
  });
  const fake = fakeRunner({ now: () => 0 });
  fake.configure(fixture.handlers);
  const describe = () => ({
    ...fake.runner.describe(),
    runnerId: runnerIdFromWire(defaultRunnerId()),
    capabilities: { pathCheckoutViews: true },
  });
  const session = { ...fake.session, describe };
  try {
    await fixture.importBindings(
      (options.agents ?? []).flatMap((row) =>
        !row.id || !row.cwd
          ? []
          : [
              {
                session: row.id,
                path: row.cwd,
                iconRoot: row.launchCwd ?? row.gitContext?.repoRoot ?? row.cwd,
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
    return {
      session,
      fixture: fake,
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
