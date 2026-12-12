import { describe, expect, it, vi } from "vitest";
import { readSessionCatalog } from "../src/workload/agents/remote/engine-capability-worker.js";

const config = (currentValue: string, reasoningEfforts?: unknown) => [
  {
    id: "select-model",
    category: "model",
    type: "select",
    name: "Model",
    currentValue,
    options: [
      { value: "default", name: "Default" },
      { value: "small", name: "Small" },
      {
        name: "GPT",
        options: [
          {
            value: "gpt-6.3-astra",
            name: "6.3 Astra",
            _meta: { jetbrains: { air: { version: 1, reasoningEfforts } } },
          },
        ],
      },
    ],
  },
  {
    id: "effort",
    category: "thought_level",
    type: "select",
    name: "Effort",
    currentValue: "low",
    _meta: { jetbrains: { air: { version: 1, recommendedValue: "low" } } },
    options: [
      { value: "default", name: "Default" },
      { value: "low", name: "Low", description: "Quick" },
    ],
  },
];
const model = "gpt-6.3-astra";
const cwd = "/project";
function fake(preview: boolean, metadata?: unknown) {
  const configOptions = config("small", metadata);
  const wire = {
    initialize: vi.fn().mockResolvedValue({
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: preview ? { options: {} } : {},
      },
    }),
    request: vi.fn().mockResolvedValue({ configOptions }),
    newSession: vi.fn().mockResolvedValue({ sessionId: "s", configOptions }),
    setSessionConfigOption: vi
      .fn()
      .mockResolvedValue({ configOptions: config(model) }),
  };
  return {
    wire,
    conn: wire as unknown as Parameters<typeof readSessionCatalog>[0],
  };
}
describe("model discovery", () => {
  it.each(["codex", "claude"] as const)(
    "reads %s model levels without starting or changing a session",
    async (engine) => {
      const { wire, conn } = fake(true, {
        values: ["low", "default", "persistent", "low"],
        recommended: "persistent",
      });
      const result = await readSessionCatalog(conn, engine, cwd, model);
      expect(wire.request).toHaveBeenCalledWith("session/options", { cwd });
      expect(wire.newSession).not.toHaveBeenCalled();
      expect(wire.setSessionConfigOption).not.toHaveBeenCalled();
      expect(result).toEqual({
        current: "small",
        defaultModel: "small",
        models: [
          {
            id: "small",
            label: "Small",
            effort: [
              {
                value: "low",
                name: "Low",
                description: "Quick",
                recommended: true,
              },
            ],
          },
          {
            id: model,
            label: "GPT-6.3 Astra",
            effort: [
              { value: "low", name: "Low" },
              { value: "persistent", name: "Persistent", recommended: true },
            ],
          },
        ],
      });
    }
  );
  it("keeps offered levels and drops an unavailable recommendation", async () => {
    const { conn } = fake(true, { values: ["high"], recommended: "ultra" });
    const result = await readSessionCatalog(conn, "codex", cwd);
    expect(result.models[1]?.effort).toEqual([{ value: "high", name: "High" }]);
  });
  it.each(["absent", "missing method", "bad metadata", "native"] as const)(
    "probes a selected model on fallback (%s)",
    async (reason) => {
      const { wire, conn } = fake(reason !== "absent", {
        values: ["low", false],
      });
      if (reason === "missing method")
        wire.request.mockRejectedValue({ code: -32601 });
      const result = await readSessionCatalog(
        conn,
        reason === "native" ? "antigravity" : "claude",
        cwd,
        model
      );
      expect(wire.request).toHaveBeenCalledTimes(
        reason === "native" || reason === "absent" ? 0 : 1
      );
      expect(wire.newSession).toHaveBeenCalledWith({ cwd, mcpServers: [] });
      expect(wire.setSessionConfigOption).toHaveBeenCalledWith({
        sessionId: "s",
        configId: "select-model",
        value: model,
      });
      expect(result).toMatchObject({ current: model, defaultModel: "small" });
      expect(result.models[1]?.effort?.[0]).toMatchObject({
        value: "low",
        recommended: true,
      });
    }
  );
  it("does not create a session to retry a refused preview", async () => {
    const { wire, conn } = fake(true);
    wire.request.mockRejectedValue({ code: -32000 });
    await expect(readSessionCatalog(conn, "claude", cwd)).rejects.toMatchObject(
      { code: -32000 }
    );
    expect(wire.newSession).not.toHaveBeenCalled();
  });
});
