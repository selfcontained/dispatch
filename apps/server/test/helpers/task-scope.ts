import { testCheckoutRunners } from "./checkout-runner.js";
// Test wiring: the same reader port as production, with no child process.
import {
  agentTaskProject as scopedProject,
  runnerTaskRootReader,
} from "../../src/tasks/agent-scope.js";
export const readRepositoryRoot: ReturnType<typeof runnerTaskRootReader> = (
  agent
) =>
  runnerTaskRootReader(() =>
    testCheckoutRunners({ ...agent, cwd: agent.cwd ?? "" })
  )(agent);
export const agentTaskProject = (
  agent: Parameters<typeof scopedProject>[0],
  scope: Parameters<typeof scopedProject>[1]
) => scopedProject(agent, scope, readRepositoryRoot);

export { taskScopeInput } from "../../src/tasks/agent-scope.js";
