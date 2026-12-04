import { testCheckoutRunners } from "./public-checkout-runner.js";
import {
  runnerDirectory,
  defaultRunnerPlacement,
} from "./runner-host-public.js";
import { pathFromWire } from "@dispatch/runner-protocol/contract";
/** Public operation fixture. Injected Git/clock mechanics are tested in the runner package. */
export class DefaultBranchFiles {
  constructor(_run?: unknown, _now?: unknown) {}
  async get(cwd: string, dirs: string[], wait = false) {
    return {
      kind: "defaultBranchFiles" as const,
      ...(await runnerDirectory(testCheckoutRunners())
        .for(defaultRunnerPlacement())
        .call("checkout.defaultFiles", {
          target: { path: pathFromWire(cwd) },
          dirs,
          wait,
        })),
    };
  }
}
