import { expect, it } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  EngineUpdateOperations,
  fixtureUpdates,
} from "./helpers/engine-update-coordinator.js";
it("reattaches from a new server coordinator without respawning", async () => {
  const f = fixtureUpdates();
  try {
    const started = await f.manager.start("claude", {});
    await f.fake.spawned;
    const replacement = new EngineUpdateOperations(f.store, f.options);
    expect((await replacement.read()).claude).toMatchObject({
      id: started.id,
      status: "running",
    });
    f.fake.finish();
    await f.fake.done;
    expect((await replacement.read()).claude).toMatchObject({
      id: started.id,
      status: "succeeded",
    });
    expect(f.fake.commands).toHaveLength(1);
  } finally {
    f.close();
  }
});
it.each(["young", "expired"] as const)(
  "verifies a %s legacy row once and clears it after fifteen minutes",
  async (age) => {
    const f = fixtureUpdates();
    try {
      let probes = 0;
      const original = f.calls.call;
      f.calls.call = async (op, input) => {
        if (op !== "engine.status") return original(op, input);
        probes++;
        return {
          engines: [{ id: "claude", version: "2.0.0" }],
          updateBlocked: false,
        };
      };
      f.records.claude = {
        id: "legacy",
        engineId: "claude",
        status: "running",
        phase: "updating",
        output: "old",
        message: "",
        startedAt: new Date(
          Date.now() - (age === "expired" ? 900_001 : 1000)
        ).toISOString(),
        updatedAt: "",
        finishedAt: null,
        retryBlocked: true,
      };
      Object.assign(f.records.claude, { ownerPid: 10, childPid: 11 });
      const first = (await f.manager.read()).claude;
      if (age === "young") {
        expect(first).toMatchObject({ status: "running", retryBlocked: true });
        expect(first!.message).toContain("2.0.0 verified");
        expect(f.records.claude).not.toHaveProperty("childPid");
        await f.manager.read();
        expect(probes).toBe(1);
      } else {
        expect(first).toBeUndefined();
        expect(f.records).not.toHaveProperty("claude");
        await f.manager.read();
        expect(probes).toBe(1);
      }
    } finally {
      f.close();
    }
  }
);
it.each(["unknown_outcome", "not_found"] as const)(
  "allows a new attempt after %s only when the runner reports no blocked update",
  async (code) => {
    const f = fixtureUpdates();
    try {
      const started = await f.manager.start("claude", {});
      const original = f.calls.call;
      f.calls.call = async (op, input) => {
        if (op === "engine.operation")
          throw new RunnerCallError({
            code,
            message: "Fixture missing result",
          });
        return original(op, input);
      };
      expect((await f.manager.read()).claude).toMatchObject({
        id: started.id,
        status: "interrupted",
        retryBlocked: false,
      });
      await f.manager.start("codex", {});
      expect(f.fake.commands).toHaveLength(2);
    } finally {
      f.close();
    }
  }
);
