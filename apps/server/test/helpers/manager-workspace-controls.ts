/** Recorded runner observations for manager decisions; no native Git implementation is loaded. */
import { beforeEach, expect, vi } from "vitest";
import type { CheckoutState } from "@dispatch/runner-protocol";
import {
  pathFromWire,
  RunnerCallError,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";
import observations from "../fixtures/manager-checkout-observations.json" with { type: "json" };
export function worktreeReply(
  path: string,
  branch: string,
  base: string | null = null
): Res<"workspace.prepare"> {
  return {
    path: pathFromWire(path),
    moved: false,
    origin: null,
    worktree: { path: pathFromWire(path), branch, base },
  };
}
export const fixturePrepareWorktree = vi.fn(
  async (request: Req<"workspace.prepare">) =>
    worktreeReply(
      "/tmp",
      request.worktree!.branch,
      request.worktree!.base ?? null
    )
);
export const fixtureReleaseCheckout = vi.fn(
  async (_request: Req<"workspace.release">) => ({ removed: true })
);
const cursors = new Map<string, number>();
beforeEach(() => {
  cursors.clear();
  fixtureReleaseCheckout.mockClear();
});
export async function recordedCheckoutObservation(
  directory: string
): Promise<CheckoutState | null> {
  const name = expect.getState().currentTestName!;
  const corpus = observations as Record<
    string,
    Array<{ checkout?: CheckoutState | null; error?: string }>
  >;
  const index = cursors.get(name) ?? 0;
  const entry = corpus[name]?.[index];
  if (!entry)
    throw new Error(`No recorded checkout observation ${index} for ${name}`);
  cursors.set(name, index + 1);
  if (entry.error)
    throw new RunnerCallError({ code: "failed", message: entry.error });
  return entry.checkout ? { ...entry.checkout, path: directory } : null;
}
