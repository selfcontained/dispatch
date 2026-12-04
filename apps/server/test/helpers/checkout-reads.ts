/** Legacy scripted fixture carriers are adapted at the test boundary. */
import * as actual from "../../src/agents/checkout-runner.js";
import {
  runnerDirectory,
  type RunnerDirectoryPorts,
} from "./runner-host-public.js";
import { type CheckoutCommandRunners } from "@dispatch/runner-host";
export * from "../../src/agents/checkout-runner.js";
type FixtureRunners =
  | CheckoutCommandRunners
  | RunnerDirectoryPorts["remote"]
  | null;
function adapt(runners?: FixtureRunners) {
  return runnerDirectory(
    runners && "call" in runners ? { remote: runners } : (runners ?? {})
  );
}
export const sessionRunner = (
  runners: FixtureRunners | undefined,
  agent: Parameters<typeof actual.sessionRunner>[1]
) => actual.sessionRunner(adapt(runners), agent);
export const inspectAgentCheckout = (
  agent: Parameters<typeof actual.inspectAgentCheckout>[0],
  query: Parameters<typeof actual.inspectAgentCheckout>[1],
  runners?: FixtureRunners
) => actual.inspectAgentCheckout(agent, query, adapt(runners));
export const readAgentView = (
  agent: Parameters<typeof actual.readAgentView>[0],
  view: Parameters<typeof actual.readAgentView>[1],
  runners?: FixtureRunners,
  base?: string | null
) => actual.readAgentView(agent, view, adapt(runners), base);
export const readAgentStats = (
  id: string,
  agent: Parameters<typeof actual.readAgentStats>[1],
  runners?: FixtureRunners,
  base?: string | null
) => actual.readAgentStats(id, agent, adapt(runners), base);
