import { api } from "@/lib/api";
import type {
  EngineOperationAck,
  EngineCapabilityOperation,
  EngineCapabilityResult,
} from "@dispatch/shared";
import type { EngineScope } from "@dispatch/shared";
/** Serialize only the opaque runner destination. */
export function engineScopeQuery(scope: EngineScope): string {
  return new URLSearchParams({ runnerId: scope.runnerId }).toString();
}

export async function runnerEngineCapability<
  T extends EngineCapabilityResult["type"],
>(
  runnerId: string | EngineScope,
  operation: EngineCapabilityOperation,
  type: T
): Promise<Extract<EngineCapabilityResult, { type: T }>> {
  if (!(typeof runnerId === "string" ? runnerId : runnerId.runnerId))
    throw new Error("Select a runner first.");
  const { ack } = await api<{ ack: EngineOperationAck }>(
    "/api/v1/engine-management/operations",
    {
      method: "POST",
      body: JSON.stringify({
        scope: typeof runnerId === "string" ? { runnerId } : runnerId,
        operation,
      }),
    }
  );
  if (!ack.ok) throw new Error(ack.error);
  if (ack.capability?.type !== type)
    throw new Error("The runner did not return the requested engine data.");
  return ack.capability as Extract<EngineCapabilityResult, { type: T }>;
}

/** Open a runner's settings, or one engine's page on it (and its sign-in). */
export function runnerEngineSettingsPath(
  scope?: EngineScope,
  engine?: string,
  signIn = false
): string {
  if (!scope?.runnerId) return "/settings/runners";
  const runner = scope.runnerId;
  return engineSettingsPath(runner, engine, signIn);
}

export function engineSettingsPath(
  runner: string,
  engine?: string,
  signIn = false
): string {
  const params = new URLSearchParams({ runner });
  if (engine) params.set("engine", engine);
  if (signIn) params.set("signin", "1");
  return `/settings/runners?${params}`;
}

/** A runner settings link narrowed to one engine (and its sign-in). */
export function withEngine(
  path: string,
  engine: string,
  signIn = false
): string {
  const url = new URL(path, "http://dispatch.invalid");
  url.searchParams.set("engine", engine);
  if (signIn) url.searchParams.set("signin", "1");
  return `${url.pathname}?${url.searchParams}`;
}
