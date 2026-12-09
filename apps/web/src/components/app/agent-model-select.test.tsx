// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentModelSelect } from "./agent-model-select";

const OPTIONS = [
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
] as const;

afterEach(cleanup);

describe("AgentModelSelect", () => {
  it("shows the selected model", () => {
    render(
      <AgentModelSelect value="sonnet" options={OPTIONS} onChange={vi.fn()} />
    );
    expect(screen.getByTestId("create-agent-model").textContent).toContain(
      "Sonnet"
    );
  });

  // An empty trigger reads as a broken control, when what it means is
  // "no model chosen" — that state has to render as the engine setting.
  it.each([null, "", "retired-model-id"])(
    "falls back to Use engine setting for %j",
    (value) => {
      render(
        <AgentModelSelect value={value} options={OPTIONS} onChange={vi.fn()} />
      );
      expect(screen.getByTestId("create-agent-model").textContent).toContain(
        "Use engine setting"
      );
    }
  );

  it("shows Use engine setting when the catalog has models but no default", () => {
    render(
      <AgentModelSelect
        value={null}
        options={OPTIONS}
        catalogDefault={null}
        onChange={vi.fn()}
      />
    );
    expect(screen.getByTestId("create-agent-model").textContent).toBe(
      "Use engine setting"
    );
  });

  it.each([{ options: OPTIONS }, { options: [] }])(
    "shows a saved model that was turned off",
    ({ options }) => {
      render(
        <AgentModelSelect
          value="haiku"
          options={options}
          savedOption={{ id: "haiku", label: "Haiku" }}
          onChange={vi.fn()}
        />
      );
      expect(screen.getByTestId("create-agent-model").textContent).toContain(
        "Haiku"
      );
    }
  );

  it("offers Use engine setting while the catalog loads", () => {
    render(
      <AgentModelSelect value={null} options={[]} onChange={vi.fn()} loading />
    );
    const trigger = screen.getByTestId("create-agent-model");
    expect(trigger.textContent).toBe("Use engine setting");
    expect(trigger).toHaveProperty("disabled", false);
  });
});
