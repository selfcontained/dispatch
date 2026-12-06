import "./setup-runner-identity.js";
/** App recovery over scripted typed engine results; no installer or host process. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Res } from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./helpers/fake-runner.js";
import {
  EngineUpdateOperations,
  engineUpdatePort,
  type EngineOperationStore,
} from "./helpers/engine-update-coordinator.js";
type Records = Parameters<Parameters<EngineOperationStore["exclusive"]>[0]>[0];
afterEach(() => vi.useRealTimers());
describe("scripted installer recovery", () => {
  it.each(["claude", "codex"] as const)(
    "%s handles slow download, loss, hang and successful retry without releasing a live job",
    async (id) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      let records: Records = {},
        queue = Promise.resolve(),
        version = "1.0.0",
        mode = "slow",
        pid = 10000,
        operationId = "";
      let queried = Promise.withResolvers<void>(),
        outcome = Promise.withResolvers<Res<"engine.operation">>();
      const store: EngineOperationStore = {
        exclusive(work) {
          const result = queue.then(async () => {
            const copy = structuredClone(records);
            const value = await work(copy);
            records = copy;
            return value;
          });
          queue = result.then(
            () => {},
            () => {}
          );
          return result;
        },
      };
      const fake = fakeRunner({ now: () => Date.now() });
      fake.on("engine.update.spawn", async (request) => {
        expect(request.command.args).toEqual([mode]);
        expect(request.timeoutMs).toBe(mode === "hang" ? 100 : 3000);
        operationId = `operation-${++pid}`;
        return { operationId, pid };
      });
      fake.on("engine.update.release", async (request) => {
        expect(request.operationId).toBe(operationId);
        expect(records[id]?.childPid).toBe(pid); // Durable PID precedes release.
        expect(request.abort).not.toBe(true);
        return {};
      });
      fake.on("engine.operation", async () => {
        queried.resolve();
        return outcome.promise;
      });
      fake.on("engine.update.probe", async (request) => ({
        alive: request.pids.map(() => false),
      }));
      const port = engineUpdatePort(fake.runner);
      const manager = new EngineUpdateOperations(store, {
        ...port,
        prepare: async () => ({
          source: "npm",
          realPath: "/fixture/installer",
          probePath: "/fixture/version",
          target: "/fixture",
          canUpdate: true,
          reason: "Scripted fixture",
          command: "fixture",
          latestKey: "unknown:fixture",
          run: { executable: "/fixture/installer", args: [mode] },
        }),
        verify: async () => version,
        runner: (observer) => (command, args, options) =>
          port.runner(observer)(command, args, {
            ...options,
            timeoutMs: mode === "hang" ? 100 : 3000,
          }),
      });
      const executions = vi.spyOn(
        manager as unknown as { execute(...args: unknown[]): Promise<void> },
        "execute"
      );
      try {
        for (mode of ["slow", "loss", "hang", "retry"]) {
          queried = Promise.withResolvers<void>();
          outcome = Promise.withResolvers<Res<"engine.operation">>();
          const operation = await manager.start(id, {});
          const finished = executions.mock.results.at(-1)!.value;
          await queried.promise;
          expect((await manager.read())[id]).toMatchObject({
            id: operation.id,
            status: "running",
            retryBlocked: true,
          });
          await expect(manager.start(id, {})).rejects.toThrow("running");
          const success = mode === "slow" || mode === "retry";
          if (success) version = mode === "slow" ? "2.0.0" : "3.0.0";
          const text =
            mode === "slow"
              ? "downloading"
              : mode === "loss"
                ? "connection reset"
                : mode === "hang"
                  ? "waiting"
                  : "installed";
          outcome.resolve({
            type: "operation_state",
            operationId,
            pid,
            running: false,
            output: text,
            outputOffset: text.length,
            ...(mode === "hang"
              ? { error: "Fixture command timed out" }
              : {
                  result: {
                    exitCode: success ? 0 : 1,
                    stdout: success ? text : "",
                    stderr: success ? "" : text,
                  },
                }),
          });
          await finished;
          const terminal = (await manager.read())[id]!;
          expect(terminal).toMatchObject({
            status: success ? "succeeded" : "failed",
            retryBlocked: false,
          });
          if (mode === "loss")
            expect(terminal.output).toContain("connection reset");
          if (mode === "hang") expect(terminal.output).toContain("timed out");
          expect(version).toBe(mode === "retry" ? "3.0.0" : "2.0.0");
        }
      } finally {
        executions.mockRestore();
        fake.close();
        await queue;
      }
    }
  );
});
