import type { EngineScope } from "@dispatch/shared";
import { useRunners } from "./use-runners";

/** Unselected launch forms follow the directory's default runner. */
export function useDefaultEngineScope(requested?: EngineScope): EngineScope {
  const { data: runners } = useRunners({ enabled: !requested });
  return (
    requested ?? {
      runnerId: runners?.find((runner) => runner.isDefault)?.id ?? "",
    }
  );
}
