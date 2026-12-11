import { sessionEvent, SESSION_EVENTS_VERSION } from "./session-events.js";
import { upcalls } from "./upcalls.js";
import { runnerDescription } from "./description.js";
import { COMMON_ERRORS, ERROR_CODES } from "./errors.js";
import type { OperationSpec } from "./operation.js";
import { operations } from "./operations.js";

/** Protocol version of this contract. Wire v1 is carried by the codec. */
export const CONTRACT_VERSION = 9;

/**
 * First tunnel contract. This recovery floor is independent of CONTRACT_VERSION;
 * moving it requires an explicit migration decision in update-compatibility.md.
 */
export const RUNNER_UPDATE_CONTRACT_FLOOR = 7;

/** Accepted contracts negotiated by the runner tunnel handshake. */
export const SUPPORTED_CONTRACT_VERSIONS = {
  min: CONTRACT_VERSION,
  updateOnlyMin: RUNNER_UPDATE_CONTRACT_FLOOR,
  max: CONTRACT_VERSION,
} as const;

export type RunnerContractMode = "full" | "update-only";
/** Skewed peers retain only the frozen update protocol, never agent service. */
export function runnerContractMode(
  contract: number
): RunnerContractMode | undefined {
  if (!Number.isSafeInteger(contract)) return;
  if (contract === CONTRACT_VERSION) return "full";
  if (contract >= SUPPORTED_CONTRACT_VERSIONS.updateOnlyMin)
    return "update-only";
}

function describeOperation(spec: OperationSpec) {
  const channel = spec.channel && {
    toRunner:
      spec.channel.toRunner === "bytes" ? "bytes" : spec.channel.toRunner.shape,
    fromRunner:
      spec.channel.fromRunner === "bytes"
        ? "bytes"
        : spec.channel.fromRunner.shape,
  };
  return {
    scope: spec.scope,
    kind: spec.kind,
    request: spec.request.shape,
    response: spec.response.shape,
    errors: [...spec.errors],
    retry: spec.retry,
    timeout: spec.timeout,
    capability: spec.capability,
    ...(spec.events && { events: spec.events.shape }),
    ...(channel && { channel }),
    ...(spec.cancellable && { cancellable: true }),
  };
}

/**
 * The whole public surface as data. `surface.json` is this value, committed;
 * any change to an operation, field, error or capability changes it.
 */
export function surface() {
  return {
    version: CONTRACT_VERSION,
    supportedVersions: SUPPORTED_CONTRACT_VERSIONS,
    upcalls: Object.fromEntries(
      Object.entries(upcalls).map(([name, spec]) => [
        name,
        {
          ...spec,
          request: spec.request.shape,
          response: spec.response.shape,
          error: spec.error.shape,
        },
      ])
    ),
    sessionEvents: {
      version: SESSION_EVENTS_VERSION,
      event: sessionEvent.shape,
    },
    errors: [...ERROR_CODES],
    commonErrors: [...COMMON_ERRORS],
    description: runnerDescription.shape,
    operations: Object.fromEntries(
      Object.entries(operations as Record<string, OperationSpec>).map(
        ([name, spec]) => [name, describeOperation(spec)]
      )
    ),
  };
}
