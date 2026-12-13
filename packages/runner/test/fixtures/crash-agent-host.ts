import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { runAgentHost } from "../../src/host/main.js";

if (process.argv.includes("--adapter")) {
  let finish: (() => void) | undefined;
  new acp.AgentSideConnection(
    () => ({
      async initialize() {
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
          _meta: { steering: { supported: true } },
        };
      },
      async authenticate() {
        return {};
      },
      async newSession() {
        return { sessionId: "crash-session" };
      },
      async resumeSession() {
        return {};
      },
      async prompt(params) {
        if (
          params.prompt.some(
            (block) => block.type === "text" && block.text === "hold"
          )
        )
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        return { stopReason: "end_turn" as const };
      },
      async cancel() {
        finish?.();
      },
      async closeSession() {
        finish?.();
        return {};
      },
      async extMethod() {
        return { outcome: "injected" };
      },
    }),
    acp.ndJsonStream(
      Writable.toWeb(process.stdout),
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
    )
  );
} else {
  await runAgentHost(process.argv.slice(2), {
    build: { version: "test", revision: null },
    ownership: {
      ownedEnvironment: (env) => ({ env, marker: "test" }),
      killOwnedProcesses() {},
    },
    engineVersion: async () => null,
    searchPath: {
      withToolSearchPath: (env) => env,
      withEngineBinDir: (searchPath) => searchPath ?? "",
      isPackageBinDir: () => false,
    },
  });
}
