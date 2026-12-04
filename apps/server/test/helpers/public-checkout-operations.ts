import {
  pathFromWire,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";
import {
  runnerDirectory,
  defaultRunnerPlacement,
} from "./runner-host-public.js";
import { testCheckoutRunners } from "./public-checkout-runner.js";
type Operation =
  | "git.roots"
  | "checkout.list"
  | "checkout.read"
  | "checkout.access";
const runners = testCheckoutRunners();
/** Folder observations from an actual public host lifecycle, used by app fixture ports. */
export const checkoutOperations = {
  run<K extends Operation>(
    op: K,
    input: { directory: string; request: Omit<Req<K>, "target"> },
    options?: { signal?: AbortSignal }
  ): Promise<Res<K>> {
    return runnerDirectory(runners)
      .for(defaultRunnerPlacement())
      .call(
        op,
        {
          target: { path: pathFromWire(input.directory) },
          ...input.request,
        } as Req<K>,
        options
      ) as Promise<Res<K>>;
  },
};
