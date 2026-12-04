import { runnerIdentities } from "./identity.js";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import type { EngineScope } from "@dispatch/runner-protocol/engine-management";
import {
  placementOf,
  placementRunner,
  runnerIdFromWire,
  runnerIdToWire,
  sameRunner,
  type Placement,
} from "@dispatch/runner-protocol/contract";

export function LOCAL_RUNNER_ID() {
  const runner = runnerIdentities.builtIn();
  if (!runner)
    throw new RunnerCallError({
      code: "unavailable",
      message: "The built-in runner is not registered.",
    });
  return runnerIdFromWire(runner.id);
}
/** Runner-layer identity check; absence of the built-in registration is valid. */
export function isBuiltInRunner(placement: Placement): boolean {
  return runnerIdentities.builtIn()?.id === runnerIdForPlacement(placement);
}

export function controllerPlacement(): Placement {
  return placementOf(LOCAL_RUNNER_ID());
}
export function defaultRunnerPlacement(): Placement {
  return runnerIdentities.defaultPlacement();
}
export function defaultRunnerId(): string {
  return runnerIdForPlacement(defaultRunnerPlacement());
}

/** The database stores the runner ID as text. */
export function placementFromRow(row: { runner_id: string }): Placement {
  return placementOf(runnerIdFromWire(row.runner_id));
}

export function placementForRunner(runnerId: string): Placement {
  return placementOf(runnerIdFromWire(runnerId));
}

export function runnerIdForPlacement(placement: Placement): string {
  return runnerIdToWire(placementRunner(placement));
}

/** The legacy update and watch services address enrolled runners by wire ID. */
export function enrolledRunnerId(placement: Placement): string | undefined {
  return sameRunner(placement, controllerPlacement())
    ? undefined
    : runnerIdForPlacement(placement);
}

/** The placement `enrolledRunnerId` names: an enrolled runner, else the local one. */
export function placementForEnrolledId(runnerId: string | null | undefined) {
  return runnerId == null
    ? controllerPlacement()
    : placementForRunner(runnerId);
}

export function isOnRunner(placement: Placement, runnerId: string) {
  return sameRunner(placement, placementForRunner(runnerId));
}

/** Runner address for session services before the runtime has opened its connection. */
export function sessionLocation(placement: Placement) {
  return enrolledRunnerId(placement) ?? null;
}

/** The legacy local identity is an alias of the controller runner. */
export function engineScopeForRunner(runnerId: string): EngineScope {
  return { runnerId };
}
