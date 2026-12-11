import type { AcpEngineId } from "@dispatch/runner-protocol/host";
import { compareVersions } from "@dispatch/runner-protocol/engine-options";

export function engineCompatibilityError(
  engine: AcpEngineId,
  version: string | null
): string | undefined {
  if (
    engine === "antigravity" &&
    version &&
    compareVersions(version, "1.5.0") < 0
  )
    return "Antigravity requires agy 1.5.0 or later. Update the CLI in Settings → Updates.";
}
