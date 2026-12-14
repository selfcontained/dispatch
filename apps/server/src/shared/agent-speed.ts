import {
  AGENT_SPEEDS,
  type AgentSpeed,
  type AgentType,
} from "@dispatch/shared";

const SUPPORTED_SPEEDS: Record<AgentType, readonly AgentSpeed[]> = {
  claude: ["standard", "fast"],
  codex: ["standard", "fast", "ultrafast"],
  opencode: ["standard"],
  antigravity: ["standard"],
};

/**
 * Validates launch speed for an engine. Returns null for omitted, null,
 * or "standard" (all mean standard speed). Rejects unsupported engines or
 * tiers early; model-level eligibility is also enforced at launch by the host.
 */
export function validateAgentSpeed(
  type: AgentType,
  speed: unknown
): Exclude<AgentSpeed, "standard"> | null {
  if (speed == null) return null;
  if (
    typeof speed !== "string" ||
    !(AGENT_SPEEDS as readonly string[]).includes(speed)
  ) {
    throw new Error(
      `Invalid speed. Choose one of: ${AGENT_SPEEDS.join(", ")}, or omit for standard speed.`
    );
  }
  const value = speed as AgentSpeed;
  if (!SUPPORTED_SPEEDS[type].includes(value)) {
    const nonStandard = SUPPORTED_SPEEDS[type].filter((s) => s !== "standard");
    throw new Error(
      nonStandard.length
        ? `${type} does not support speed "${value}". Supported speeds: ${SUPPORTED_SPEEDS[type].join(", ")}.`
        : `${type} does not support speed "${value}". Omit speed or use "standard".`
    );
  }
  return value === "standard" ? null : value;
}
