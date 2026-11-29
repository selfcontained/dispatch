import { sameRunner } from "@dispatch/runner-protocol/contract";
import type { AgentManager, AgentRecord } from "../agents/manager.js";
import type { LaunchAgentInput } from "../shared/mcp/agent-launch-tools.js";
import { runnerDirectory } from "./directory.js";
import { controllerPlacement, placementForRunner } from "./placement.js";

/** Thin discovery from the same directory as the launch-target UI. */
export async function listLaunchRunners(
  manager: Pick<AgentManager, "checkoutReadRunners" | "listAgents">
) {
  const directory = runnerDirectory(manager.checkoutReadRunners());
  const agents = await manager.listAgents();
  return (await directory.managementList())
    .filter((entry) => !("status" in entry) || entry.status !== "revoked")
    .map((entry) => {
      const reported = directory.for(placementForRunner(entry.id)).describe();
      return {
        id: entry.id,
        name: entry.name,
        status: "status" in entry ? entry.status : "online",
        capabilities: reported.capabilities,
        engines: reported.engines,
        load: {
          activeAgents: agents.filter(
            (agent) =>
              (agent.status === "creating" ||
                agent.status === "running" ||
                agent.status === "stopping") &&
              sameRunner(
                agent.placement ?? controllerPlacement,
                placementForRunner(entry.id)
              )
          ).length,
          ...("health" in entry && entry.health
            ? {
                sessions: entry.health.sessions,
                working: entry.health.working,
                ...(entry.health.cpuPercent !== null && {
                  cpuPercent: entry.health.cpuPercent,
                }),
                memoryUsed: entry.health.memoryUsed,
                memoryTotal: entry.health.memoryTotal,
                ...("healthReceivedAt" in entry &&
                  entry.healthReceivedAt && {
                    sampledAt: entry.healthReceivedAt,
                  }),
              }
            : {}),
        },
      };
    });
}

/** Decode the optional wire runner; the existing launch path owns target resolution. */
export async function resolveMcpRunnerTarget(
  manager: Pick<AgentManager, "checkoutReadRunners" | "listAgents">,
  parent: Pick<AgentRecord, "placement">,
  input: LaunchAgentInput
) {
  if (input.runner === undefined) return { crossRunner: false };
  const runners = await listLaunchRunners(manager);
  const selected = runners.find((runner) => runner.id === input.runner);
  if (!selected || selected.status !== "online")
    throw new Error(
      `Runner "${input.runner}" is ${selected?.status ?? "unknown or revoked"}. Available runners: ${runners.map((runner) => `${runner.id} (${runner.status})`).join(", ")}. Call list_runners to choose an online runner.`
    );
  const placement = placementForRunner(input.runner);
  const crossRunner = !sameRunner(
    placement,
    parent.placement ?? controllerPlacement
  );
  // Folder overrides are interpreted on the caller's runner by the existing
  // launch path; reject rather than let that override the requested placement.
  if (crossRunner && input.cwd !== undefined)
    throw new Error(
      "cwd names a folder on the caller's runner and cannot be used with a different runner. Omit cwd or choose the caller's runner."
    );
  return { crossRunner, placement };
}
