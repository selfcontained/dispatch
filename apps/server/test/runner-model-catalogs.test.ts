import { afterEach, expect, it, vi } from "vitest";
import {
  createTestSnapshots,
  placementForRunner,
} from "./helpers/runner-host-public.js";
import { runnerModelCatalogs } from "../src/agents/runner-model-catalogs.js";
import {
  forgetLearnedAgentModels,
  setLearnedAgentModels,
  modelScopeFor,
  readStoredModelCatalog,
  validateAgentModel,
} from "../src/shared/agent-models.js";
import { UiEventBroker } from "../src/server/ui-events.js";

let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  forgetLearnedAgentModels();
});

it("refreshes on connection and changed engine reports, and stores the catalog through runners.changed", async () => {
  const snapshots = createTestSnapshots(null);
  const catalogs = runnerModelCatalogs(snapshots, ["opencode"]);
  const refresh = { invalidate: vi.fn() };
  const broker = new UiEventBroker();
  const publish = vi.spyOn(broker, "publish");
  const stopEvents = broker.watchRunnerSnapshots(snapshots);
  const stopCatalogs = catalogs.watch(refresh);
  close = () => {
    stopEvents();
    stopCatalogs();
  };
  catalogs.connected(refresh, "ubu");
  expect(refresh.invalidate).toHaveBeenCalledWith("ubu", "opencode");
  refresh.invalidate.mockClear();
  snapshots.set("ubu", "engines", [{ id: "opencode", installed: true }]);
  snapshots.set("ubu", "engines", [{ id: "opencode", installed: true }]);
  expect(refresh.invalidate).toHaveBeenCalledTimes(1);
  snapshots.set("ubu", "engines", [
    { id: "opencode", installed: true, detail: "Updated supporting detail" },
  ]);
  expect(refresh.invalidate).toHaveBeenCalledTimes(1);
  snapshots.set("ubu", "engine-status", [{ id: "opencode", version: "2" }]);
  expect(refresh.invalidate).toHaveBeenCalledTimes(2);
  publish.mockClear();
  catalogs.report("ubu", "opencode", {
    defaultModel: null,
    models: [{ id: "fixture/ubu", label: "Ubu" }],
  });
  expect(publish).toHaveBeenCalledWith({
    type: "runners.changed",
    snapshot: "model-catalogs",
  });
  expect(snapshots.view("ubu")?.modelCatalogs).toEqual({
    opencode: {
      defaultModel: null,
      models: [{ id: "fixture/ubu", label: "Ubu" }],
    },
  });
  const offered = readStoredModelCatalog("ubu", "opencode");
  const scope = await modelScopeFor(placementForRunner("ubu"), "opencode");
  expect(scope.models).toEqual(offered.models);
  expect(validateAgentModel("opencode", "fixture/ubu", scope)).toBe(
    "fixture/ubu"
  );
  expect(() =>
    validateAgentModel("opencode", "fixture/another-runner", scope)
  ).toThrow("not supported");
  expect(refresh.invalidate).toHaveBeenCalledTimes(2);
});

it("accepts Default before any report and after an authoritative empty catalog", async () => {
  const snapshots = createTestSnapshots(null);
  const catalogs = runnerModelCatalogs(snapshots, ["opencode"]);
  close = catalogs.watch({ invalidate: vi.fn() });
  const placement = placementForRunner("ubu");
  expect(
    validateAgentModel(
      "opencode",
      undefined,
      await modelScopeFor(placement, "opencode")
    )
  ).toBeUndefined();
  catalogs.report("ubu", "opencode", { defaultModel: null, models: [] });
  expect(readStoredModelCatalog("ubu", "opencode")).toEqual({
    defaultModel: null,
    models: [],
  });
  const scope = await modelScopeFor(placement, "opencode");
  expect(scope.models).toEqual([]);
  expect(validateAgentModel("opencode", undefined, scope)).toBeUndefined();
  expect(() => validateAgentModel("opencode", "stale/model", scope)).toThrow(
    "not supported"
  );
});

it("retains reported effort metadata only for models in the runner list", () => {
  const snapshots = createTestSnapshots(null);
  const catalogs = runnerModelCatalogs(snapshots, ["codex"]);
  close = catalogs.watch({ invalidate: vi.fn() });
  const effort = [{ value: "high", name: "High" }];
  setLearnedAgentModels(
    "codex",
    [
      { id: "listed", label: "Listed", effort },
      { id: "removed", label: "Removed", effort },
    ],
    undefined,
    "ubu"
  );
  catalogs.report("ubu", "codex", {
    defaultModel: null,
    models: [{ id: "listed", label: "Updated label" }],
  });
  expect(readStoredModelCatalog("ubu", "codex").models).toEqual([
    { id: "listed", label: "Updated label", effort },
  ]);
  catalogs.report("ubu", "codex", {
    defaultModel: null,
    models: [{ id: "listed", label: "Updated label", effort: [] }],
  });
  expect(readStoredModelCatalog("ubu", "codex").models[0]?.effort).toEqual([]);
});

it("publishes model changes only for changed catalog snapshots, and learns live model reports", async () => {
  const snapshots = createTestSnapshots(null);
  const changed = vi.fn();
  const catalogs = runnerModelCatalogs(snapshots, ["codex"], changed);
  const refresh = { invalidate: vi.fn() };
  close = catalogs.watch(refresh);
  catalogs.connected(refresh, "local");
  catalogs.connected(refresh, "local");
  expect(refresh.invalidate).toHaveBeenCalledTimes(2);
  catalogs.report("local", "codex", {
    defaultModel: null,
    models: [{ id: "first", label: "First" }],
  });
  expect(changed).toHaveBeenCalledTimes(1);
  catalogs.report("local", "codex", {
    defaultModel: null,
    models: [{ id: "first", label: "First" }],
  });
  snapshots.set("local", "health", { receivedAt: "later" });
  expect(changed).toHaveBeenCalledTimes(1);
  const effort = [{ value: "high", name: "High" }];
  setLearnedAgentModels(
    "codex",
    [
      { id: "first", label: "First", effort },
      { id: "new", label: "New", effort },
    ],
    "first",
    "local"
  );
  expect(changed).toHaveBeenCalledTimes(2);
  const scope = await modelScopeFor(placementForRunner("local"), "codex");
  expect(scope.models).toEqual(readStoredModelCatalog("local", "codex").models);
  expect(scope.models?.find((model) => model.id === "new")?.effort).toEqual(
    effort
  );
  expect(validateAgentModel("codex", "new", scope)).toBe("new");
  setLearnedAgentModels("codex", [], undefined, "local");
  expect(readStoredModelCatalog("local", "codex").models).toEqual([]);
});
