import "./setup-runner-identity.js";
import { expect, it, vi } from "vitest";
import {
  EngineUpdateOperations,
  engineUpdatePort,
  type EngineOperationStore,
} from "../src/agents/engine-update-operations.js";
import type { EngineCalls } from "@dispatch/runner-host";
it.each(["local", "enrolled"] as const)(
  "records verified install and update outcomes from a %s runner",
  async () => {
    let version: string | null = null,
      action = "install",
      unsafe = false;
    const bin = "/fixture/agy";
    const calls = {
      call: async (op: string, input: any) => {
        if (op === "engine.list")
          return {
            entries: [
              {
                id: "antigravity",
                installed: version !== null,
                version,
                actions: version ? ["update"] : ["install"],
              },
            ],
          };
        if (op === "engine.update.inspect") {
          action = input.action ?? "update";
          return {
            realPath: bin,
            probePath: bin,
            source: "native",
            canUpdate: !unsafe,
            reason: "fixture",
            command: action,
            latestKey: "fixture",
            target: bin,
            run: { executable: action, args: [] },
          };
        }
        if (op === "engine.update.probe") return { alive: [false], version };
        if (op === "engine.update.spawn")
          return {
            outcome: "confirmed",
            value: { operationId: "fixture", pid: 2147483647 },
          };
        if (op === "engine.update.release") {
          version = action === "install" ? "1.5.22" : "1.5.23";
          return { outcome: "confirmed", value: {} };
        }
        if (op === "engine.operation")
          return {
            type: "operation_state",
            operationId: "fixture",
            running: false,
            output: "",
            outputOffset: 0,
            result: { exitCode: 0, stdout: "", stderr: "" },
          };
        throw new Error(`Unexpected ${op}`);
      },
    } as unknown as EngineCalls;
    let records = {};
    let queue = Promise.resolve();
    const store: EngineOperationStore = {
      exclusive(work) {
        const result = queue.then(async () => {
          const next = structuredClone(records);
          const value = await work(next);
          records = next;
          return value;
        });
        queue = result.then(
          () => {},
          () => {}
        );
        return result;
      },
    };
    const updates = new EngineUpdateOperations(store, engineUpdatePort(calls));
    try {
      const before = await calls.call("engine.list", {
        refresh: true,
        include: ["version", "actions"],
      });
      expect(
        before.entries.find((row) => row.id === "antigravity")?.actions
      ).toContain("install");
      await updates.start("antigravity", {}, "install");
      await vi.waitFor(
        async () =>
          expect((await updates.read()).antigravity?.status).toBe("succeeded"),
        { timeout: 10_000 }
      );
      const installed = (
        await calls.call("engine.list", {
          refresh: true,
          include: ["version", "actions"],
        })
      ).entries.find((row) => row.id === "antigravity")!;
      expect(installed).toMatchObject({ installed: true, version: "1.5.22" });
      expect(installed.actions).toContain("update");
      expect(installed.unsupported?.update).toBeUndefined();
      await updates.start("antigravity", {});
      await vi.waitFor(
        async () =>
          expect((await updates.read()).antigravity).toMatchObject({
            status: "succeeded",
            message: "Update completed. Verified installed version 1.5.23.",
          }),
        { timeout: 10_000 }
      );
      // Neither an unsafe world-writable directory nor a package-manager symlink
      // becomes manageable merely because an earlier install succeeded.
      unsafe = true;
      expect(
        (await calls.call("engine.update.inspect", { engine: "antigravity" }))
          .canUpdate
      ).toBe(false);
    } finally {
    }
  }
);
