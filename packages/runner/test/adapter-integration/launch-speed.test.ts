import type { SessionSetting } from "@dispatch/runner-protocol/contract";
import { describe, expect, it, vi } from "vitest";
import { applyLaunchSpeed } from "../../src/host/launch-speed.js";

function driver(initial: SessionSetting[] = []) {
  let options = initial;
  return {
    getConfigOptions: vi.fn(() => options),
    setConfigOption: vi.fn(
      async (_id: string, configId: string, value: string) => {
        options = options.map((option) => {
          if (option.kind !== "select") return option;
          if (option.id === configId) return { ...option, current: value };
          // Mirror codex-acp mutual exclusion between speed tiers.
          if (
            value === "on" &&
            option.category === "speed" &&
            option.current === "on"
          )
            return { ...option, current: "off" };
          return option;
        });
        return options;
      }
    ),
  };
}

const speedOption = (
  id: "fast" | "fast-mode" | "ultrafast-mode",
  current: "on" | "off"
): SessionSetting => ({
  id,
  name: id === "ultrafast-mode" ? "Ultrafast mode" : "Fast mode",
  kind: "select",
  role: "other",
  category: "speed",
  current,
  choices: [
    { value: "off", name: "Off" },
    { value: "on", name: "On" },
  ],
});

describe("launch speed", () => {
  it("resets an engine-default Fast session to standard speed when no speed is passed", async () => {
    const codex = driver([speedOption("fast-mode", "on")]);
    await applyLaunchSpeed(codex, "agent", "codex", null);
    expect(codex.setConfigOption).toHaveBeenCalledWith(
      "agent",
      "fast-mode",
      "off"
    );
    expect(codex.getConfigOptions()[0]).toMatchObject({
      id: "fast-mode",
      current: "off",
    });

    const claude = driver([speedOption("fast", "on")]);
    await applyLaunchSpeed(claude, "agent", "claude", undefined);
    expect(claude.setConfigOption).toHaveBeenCalledWith("agent", "fast", "off");
    expect(claude.getConfigOptions()[0]).toMatchObject({
      id: "fast",
      current: "off",
    });
  });

  it("resets an engine-default Ultrafast session when standard speed is requested", async () => {
    const codex = driver([
      speedOption("fast-mode", "off"),
      speedOption("ultrafast-mode", "on"),
    ]);
    await applyLaunchSpeed(codex, "agent", "codex", "standard");
    expect(codex.setConfigOption).toHaveBeenCalledTimes(1);
    expect(codex.setConfigOption).toHaveBeenCalledWith(
      "agent",
      "ultrafast-mode",
      "off"
    );
  });

  it("does not write when speed is already off or unsupported for standard launches", async () => {
    for (const [engine, options] of [
      ["codex", [speedOption("fast-mode", "off")]],
      ["claude", [speedOption("fast", "off")]],
      ["claude", []],
      ["opencode", []],
      ["antigravity", []],
    ] as const) {
      const runtime = driver([...options]);
      await applyLaunchSpeed(runtime, "agent", engine, null);
      expect(runtime.setConfigOption).not.toHaveBeenCalled();
    }
  });

  it("enables Fast on Claude and Codex when requested", async () => {
    const claude = driver([speedOption("fast", "off")]);
    await applyLaunchSpeed(claude, "agent", "claude", "fast");
    expect(claude.setConfigOption).toHaveBeenCalledWith("agent", "fast", "on");

    const codex = driver([speedOption("fast-mode", "off")]);
    await applyLaunchSpeed(codex, "agent", "codex", "fast");
    expect(codex.setConfigOption).toHaveBeenCalledWith(
      "agent",
      "fast-mode",
      "on"
    );
  });

  it("keeps Fast without writing when the session already started on Fast", async () => {
    const codex = driver([speedOption("fast-mode", "on")]);
    await applyLaunchSpeed(codex, "agent", "codex", "fast");
    expect(codex.setConfigOption).not.toHaveBeenCalled();
  });

  it("enables Ultrafast on Codex models that advertise it", async () => {
    const codex = driver([
      speedOption("fast-mode", "on"),
      speedOption("ultrafast-mode", "off"),
    ]);
    await applyLaunchSpeed(codex, "agent", "codex", "ultrafast");
    expect(codex.setConfigOption).toHaveBeenCalledWith(
      "agent",
      "ultrafast-mode",
      "on"
    );
    expect(codex.getConfigOptions()).toMatchObject([
      { id: "fast-mode", current: "off" },
      { id: "ultrafast-mode", current: "on" },
    ]);
  });

  it("rejects unsupported engines and models instead of silently ignoring speed", async () => {
    await expect(
      applyLaunchSpeed(driver(), "agent", "claude", "fast")
    ).rejects.toThrow('claude does not support speed "fast" for this model');
    await expect(
      applyLaunchSpeed(
        driver([speedOption("fast-mode", "off")]),
        "agent",
        "codex",
        "ultrafast"
      )
    ).rejects.toThrow(
      'codex does not support speed "ultrafast" for this model'
    );
    await expect(
      applyLaunchSpeed(driver(), "agent", "opencode", "fast")
    ).rejects.toThrow('opencode does not support speed "fast"');
  });

  it("rejects when the adapter does not apply or reset the requested speed", async () => {
    const stuckOff = driver([speedOption("fast", "off")]);
    stuckOff.setConfigOption.mockResolvedValue([speedOption("fast", "off")]);
    await expect(
      applyLaunchSpeed(stuckOff, "agent", "claude", "fast")
    ).rejects.toThrow('claude did not apply speed "fast"');

    const stuckOn = driver([speedOption("fast-mode", "on")]);
    stuckOn.setConfigOption.mockResolvedValue([speedOption("fast-mode", "on")]);
    await expect(
      applyLaunchSpeed(stuckOn, "agent", "codex", null)
    ).rejects.toThrow("codex did not reset fast mode to standard speed");
  });

  it("tolerates an unavailable saved speed when resuming an existing session", async () => {
    const onError = vi.fn();
    const runtime = driver();
    await expect(
      applyLaunchSpeed(runtime, "agent", "claude", "fast", { onError })
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
    expect(runtime.setConfigOption).not.toHaveBeenCalled();
  });
});
