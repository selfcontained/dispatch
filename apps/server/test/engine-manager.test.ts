import { expect, it, vi } from "vitest";
import { createTestEngineManager } from "./helpers/runner-host-public.js";
import {
  forgetLearnedAgentModels,
  setLearnedAgentModels,
  onStoredModelCatalogRead,
  readStoredModelCatalog,
} from "../src/shared/agent-models.js";

it("serves local and runner stored catalogs and effort through the public host service without waiting for a runner", async () => {
  const calls = vi.fn(() => {
    throw new Error("No runner read");
  });
  const manager = createTestEngineManager({
    engineActions: {
      calls,
      models: (scope, engine, model) =>
        readStoredModelCatalog(scope.runnerId, engine, model),
      usage: () => {
        throw new Error("unused");
      },
      updates: () => {
        throw new Error("unused");
      },
    },
  });
  const scheduled = vi.fn();
  const stop = onStoredModelCatalogRead(scheduled);
  try {
    for (const id of ["local", "runner-fixture"]) {
      const effort = [
        { value: "high", name: "High", description: "Lossless description" },
      ];
      setLearnedAgentModels("codex", [{ id, label: id, effort }], id, id);
      expect(
        await manager.rpc(
          { runnerId: id },
          { type: "model_catalog", engine: "codex", model: id }
        )
      ).toEqual({
        ok: true,
        capability: {
          type: "model_catalog",
          catalog: { defaultModel: id, models: [{ id, label: id, effort }] },
        },
      });
      expect(scheduled).toHaveBeenCalledWith(id, "codex", id);
    }
    expect(calls).not.toHaveBeenCalled();
  } finally {
    stop();
    forgetLearnedAgentModels();
  }
});
