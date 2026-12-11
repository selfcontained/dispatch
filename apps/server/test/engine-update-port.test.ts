import { expect, it } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  EngineUpdateOperations,
  engineUpdatePort,
  RUNNER_ENGINE_UPDATE_REQUIRED,
  type EngineOperationStore,
} from "../src/agents/engine-update-operations.js";
it.each(["engine.status", "engine.update", "engine.install"])(
  "explains an older runner's missing %s operation",
  async (op) => {
    const port = engineUpdatePort({
      call: async () => {
        throw new RunnerCallError({
          code: "unsupported",
          message: `Unsupported operation: ${op}`,
        });
      },
    } as never);
    await expect(port.engines.call(op as any, {} as any)).rejects.toMatchObject(
      { message: RUNNER_ENGINE_UPDATE_REQUIRED, code: "unsupported" }
    );
  }
);
it("preserves a supported updater's installation-specific unsupported reason", async () => {
  const port = engineUpdatePort({
    call: async () => {
      throw new RunnerCallError({
        code: "unsupported",
        message: "Installation is owned by another user.",
      });
    },
  } as never);
  await expect(
    port.engines.call("engine.update", { engine: "claude", requestId: "one" })
  ).rejects.toThrow("owned by another user");
});
it("does not record a start intent on an incompatible runner", async () => {
  let writes = 0;
  const store: EngineOperationStore = {
    exclusive: async (work) => {
      writes++;
      return work({});
    },
  };
  const options = engineUpdatePort({
    call: async () => {
      throw new RunnerCallError({
        code: "unsupported",
        message: "Unsupported operation: engine.status",
      });
    },
  } as never);
  await expect(
    new EngineUpdateOperations(store, options).start("claude", {})
  ).rejects.toThrow(RUNNER_ENGINE_UPDATE_REQUIRED);
  expect(writes).toBe(0);
});
