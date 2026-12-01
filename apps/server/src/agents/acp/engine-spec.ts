import path from "node:path";

import type { AgentType } from "@dispatch/shared";

import { selfCommand } from "./runtime.js";

/** The engines the ACP runtime can drive. `agents.type` names one of these. */
export const ACP_ENGINE_IDS = [
  "claude",
  "codex",
  "opencode",
  "antigravity",
] as const;
export type AcpEngineId = (typeof ACP_ENGINE_IDS)[number];

export function isAcpEngine(type: AgentType | string): type is AcpEngineId {
  return (ACP_ENGINE_IDS as readonly string[]).includes(type);
}

// Only the durable Settings update operation should replace a runner executable.
export const ANTIGRAVITY_PROCESS_ENV = {
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
} as const;

export type EngineBins = {
  /** Absolute path to the host's `claude`, for `CLAUDE_CODE_EXECUTABLE`. */
  claudeBin: string;
  /** Absolute path to the host's `codex`, for `CODEX_PATH`. */
  codexBin: string | null;
  /** These engines provide their own native ACP command. */
  opencodeBin?: string | null;
  antigravityBin?: string | null;
  /**
   * Runs the adapter instead of this binary's own mode. Only the tests set
   * it, to stand a fake engine in place of a real one.
   */
  adapter?: { bin: string; args?: string[] };
};

/**
 * Claude and Codex adapters are modes of this binary (see main.ts), so each is
 * spawned by re-execing Dispatch rather than by finding a globally
 * installed `claude-agent-acp` / `codex-acp` on PATH. Nothing to install,
 * and the adapter is always the version this build was tested against.
 * OpenCode instead ships ACP in its own CLI (`opencode acp`).
 */
export function adapterCommand(
  engine: AcpEngineId,
  bins: EngineBins
): { bin: string; args: string[] } {
  const nativeArgs =
    engine === "antigravity" ? ["acp", "--process-per-session"] : [];
  if (bins.adapter) {
    return {
      bin: bins.adapter.bin,
      args: [...(bins.adapter.args ?? []), ...nativeArgs],
    };
  }
  if (engine === "antigravity")
    return { bin: engineBin(engine, bins), args: nativeArgs };
  if (engine === "opencode")
    return { bin: engineBin(engine, bins), args: ["acp"] };
  const [bin, ...args] = selfCommand(`${engine}-acp`);
  return { bin: bin!, args };
}

export type FullAccess =
  | { kind: "approval" }
  /** Already in `args`. */
  | { kind: "args" }
  /** Already in `env`. */
  | { kind: "env" }
  /** The agent asks per call; the driver's requestPermission handler allows. */
  | { kind: "permission_request" };

export type EngineSpec = {
  id: AcpEngineId;
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /**
   * Lower-precedence than `env` and than the launch's own env: the driver
   * object-spreads this first, so any own key the launch env already
   * carries overrides it — any string value including `"0"`/`"false"`/`""`,
   * and even an explicit `undefined` (spread copies key presence, not just
   * truthiness).
   */
  envDefaults?: NodeJS.ProcessEnv;
  /**
   * `system_prompt`: `session/new` and `session/resume` carry
   * `_meta.systemPrompt.append`. `first_prompt`: the guidance is the leading
   * block of the first non-command prompt after launch or resume (without
   * opening a turn). Raw slash commands leave the guidance pending.
   * `instructions_file`: the host adds a private file to OpenCode config.
   */
  personaDelivery: "system_prompt" | "first_prompt" | "instructions_file";
  fullAccess: FullAccess;
  /** Declare `_meta["subagent-transcript"]` at initialize and nest by parentToolUseId. */
  subagentTranscripts: boolean;
  /** The native Antigravity worker consults runner-level tool rules. */
  verifyAntigravityApprovals?: boolean;
};

export function launchedBin(
  engine: AcpEngineId,
  bins: EngineBins
): string | null {
  if (engine === "claude") return bins.claudeBin;
  if (engine === "codex") return bins.codexBin;
  if (engine === "antigravity") return bins.antigravityBin ?? null;
  return bins.opencodeBin ?? null;
}

/**
 * The launched engine's CLI as an absolute path, or an error saying so.
 * Each adapter falls back to a CLI of its own when its env var is unset —
 * codex-acp to the @openai/codex it depends on, which from a source run is
 * the repo's copy and months stale. A launch that fails with "could not
 * find codex" beats one that quietly runs a CLI nobody chose. A fake
 * adapter (tests) drives no CLI, so it needs none.
 */
function engineBin(engine: AcpEngineId, bins: EngineBins): string {
  const bin = launchedBin(engine, bins);
  if (bins.adapter) return bin ?? "";
  if (!bin || !path.isAbsolute(bin)) {
    const name = engine;
    throw new Error(
      `Could not find the ${name} CLI${bin ? ` (got "${bin}")` : ""}. Install it, or set DISPATCH_${name.toUpperCase()}_BIN to its absolute path.`
    );
  }
  return bin;
}

export function engineSpecFor(
  engine: AcpEngineId,
  bins: EngineBins,
  fullAccess = true
): EngineSpec {
  const bin = engineBin(engine, bins);
  switch (engine) {
    case "antigravity": {
      const command = adapterCommand(engine, bins);
      return {
        id: engine,
        bin: command.bin,
        args: [
          ...command.args,
          ...(fullAccess ? ["--dangerously-skip-permissions"] : []),
        ],
        env: ANTIGRAVITY_PROCESS_ENV,
        personaDelivery: "first_prompt",
        fullAccess: { kind: fullAccess ? "args" : "approval" },
        verifyAntigravityApprovals: !fullAccess && !bins.adapter,
        subagentTranscripts: false,
      };
    }
    case "opencode":
      return {
        id: engine,
        ...adapterCommand(engine, bins),
        // V2 supports full access only; native effective denies still apply.
        env: {},
        personaDelivery: "instructions_file",
        fullAccess: { kind: "permission_request" },
        subagentTranscripts: false,
      };
    case "claude":
      return {
        id: engine,
        bin: adapterCommand(engine, bins).bin,
        args: [
          ...adapterCommand(engine, bins).args,
          ...(fullAccess ? ["--dangerously-skip-permissions"] : []),
        ],
        env: { CLAUDE_CODE_EXECUTABLE: bin },
        // Undocumented opt-in: the installed CLI gates its headless Artifact
        // tools on this var regardless of `--settings enableArtifact`, so we
        // default it on for every Claude launch. See
        // https://github.com/anthropics/claude-code/issues/80606.
        envDefaults: { CLAUDE_CODE_ARTIFACT: "1" },
        personaDelivery: "system_prompt",
        fullAccess: { kind: fullAccess ? "args" : "approval" },
        subagentTranscripts: true,
      };
    case "codex":
      return {
        id: engine,
        bin: adapterCommand(engine, bins).bin,
        args: adapterCommand(engine, bins).args,
        env: {
          // The adapter calls its user-reviewed workspace-write preset "read-only".
          INITIAL_AGENT_MODE: fullAccess ? "agent-full-access" : "read-only",
          NO_BROWSER: "1",
          CODEX_PATH: bin,
        },
        personaDelivery: "first_prompt",
        fullAccess: { kind: fullAccess ? "env" : "approval" },
        subagentTranscripts: false,
      };
  }
}
