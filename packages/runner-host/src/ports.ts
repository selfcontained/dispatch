import type { z } from "zod";
import type { BuildIdentity } from "@dispatch/runner-protocol/build-identity";
import type { RunnerForceSessions } from "./agents/remote/force-sessions.js";
import type {
  ConfirmedRunnerUpdate,
  RunnerHostRecycleProgress,
} from "./agents/remote/host-recycler.js";

/** Controller-owned durable state operations. */
export interface PrivateStatePort {
  readPrivate(file: string, options?: { maxBytes?: number }): Promise<string>;
  writeAtomic(file: string, content: string): Promise<void>;
  syncDirectory(directory: string): Promise<void>;
}
export interface RunnerHostIdentity {
  agentId: string;
  build: BuildIdentity | undefined;
  instanceId: string | undefined;
  quiesceSupported: boolean;
  attachedEpoch?: number;
}
export interface RunnerResumeAgent {
  id: string;
  updatedAt: string;
  sessionId?: string;
  turns?: { id: number; seq?: number }[];
  launching?: true;
  resumed?: true;
  continuationSent?: true;
  failedAt?: number;
  ended?: true;
}
export interface CoordinatorAgents {
  attachRunnerSession(runnerId: string, agentId: string): Promise<void>;
  isRunnerSessionAttached(
    runnerId: string,
    session: { sessionId: string; instanceId: string },
    epoch: number
  ): boolean;
  runnerHostRecycleProgress(runnerId: string): RunnerHostRecycleProgress | null;
  settleRunnerHostRecycling(runnerId: string): Promise<void>;
  startRunnerHostRecycling(update: ConfirmedRunnerUpdate): void;
  stopRunnerHostRecycling(runnerId: string): void;
  runnerDrainHosts(
    runnerId: string,
    retainedIds: string[],
    waiting?: { epoch: number; answers: Map<string, boolean> }
  ): Promise<{ id: string; host: RunnerHostIdentity | undefined }[]>;
  stopRunnerHostForDrain(
    runnerId: string,
    host: RunnerHostIdentity,
    epoch: number,
    mayStop: () => boolean,
    record: (entry: RunnerResumeAgent) => Promise<void>
  ): Promise<void>;
  resumeRunnerDrainHost(
    runnerId: string,
    attemptId: string,
    entry: RunnerResumeAgent,
    beforeLaunch?: () => Promise<void>
  ): Promise<boolean>;
  abandonRunnerResume(
    runnerId: string,
    entry: RunnerResumeAgent
  ): Promise<boolean>;
  setRunnerDrainReceipt(runnerId: string, ids: string[]): void;
  endedRunnerResumes(ids: string[]): Promise<string[]>;
  onRunnerResumeEnded(listener: (id: string) => Promise<void>): () => void;
  runnerForce: Pick<
    RunnerForceSessions,
    | "hold"
    | "release"
    | "snapshot"
    | "interrupt"
    | "prepareStop"
    | "stop"
    | "continue"
  >;
}

export interface RunnerArtifactSource {
  updateEnabled: boolean;
  updateUnavailable(
    arch: import("@dispatch/runner-protocol/update-format").RunnerArch
  ): boolean;
  getUpdate(
    arch: import("@dispatch/runner-protocol/update-format").RunnerArch
  ): Promise<{ manifest: { sha256: string; version: string } }>;
}
export type AgentModelOption = {
  id: string;
  label: string;
  effort?: import("@dispatch/shared").AgentConfigChoice[];
};
export interface EngineUpdateOperations {
  read(): Promise<
    Partial<
      Record<
        import("@dispatch/runner-protocol/host").AcpEngineId,
        import("@dispatch/shared").EngineUpdateOperation
      >
    >
  >;
  start(
    id: import("@dispatch/runner-protocol/host").AcpEngineId,
    overrides: Partial<
      Record<import("@dispatch/runner-protocol/host").AcpEngineId, string>
    >,
    action?: "install" | "update"
  ): Promise<import("@dispatch/shared").EngineUpdateOperation>;
}
export interface RunnerUsage {
  providerPlans(options?: {
    force?: boolean;
    refreshAntigravity?: boolean;
  }): Promise<import("@dispatch/shared").ProviderPlansResponse>;
  redeemCodexReset(idempotencyKey?: string): Promise<{
    outcome:
      | import("@dispatch/runner-protocol/engine-plans").CodexResetOutcome
      | null;
    error: {
      reason: string;
      message: string;
      possiblyConsumed: boolean;
    } | null;
    usage: import("@dispatch/shared").ProviderPlansResponse | null;
    refreshError: string | null;
  }>;
}
export interface EnginePorts {
  runnerPluginChecker(
    engines: import("./runners/engine-calls.js").EngineCalls,
    plugin?: string
  ): import("@dispatch/runner-protocol/plugin-engines").PluginStatusChecker;
  engineStatusPresentation(
    engines: import("./runners/engine-calls.js").EngineCalls,
    updates: Pick<EngineUpdateOperations, "read">
  ): Promise<
    Array<
      NonNullable<
        import("@dispatch/runner-protocol/contract").Res<"engine.update.inspect">["status"]
      > & {
        update: NonNullable<
          import("@dispatch/runner-protocol/contract").Res<"engine.update.inspect">["status"]
        >["update"] & {
          operation: import("@dispatch/shared").EngineUpdateOperation | null;
        };
      }
    >
  >;
}

export interface StreamRecorder {
  beginStop(agentId: string): void;
  settleStopped(agentId: string): Promise<number>;
}
export type TurnPayload = {
  state: "started" | "settled";
  error?: string;
  stopReason?: string;
  prompt: import("@dispatch/runner-protocol/prompt-source").PromptSource;
};
export interface StreamStore {
  openTurn(agentId: string): Promise<{ id: number } | null>;
  turns(agentId: string, ids: number[]): Promise<{ payload: unknown }[]>;
}
export interface AgentRuntime {
  holdRunnerHosts?(runnerId: string): void;
  releaseRunnerHosts?(runnerId: string): void;
  runnerTurn?(agentId: string): Promise<{ open: boolean; seq?: number } | null>;
  interruptRunnerTurn?(agentId: string, seq: number): Promise<boolean>;
  stopRunnerHost?(runnerId: string, agentId: string): Promise<void>;
  attach(agentId: string): Promise<boolean>;
  runnerHostAlive?(runnerId: string, agentId: string): Promise<boolean>;
  promptReceipt?(
    agentId: string,
    id: string
  ): Promise<
    | import("@dispatch/runner-protocol/host").PromptReceiptState
    | "unsupported"
    | undefined
  >;
  prompt(
    agentId: string,
    text: string,
    source?: import("@dispatch/runner-protocol/prompt-source").PromptSource,
    options?: import("@dispatch/runner-protocol/prompt-source").PromptOptions
  ): { accepted: Promise<void>; settled: Promise<void> };
}
