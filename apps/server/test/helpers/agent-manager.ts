/** Legacy fixture carriers are composed here; application callers supply a directory. */
import "../setup-runner-identity.js";
import { AgentManager as ActualAgentManager } from "../../src/agents/manager.js";
import {
  runnerDirectory,
  type RunnerDirectoryPorts,
} from "./runner-host-public.js";
import { dispatchMcpUrl } from "../../src/agents/acp/mcp-url.js";
import type { Runner } from "@dispatch/runner-protocol/contract";
export * from "../../src/agents/manager.js";
type Args = ConstructorParameters<typeof ActualAgentManager>;
type Options = NonNullable<Args[3]> & {
  remote?: RunnerDirectoryPorts["remote"];
};
export type AgentManager = ActualAgentManager & {
  attachLocalRunner(child: () => Runner | undefined): void;
  localRunnerChild: () => Runner | undefined;
};
/** Keep the production prototype so route fixtures' method spies observe the real manager. */
export const AgentManager = new Proxy(ActualAgentManager, {
  construct(
    Target,
    [pool, logger, config, options = {}]: [Args[0], Args[1], Args[2], Options?],
    newTarget
  ) {
    let child: () => Runner | undefined = () => undefined;
    const directory =
      options.runners ??
      runnerDirectory({
        remote: options.remote,
        child: () => child(),
        controllerMcpUrl: (id, runId) => dispatchMcpUrl(config, id, runId),
      });
    const manager = Reflect.construct(
      Target,
      [pool, logger, config, { ...options, runners: directory }],
      newTarget
    ) as ActualAgentManager;
    Object.defineProperties(manager, {
      localRunnerChild: { get: () => child },
      attachLocalRunner: {
        value: (next: () => Runner | undefined) => {
          child = next;
        },
      },
    });
    return manager;
  },
}) as unknown as {
  new (
    pool: Args[0],
    logger: Args[1],
    config: Args[2],
    options?: Options
  ): AgentManager;
  prototype: ActualAgentManager;
};

/** Constructor-free admission fixtures still need the same explicit directory. */
export function managerFixture<T extends Record<string, any>>(fields: T) {
  return Object.assign(Object.create(AgentManager.prototype), {
    updateRecoveryClaims: new Map(),
    ...fields,
    directory:
      fields.directory ??
      runnerDirectory({
        remote: fields.remote,
        child: fields.localRunnerChild,
      }),
  });
}
