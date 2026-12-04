import {
  type CallResult,
  type OpenResult,
  operationOutcome,
  applied,
} from "@dispatch/runner-protocol/contract";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import type { CallOptions, Req, Res } from "@dispatch/runner-protocol/contract";
import type { RunnerSettings } from "./settings-namespace.js";

export type EngineCallName =
  | "engine.models"
  | "engine.usage"
  | "engine.quota.reset"
  | "engine.update.inspect"
  | "engine.update.spawn"
  | "engine.update.release"
  | "engine.update.probe"
  | "engine.operation"
  | "engine.plugin.status"
  | "engine.plugin.apply"
  | "engine.list"
  | "engine.login.start"
  | "engine.login.submit"
  | "engine.login.status"
  | "engine.login.cancel";

/** Engine inventory and sign-in on one runner, by protocol operation. */
export type RunnerEngineCalls = EngineCalls & { settings: RunnerSettings };

export type EngineCalls = {
  call<K extends EngineCallName>(
    op: K,
    input: Req<K>,
    options?: CallOptions<K>
  ): Promise<CallResult<K>>;
};

/** An unconfigured runner fails through the same protocol error as a disconnected one. */
export const unavailableEngineCalls: EngineCalls = {
  async call() {
    throw new RunnerCallError({
      code: "unavailable",
      message: "The runner is unavailable.",
    });
  },
};
