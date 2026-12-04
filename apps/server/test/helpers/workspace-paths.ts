import { launchDirectory } from "../../src/agents/workspace-launch.js";
import { testCheckoutRunners } from "./public-checkout-runner.js";
import {
  runnerDirectory,
  defaultRunnerPlacement,
} from "./runner-host-public.js";
import type { Req } from "@dispatch/runner-protocol/contract";
import path from "node:path";
export const resolvePath = (
  raw: string,
  options: Omit<Req<"path.resolve">, "path"> = {}
) =>
  runnerDirectory(testCheckoutRunners())
    .for(defaultRunnerPlacement())
    .call("path.resolve", {
      path:
        raw === "~"
          ? process.env.HOME!
          : raw.startsWith("~/")
            ? path.join(process.env.HOME!, raw.slice(2))
            : raw,
      ...options,
    });
export const resolveLaunchDirectory = async (raw: string) =>
  launchDirectory(await resolvePath(raw));
