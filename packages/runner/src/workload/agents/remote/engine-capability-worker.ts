import {
  installEngineProbeShutdown,
  stopEngineProbes,
  runEngineProbe,
} from "../../shared/process/engine-probes.js";
import { normalizeSettings } from "../../../session-events/normalize.js";
import { createInterface } from "node:readline";
import {
  RunnerCallError,
  operations,
} from "@dispatch/runner-protocol/contract";
import { isEngineHostCall } from "@dispatch/runner-protocol/engine-management";
import {
  localEngineWorkload,
  type ManagedCommand,
} from "./engine-runner-executor.js";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";

import type { RunnerEngine } from "@dispatch/runner-protocol";
import * as acp from "@agentclientprotocol/sdk";
import type { EngineModelCatalog } from "@dispatch/runner-protocol/engine-management";
import { withEngineBinDir } from "@dispatch/runner/host/engine-bin-dir";
import {
  engineSpecFor,
  type EngineBins,
} from "@dispatch/runner/host/engine-spec";
import {
  modelOptionOf,
  engineEffortOption,
} from "@dispatch/runner-protocol/engine-options";
import { childProcessEnv } from "../../shared/process/child-environment.js";

function catalogFromOptions(options: unknown): EngineModelCatalog {
  const settings = normalizeSettings(options);
  const report = modelOptionOf(settings);
  const current = report?.current;
  const effort = engineEffortOption(settings);
  return {
    current,
    defaultModel: current === "default" ? null : (current ?? null),
    models: (report?.choices ?? []).map((choice) =>
      choice.id === current && (effort.length || !choice.effort)
        ? { ...choice, effort }
        : choice
    ),
  };
}

/** A preview reports every model without creating a chat. An older adapter or
 * a model without advertised levels still gets the selected-model probe. */
export async function readSessionCatalog(
  conn: Pick<
    acp.ClientSideConnection,
    "initialize" | "request" | "newSession" | "setSessionConfigOption"
  >,
  engine: RunnerEngine,
  cwd: string,
  model?: string
): Promise<EngineModelCatalog> {
  const bundled = engine === "claude" || engine === "codex";
  const { agentCapabilities } = await conn.initialize({
    protocolVersion: acp.PROTOCOL_VERSION,
    ...(bundled && {
      clientCapabilities: {
        _meta: {
          jetbrains: {
            air: { version: 1, capabilities: ["recommendedValue"] },
          },
        },
      },
    }),
  });
  const capabilities = agentCapabilities?.sessionCapabilities;
  if (
    bundled &&
    capabilities &&
    "options" in capabilities &&
    capabilities.options != null
  ) {
    try {
      const preview = await conn.request<{ configOptions?: unknown }>(
        "session/options",
        { cwd }
      );
      const catalog = catalogFromOptions(preview?.configOptions);
      if (
        catalog.models.length &&
        (!model ||
          catalog.models.some((m) => m.id === model && m.effort !== undefined))
      )
        return catalog;
    } catch (error) {
      // Only a missing method justifies another request. Never sidestep an auth or policy refusal.
      if ((error as { code?: number })?.code !== -32601) throw error;
    }
  }
  const session = await conn.newSession({ cwd, mcpServers: [] });
  const catalog = catalogFromOptions(session.configOptions);
  if (!model || model === catalog.current) return catalog;
  const choice = catalog.models.find((m) => m.id === model);
  const option = normalizeSettings(session.configOptions).find(
    (o) => o.role === "model" && o.kind === "select"
  );
  if (!choice || !option) throw new Error("Model unavailable");
  if (choice.effort !== undefined) return catalog;
  const response = await conn.setSessionConfigOption({
    sessionId: session.sessionId,
    configId: option.id,
    value: model,
  });
  const selected = normalizeSettings(response.configOptions);
  if (modelOptionOf(selected)?.current !== model)
    throw new Error("Model unavailable");
  choice.effort = engineEffortOption(selected);
  return { ...catalog, current: model };
}

