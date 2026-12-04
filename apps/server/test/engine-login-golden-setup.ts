import { hostEnginePorts } from "./helpers/runner-host-ports.js";
import {
  fixtureEngineActions,
  type FixtureEngineDeps,
} from "./helpers/engine-actions.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
import { LocalRunnerSession } from "../../../packages/runner-client/src/session/local-runner.js";
import { serveSocket } from "../../../packages/runner/src/local/socket-server.js";
import { engineHandlers } from "../../../packages/runner/src/core/engines.js";
import type { Platform } from "../../../packages/runner/src/platform/types.js";

import { localEngineWorkload } from "../../../packages/runner/src/workload/agents/remote/engine-runner-executor.js";
import { EngineManager as ActualEngineManager } from "../../../packages/runner-host/src/agents/remote/engine-manager.js";

// T29 actions are supplied separately from legacy inventory/sign-in fixture transport.
class EngineManager extends ActualEngineManager {
  constructor(deps: FixtureEngineDeps) {
    super({
      ...hostEnginePorts,
      ...deps,
      engineActions: fixtureEngineActions(deps),
    });
  }
}
import type { EngineUpdateOperations } from "./helpers/native-engine-updates.js";
import { localEngineCalls } from "../../../packages/runner-host/src/runners/local.js";
import { registerEngineLoginRoutes } from "../src/routes/engine-login.js";
import { registerEngineManagementRoutes } from "../src/routes/engine-management.js";

export type GoldenVia = "child";

/**
 * The app's wiring of the engine sign-in routes on fixture CLIs: the local
 * placement's runner child serving the core's engine handlers over its
 * socket, or the same port in process while the child is away.
 */
export async function buildEngineLoginApp(
  app: FastifyInstance,
  opts: {
    bins: {
      claude: string;
      codex: string;
      opencode: string;
      antigravity: string;
    };
    env: NodeJS.ProcessEnv;
    linkTimeoutMs?: number;
    via?: GoldenVia;
  }
): Promise<() => Promise<void>> {
  const port = () =>
    localEngineWorkload(opts.bins, {
      // Straight to the fixture CLI: no login shell, so no real HOME.
      command: (bin, args) => ({ bin, args }),
      env: opts.env,
      ...(opts.linkTimeoutMs ? { linkTimeoutMs: opts.linkTimeoutMs } : {}),
    });
  let child: LocalRunnerSession | undefined;
  let close = async () => {};
  {
    const served = port();
    const runtime = mkdtempSync(path.join(tmpdir(), "engine-golden-sock-"));
    const socketPath = path.join(runtime, "s");
    const nonce = randomUUID();
    const socket = await serveSocket(socketPath, nonce, {
      calls: engineHandlers({
        workload: {} as Platform["workload"],
        engines: served,
      }),
    });
    child = new LocalRunnerSession({
      description: {
        runnerId: runnerIdFromWire("local"),
        displayName: "Local",
        build: { version: "test" },
        protocol: 1,
        engines: [],
        capabilities: {},
      },
    });
    child.setEndpoint({ socket: socketPath, nonce });
    await child.call("runner.describe", {}, { wait: true }).catch(() => {});
    close = async () => {
      child?.close();
      socket.close();
      served.close();
      rmSync(runtime, { recursive: true, force: true });
    };
  }
  const manager = new EngineManager({
    ...hostEnginePorts,
    local: {
      // Through the child, nothing may reach the in-process port.
      engines: localEngineCalls(() => child),
      updates: {} as EngineUpdateOperations,
    },
    remote: { send: async () => ({ ok: false, error: "No runners." }) },
  });
  await registerEngineLoginRoutes(app, manager, () => ({ runnerId: "local" }));
  await registerEngineManagementRoutes(app, manager);
  return async () => {
    await close();
  };
}
