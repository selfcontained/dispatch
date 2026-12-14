import type { SessionSetting } from "@dispatch/runner-protocol/contract";
import { describe, expect, it, vi } from "vitest";
import {
  activeEngineSpeed,
  recordEngineSpeed,
} from "../src/agents/engine-models.js";
import { validateAgentSpeed } from "../src/shared/agent-speed.js";

describe("validateAgentSpeed", () => {
  it("normalizes omitted, null, and standard speed to null for every engine", () => {
    for (const type of [
      "claude",
      "codex",
      "opencode",
      "antigravity",
    ] as const) {
      expect(validateAgentSpeed(type, undefined)).toBeNull();
      expect(validateAgentSpeed(type, null)).toBeNull();
      expect(validateAgentSpeed(type, "standard")).toBeNull();
    }
  });

  it("accepts fast on Claude and Codex and ultrafast on Codex", () => {
    expect(validateAgentSpeed("claude", "fast")).toBe("fast");
    expect(validateAgentSpeed("codex", "fast")).toBe("fast");
    expect(validateAgentSpeed("codex", "ultrafast")).toBe("ultrafast");
  });

  it("rejects unsupported engines, tiers, and invalid values", () => {
    expect(() => validateAgentSpeed("claude", "ultrafast")).toThrow(
      'claude does not support speed "ultrafast"'
    );
    expect(() => validateAgentSpeed("opencode", "fast")).toThrow(
      'opencode does not support speed "fast"'
    );
    expect(() => validateAgentSpeed("antigravity", "fast")).toThrow(
      'antigravity does not support speed "fast"'
    );
    expect(() => validateAgentSpeed("codex", "turbo")).toThrow("Invalid speed");
    expect(() => validateAgentSpeed("codex", 123)).toThrow("Invalid speed");
  });
});

describe("recordEngineSpeed", () => {
  const option = (
    id: "fast" | "fast-mode" | "ultrafast-mode",
    current: "on" | "off"
  ): SessionSetting => ({
    id,
    name: id,
    kind: "select",
    role: "other",
    category: "speed",
    current,
    choices: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  });

  it("extracts active speed tier from Claude and Codex session settings", () => {
    expect(activeEngineSpeed([])).toBeNull();
    expect(activeEngineSpeed([option("fast", "off")])).toBeNull();
    expect(activeEngineSpeed([option("fast", "on")])).toBe("fast");
    expect(activeEngineSpeed([option("fast-mode", "on")])).toBe("fast");
    expect(
      activeEngineSpeed([
        option("fast-mode", "off"),
        option("ultrafast-mode", "on"),
      ])
    ).toBe("ultrafast");
  });

  it("updates the agent row only when reported speed changes", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const pool = { query } as never;

    expect(
      await recordEngineSpeed(pool, { id: "agt_1", speed: null }, [
        option("fast-mode", "off"),
      ])
    ).toBe(false);
    expect(query).not.toHaveBeenCalled();

    expect(
      await recordEngineSpeed(pool, { id: "agt_1", speed: null }, [
        option("fast-mode", "on"),
      ])
    ).toBe(true);
    expect(query).toHaveBeenCalledWith(
      "UPDATE agents SET speed = $2, updated_at = NOW() WHERE id = $1",
      ["agt_1", "fast"]
    );

    expect(
      await recordEngineSpeed(pool, { id: "agt_1", speed: "fast" }, [
        option("fast-mode", "off"),
      ])
    ).toBe(true);
    expect(query).toHaveBeenLastCalledWith(
      "UPDATE agents SET speed = $2, updated_at = NOW() WHERE id = $1",
      ["agt_1", null]
    );
  });
});
