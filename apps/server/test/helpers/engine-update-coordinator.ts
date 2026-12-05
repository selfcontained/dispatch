import { clearEngineVersionCache } from "@dispatch/runner-protocol/engine-version-cache";
import { EngineUpdateOperations as Coordinator } from "../../src/agents/engine-update-operations.js";
export * from "../../src/agents/engine-update-operations.js";
type Options = ConstructorParameters<typeof Coordinator>[1];
export type Installation = Awaited<ReturnType<Options["prepare"]>>;
export type UpdateObserver = Parameters<Options["runner"]>[0];
/** App lifecycle fixtures must supply their execution and probe observations. */
export class EngineUpdateOperations extends Coordinator {
  constructor(
    store: ConstructorParameters<typeof Coordinator>[0],
    options: Partial<Options> = {}
  ) {
    super(store, {
      prepare: async () => {
        throw new Error(
          "Unexpected installation probe in app coordinator fixture"
        );
      },
      runner: () => async () => {
        throw new Error("Unexpected command in app coordinator fixture");
      },
      verify: async () => {
        throw new Error("Unexpected version probe in app coordinator fixture");
      },
      clearEngineVersionCache,
      ...options,
    });
  }
}