export async function readCatalog(
  engine: RunnerEngine,
  bins: EngineBins,
  model?: string
): Promise<EngineModelCatalog> {
  if (engine === "opencode" && !model) {
    if (!bins.opencodeBin) throw new Error("OpenCode unavailable");
    const result = await runEngineProbe(bins.opencodeBin, ["models"], {
      env: {
        ...childProcessEnv(),
        PATH: withEngineBinDir(process.env.PATH, bins.opencodeBin),
      },
      timeoutMs: 15_000,
    });
    if (result.code !== 0) throw new Error("OpenCode model listing failed");
    const ids = [
      ...new Set(
        result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      ),
    ];
    const models = ids.map((id) => ({ id, label: id }));
    return { defaultModel: null, models };
  }
  const spec = engineSpecFor(engine, bins, false);
  const bin = {
    claude: bins.claudeBin,
    codex: bins.codexBin,
    opencode: bins.opencodeBin,
    antigravity: bins.antigravityBin,
  }[engine];
  const cwd = process.env.HOME!;
  const child = spawn(spec.bin, spec.args, {
    cwd,
    env: {
      ...spec.envDefaults,
      ...childProcessEnv(),
      ...spec.env,
      PATH: bin ? withEngineBinDir(process.env.PATH, bin) : process.env.PATH,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const conn = new acp.ClientSideConnection(
      () => ({
        async sessionUpdate() {},
        async requestPermission() {
          return { outcome: { outcome: "cancelled" } };
        },
      }),
      acp.ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout)
      )
    );
    const stop = new Promise<never>((_, reject) => {
      deadline = setTimeout(
        () => reject(new Error("Catalog timed out")),
        15_000
      );
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Adapter exited")));
    });
    return await Promise.race([
      readSessionCatalog(conn, engine, cwd, model),
      stop,
    ]);
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
  }
}

/** Persistent workload port: gates and plugin TTLs span request connections. */
export async function runEngineHostWorker(): Promise<void> {
  const bins: Partial<Record<RunnerEngine, string>> & {
    adapter?: EngineBins["adapter"];
  } = {
    claude: "claude",
    codex: "codex",
    opencode: "opencode",
    antigravity: "agy",
  };
  const updates: Partial<Record<RunnerEngine, ManagedCommand>> = {};
  const installs: Partial<Record<RunnerEngine, ManagedCommand>> = {};
  const port = localEngineWorkload(bins, { updates, installs });
  installEngineProbeShutdown(() => port.close());
  const lines = createInterface({ input: process.stdin });
  const pendingCalls = new Set<Promise<void>>();
  lines.on("line", (line) => {
    const pending = (async () => {
      const message = JSON.parse(line);
      const call: unknown = message.call;
      if (!Number.isSafeInteger(message.id) || !isEngineHostCall(call))
        throw new Error("Invalid engine host call.");
      if (message.updateStateRoot)
        await port.initializeUpdates(message.updateStateRoot);
      Object.assign(bins, message.bins);
      bins.adapter = message.adapter;
      for (const engine of [
        "claude",
        "codex",
        "opencode",
        "antigravity",
      ] as const) {
        delete updates[engine];
        delete installs[engine];
      }
      Object.assign(updates, message.updates);
      Object.assign(installs, message.installs);
      const { op, request } = call;
      try {
        let data;
        switch (op) {
          case "engine.models":
            data = await port.models(request);
            break;
          case "engine.usage":
            data = await port.usage(request);
            break;
          case "engine.quota.reset":
            data = await port.quotaReset(request);
            break;
          case "engine.list":
            data = await port.list(request);
            break;
          case "engine.login.start":
            data = await port.loginStart(request);
            break;
          case "engine.login.submit":
            data = await port.loginSubmit(
              request as { loginId: string; code: string }
            );
            break;
          case "engine.login.status":
            data = await port.loginStatus(request as { loginId: string });
            break;
          case "engine.login.cancel":
            data = await port.loginCancel(request as { loginId: string });
            break;
          case "engine.status":
            data = await port.status(request);
            break;
          case "engine.update":
            data = await port.update(request);
            break;
          case "engine.install":
            data = await port.install(request);
            break;
          case "engine.operation":
            data = await port.operation(request);
            break;
          case "engine.plugin.status":
            data = await port.pluginStatus(request);
            break;
          case "engine.plugin.apply":
            data = await port.pluginApply(request);
            break;
        }
        if (!operations[op].response.check(data))
          throw new Error("Invalid engine host result.");
        process.stdout.write(JSON.stringify({ id: message.id, data }) + "\n");
      } catch (error) {
        process.stdout.write(
          JSON.stringify({
            id: message.id,
            error:
              error instanceof RunnerCallError
                ? {
                    code: error.code,
                    message: error.message,
                    ...(error.details !== undefined && {
                      details: error.details,
                    }),
                  }
                : { code: "failed", message: String(error) },
          }) + "\n"
        );
      }
    })().catch(() => {
      process.exitCode = 1;
      lines.close();
      process.stdin.destroy();
    });
    pendingCalls.add(pending);
    void pending.finally(() => pendingCalls.delete(pending));
  });
  await new Promise<void>((resolve) => lines.on("close", resolve));
  await Promise.all(pendingCalls);
  port.close();
  await stopEngineProbes();
}
