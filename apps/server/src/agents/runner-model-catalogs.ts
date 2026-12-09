import { isDeepStrictEqual } from "node:util";
import type { Res } from "@dispatch/runner-protocol/contract";
import type { RunnerSnapshots } from "../runners/host.js";
import type { AgentType } from "../shared/agent-types.js";
import {
  getLearnedAgentModels,
  onStoredModelCatalogSource,
  onLearnedAgentModels,
} from "../shared/agent-models.js";
import type { ModelCatalogRefresh } from "./model-catalog-refresh.js";

type Catalogs = Partial<Record<AgentType, Res<"engine.models">>>;

/** Server-owned catalogs use the same runner snapshot notifications as inventory. */
export function runnerModelCatalogs(
  snapshots: RunnerSnapshots,
  engines: readonly AgentType[],
  changed?: (engine: AgentType) => void
) {
  return {
    report(runnerId: string, engine: AgentType, catalog: Res<"engine.models">) {
      const learned = getLearnedAgentModels(engine, runnerId);
      // A list may omit effort for models other than the one it inspected.
      // Keep that engine's observed metadata without adding any unlisted IDs.
      const models = catalog.models.map((model) => {
        const effort =
          model.effort ?? learned?.find((old) => old.id === model.id)?.effort;
        return effort === undefined ? model : { ...model, effort };
      });
      snapshots.set(runnerId, "model-catalogs", {
        ...snapshots.get<Catalogs>(runnerId, "model-catalogs"),
        [engine]: { defaultModel: catalog.defaultModel, models },
      });
    },
    watch(refresh: Pick<ModelCatalogRefresh, "invalidate">) {
      const source = onStoredModelCatalogSource(
        (runnerId, engine) =>
          snapshots.get<Catalogs>(runnerId, "model-catalogs")?.[engine]
      );
      const learned = onLearnedAgentModels((runnerId, engine, catalog) => {
        this.report(runnerId, engine, {
          defaultModel: catalog.defaultModel,
          models: [...catalog.models],
        });
      });
      const catalogReports = new Map<string, Catalogs>();
      const observed = new Map<string, string>();
      const inventory = snapshots.onChange((runnerId, kind) => {
        if (kind === "model-catalogs") {
          const previous = catalogReports.get(runnerId) ?? {};
          const next = snapshots.get<Catalogs>(runnerId, kind) ?? {};
          catalogReports.set(runnerId, next);
          for (const engine of engines)
            if (!isDeepStrictEqual(previous[engine], next[engine]))
              changed?.(engine);
          return;
        }
        if (kind !== "engines" && kind !== "engine-status") return;
        const rows =
          snapshots.get<
            Array<{
              id: string;
              installed?: boolean;
              version?: string | null;
              signedIn?: boolean | null;
              path?: string | null;
            }>
          >(runnerId, kind) ?? [];
        for (const engine of engines) {
          const row = rows.find((entry) => entry.id === engine);
          const fingerprint = JSON.stringify([
            row?.installed,
            row?.version,
            row?.signedIn,
            row?.path,
          ]);
          const key = JSON.stringify([runnerId, kind, engine]);
          if (observed.get(key) === fingerprint) continue;
          observed.set(key, fingerprint);
          refresh.invalidate(runnerId, engine);
        }
      });
      return () => {
        learned();
        source();
        inventory();
      };
    },
    connected(
      refresh: Pick<ModelCatalogRefresh, "invalidate">,
      runnerId: string
    ) {
      for (const engine of engines) refresh.invalidate(runnerId, engine);
    },
  };
}
