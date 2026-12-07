import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { engineHandlers } from "../../src/core/engines.js";
import {
  localEngineWorkload,
  type ManagedCommand,
} from "../../src/workload/agents/remote/engine-runner-executor.js";
import type { AcpEngineId } from "@dispatch/runner-protocol/host";
import type { CallName } from "@dispatch/runner-protocol/contract";

/** A persistent typed engine port behind request/reply stdio, without an engine-host process. */
export function inProcessEngineHost(env: NodeJS.ProcessEnv) {
  const bins: Partial<Record<AcpEngineId, string>> = {},
    updates: Partial<Record<AcpEngineId, ManagedCommand>> = {},
    installs: Partial<Record<AcpEngineId, ManagedCommand>> = {};
  const port = localEngineWorkload(bins, { env, updates, installs });
  const calls = engineHandlers({ engines: port } as never);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill() {
      child.stdin.end();
      return true;
    },
  });
  const lines = createInterface({ input: child.stdin });
  lines.on("line", (line) => {
    void (async () => {
      const message = JSON.parse(line);
      if (message.updateStateRoot)
        await port.initializeUpdates(message.updateStateRoot);
      Object.assign(bins, message.bins);
      for (const key of Object.keys(updates))
        delete updates[key as AcpEngineId];
      for (const key of Object.keys(installs))
        delete installs[key as AcpEngineId];
      Object.assign(updates, message.updates);
      Object.assign(installs, message.installs);
      try {
        const handler = calls[message.call.op as CallName];
        if (!handler) throw new Error("Unexpected engine call");
        const data = await handler(message.call.request, {
          emit() {},
          receiveBlob: async () => {
            throw new Error("No blobs expected");
          },
        } as never);
        child.stdout.write(JSON.stringify({ id: message.id, data }) + "\n");
      } catch (error) {
        const failure = error as {
          code?: string;
          message: string;
          details?: unknown;
        };
        child.stdout.write(
          JSON.stringify({
            id: message.id,
            error: {
              code: failure.code ?? "failed",
              message: failure.message,
              details: failure.details,
            },
          }) + "\n"
        );
      }
    })();
  });
  lines.once("close", () => {
    port.close();
    child.exitCode = 0;
    child.stdout.end();
    child.stderr.end();
    queueMicrotask(() => {
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
  });
  return child;
}
