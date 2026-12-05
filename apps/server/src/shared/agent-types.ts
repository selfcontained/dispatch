/** Shared agent-type contracts plus the server's plugin-agent subset. */
export {
  AGENT_TYPES,
  CLI_AGENT_TYPES,
  isAgentType,
  isCliAgentType,
  sanitizeEnabledAgentTypes,
  type AgentType,
  type CliAgentType,
} from "@dispatch/shared";

// Plugin update detection belongs to the server/runner protocol boundary.
export {
  PLUGIN_ENGINES as PLUGIN_AGENT_TYPES,
  isPluginEngine as isPluginAgentType,
  type PluginEngine as PluginAgentType,
} from "@dispatch/runner-protocol/plugin-engines";
