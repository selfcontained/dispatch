import type { SessionSetting } from "@dispatch/runner-protocol/contract";
import type { AcpEngineId, Speed } from "@dispatch/runner-protocol/host";
import type { AcpDriver } from "./driver.js";

const SPEED_OPTION_IDS: Record<
  Exclude<Speed, "standard">,
  readonly string[]
> = {
  fast: ["fast", "fast-mode"],
  ultrafast: ["ultrafast-mode"],
};

function isSpeedSelect(
  option: SessionSetting
): option is Extract<SessionSetting, { kind: "select" }> {
  return option.kind === "select" && option.category === "speed";
}

/**
 * Apply after model selection, before accepting the first prompt.
 *
 * New agents default to standard speed even when the user's CLI config
 * (e.g. ~/.codex/config.toml `service_tier = "fast"`) starts sessions on Fast.
 * Explicit "fast" or "ultrafast" enables the matching tier and rejects clearly
 * if the engine or selected model does not support it.
 */
async function applyStrictLaunchSpeed(
  driver: Pick<AcpDriver, "getConfigOptions" | "setConfigOption">,
  agentId: string,
  engine: AcpEngineId,
  speed?: Speed | null
): Promise<void> {
  if (speed == null || speed === "standard") {
    const active = (driver.getConfigOptions(agentId) ?? []).filter(
      (option) =>
        isSpeedSelect(option) &&
        option.current === "on" &&
        option.choices.some((choice) => choice.value === "off")
    );
    for (const option of active) {
      const current = driver
        .getConfigOptions(agentId)
        ?.find((item) => item.id === option.id);
      if (!current || !isSpeedSelect(current) || current.current !== "on")
        continue;
      const result = await driver.setConfigOption(agentId, option.id, "off");
      if (result.find((item) => item.id === option.id)?.current !== "off") {
        throw new Error(
          `${engine} did not reset ${option.name.toLowerCase()} to standard speed.`
        );
      }
    }
    return;
  }

  const ids = SPEED_OPTION_IDS[speed];
  const option = driver
    .getConfigOptions(agentId)
    ?.find(
      (item): item is Extract<SessionSetting, { kind: "select" }> =>
        isSpeedSelect(item) && ids.includes(item.id)
    );
  if (!option || !option.choices.some((choice) => choice.value === "on")) {
    throw new Error(
      `${engine} does not support speed "${speed}" for this model. Omit speed or use "standard".`
    );
  }
  if (option.current === "on") return;
  const result = await driver.setConfigOption(agentId, option.id, "on");
  if (result.find((item) => item.id === option.id)?.current !== "on") {
    throw new Error(
      `${engine} did not apply speed "${speed}". Omit speed or use "standard".`
    );
  }
}

/** A removed engine capability must not make an existing session unrecoverable. */
export async function applyLaunchSpeed(
  driver: Pick<AcpDriver, "getConfigOptions" | "setConfigOption">,
  agentId: string,
  engine: AcpEngineId,
  speed?: Speed | null,
  resume?: { onError: (error: unknown) => void }
): Promise<void> {
  try {
    await applyStrictLaunchSpeed(driver, agentId, engine, speed);
  } catch (error) {
    if (!resume) throw error;
    resume.onError(error);
  }
}
