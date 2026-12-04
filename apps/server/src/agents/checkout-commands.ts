import { randomUUID } from "node:crypto";
import {
  MAX_CHECKOUT_COMMAND_FILE_BYTES,
  type CheckoutCommand,
  type CheckoutCommandFile,
  type CheckoutCommandResult,
} from "@dispatch/runner-protocol";
import {
  mutationOutcome,
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import {
  checkoutRunners,
  type CheckoutCommandRunners,
  type CheckoutSession,
} from "../runners/host.js";

export type { CheckoutCommandRunners } from "../runners/host.js";

/** Main's lifecycle hook deadline. Repo tools have none. */
const HOOK_TIMEOUT_MS = 15_000;

export async function requestCheckoutCommand(
  runners: CheckoutCommandRunners,
  agent: CheckoutSession,
  operation: Extract<CheckoutCommand, { kind: "read" }>,
  signal?: AbortSignal
): Promise<CheckoutCommandFile | null>;
export async function requestCheckoutCommand(
  runners: CheckoutCommandRunners,
  agent: CheckoutSession,
  operation: Extract<CheckoutCommand, { kind: "run" }>,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<CheckoutCommandResult>;
export async function requestCheckoutCommand(
  runners: CheckoutCommandRunners,
  agent: CheckoutSession,
  operation: CheckoutCommand,
  signal?: AbortSignal,
  timeoutMs = HOOK_TIMEOUT_MS
) {
  const { directory, placement } = checkoutRunners(runners, agent);
  const runner = directory.for(placement);
  const target = {
    session: sessionFromWire(agent.id),
    checkout:
      operation.checkout === "effective"
        ? ("current" as const)
        : operation.checkout,
  };
  if (operation.kind === "read") {
    const file = await runner.call(
      "checkout.read",
      {
        target,
        mode: "command-manifest",
        path: operation.path,
        encoding: "utf8",
        maxBytes: MAX_CHECKOUT_COMMAND_FILE_BYTES,
      },
      { signal }
    );
    if (!file) return null;
    if (!file.digest) throw new Error("Missing checkout command guard.");
    return { content: file.data, state: file.digest };
  }
  const request = {
    target,
    requestId: randomUUID(),
    guard: { path: operation.path, digest: operation.state },
    argv: operation.argv,
    env: { DISPATCH_AGENT_ID: agent.id },
    timeoutMs: operation.checkout === "effective" ? null : timeoutMs,
    maxOutput: null,
    shell: "direct" as const,
  };
  const outcome = await mutationOutcome(
    runner.call("checkout.exec", request, { signal }),
    (retrySignal) =>
      runner.call("checkout.exec", request, {
        signal: signal ? AbortSignal.any([signal, retrySignal]) : retrySignal,
      })
  );
  if (outcome.outcome === "unknown_outcome") {
    // The runner recorded this request ID before execution, including across replacement.
    throw new RunnerCallError({
      code: "unknown_outcome",
      message:
        "Command outcome is unknown. The runner de-duplicates this request ID; its result could not be read back.",
      details: { requestId: request.requestId },
    });
  }
  return outcome.value;
}
