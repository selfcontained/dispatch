/** Manual-host app fixtures use the production app mapping and public runner lifecycle. */
import type { SessionLifecycleOperation } from "@dispatch/runner-protocol";
import {
  RunnerCallError,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
import type { HostLaunch } from "@dispatch/runner-protocol/host";
import { createAcpRuntime } from "./acp-runtime.js";
import { publicSessionRunnerFor } from "./public-session-runner.js";
export type MainLaunchSettings = Pick<
  HostLaunch,
  "cwd" | "env" | "bins" | "pathPrefix"
>;
/** Observe the app's emitted request without starting an attached runtime client. */
async function launchRequest(
  input: HostLaunch
): Promise<Req<"session.launch">> {
  let request: Req<"session.launch"> | undefined;
  const stopped = "Fixture captured the app launch mapping";
  const runtime = createAcpRuntime({
    config: {
      agentStateRoot: "unused",
      agentRuntime: "acp",
      dispatchBinDir: "",
      acpAdapter: input.bins.adapter,
    },
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
      fatal() {},
      trace() {},
      child() {
        return this;
      },
      level: "silent",
    } as never,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    syncJournal: async () => {},
    localRunner: () => ({
      async call(op, value) {
        if (op === "session.launch") {
          request = value as Req<"session.launch">;
          throw new RunnerCallError({ code: "forbidden", message: stopped });
        }
        if (op === "session.alive") return { state: "gone" } as never;
        if (op === "session.logs")
          return { text: "", truncated: false } as never;
        throw new Error(`Unexpected launch fixture operation: ${op}`);
      },
      async openStream() {
        throw new Error("The request observer cannot attach");
      },
    }),
  });
  try {
    await runtime.launch({
      ...input,
      mcp: input.mcp && {
        name: input.mcp.name,
        local: { path: `/mcp/${input.agentId}` },
        token: input.mcp.token,
      },
    });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(stopped))
      throw error;
  }
  if (!request) throw new Error("The app did not emit a launch request");
  return request;
}
export function publicHostFixture(stateRoot: string) {
  return {
    async requestSession(
      operation: SessionLifecycleOperation,
      settings?: MainLaunchSettings
    ): Promise<{ launchExited?: () => boolean }> {
      const child = publicSessionRunnerFor(stateRoot);
      await child.ready();
      const session = sessionFromWire(operation.agentId);
      switch (operation.kind) {
        case "launch": {
          if (!settings || operation.launch.agentId !== operation.agentId)
            throw new Error("Missing or mismatched fixture launch settings");
          await child.session.call(
            "session.launch",
            await launchRequest({ ...operation.launch, ...settings })
          );
          return {};
        }
        case "stop":
          await child.session.call("session.stop", {
            session,
            force: operation.force,
          });
          return {};
        case "discard":
          await child.session.call("session.discard", { session });
          return {};
        default:
          throw new Error(`Not part of this fixture: ${operation.kind}`);
      }
    },
  };
}
