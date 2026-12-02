import type { Runner } from "@dispatch/runner-protocol/contract";
import { engineHandlers } from "../../../../packages/runner/src/core/engines.js";
import type {
  EnginePort,
  Platform,
} from "../../../../packages/runner/src/platform/types.js";
/** Fake transport serving the actual core handlers for route unit tests. */
export function engineRunner(engines: EnginePort): Runner {
  const calls = engineHandlers({
    workload: {} as Platform["workload"],
    engines,
  });
  return {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    call: (async (op, input, options) =>
      calls[op]!(
        input as never,
        {
          emit: options?.onEvent ?? (() => {}),
          receiveBlob: async () => {
            throw new Error("unused");
          },
        } as never
      )) as Runner["call"],
  } as unknown as Runner;
}
