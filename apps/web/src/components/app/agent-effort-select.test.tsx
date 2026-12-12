// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentEffortSelect } from "./agent-effort-select";
const choices = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-agent-model-catalog", () => ({
  useAgentEffortChoices: choices,
}));
beforeAll(() => {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(cleanup);
describe("AgentEffortSelect", () => {
  it("uses engine values and labels, including new levels, and allows inheritance", async () => {
    choices.mockReturnValue([{ value: "future", name: "Deliberate" }]);
    const onChange = vi.fn();
    const { rerender } = render(
      <AgentEffortSelect
        value={null}
        onChange={onChange}
        agentType="codex"
        model="new-model"
      />
    );
    expect(choices).toHaveBeenCalledWith("codex", "new-model", true);
    fireEvent.click(screen.getByRole("button", { name: /^Effort:/ }));
    fireEvent.click(screen.getByRole("radio", { name: "Deliberate" }));
    expect(onChange).toHaveBeenCalledWith("future");
    await waitFor(() =>
      expect(screen.queryByRole("radio", { name: "Deliberate" })).toBeNull()
    );
    rerender(
      <AgentEffortSelect value="future" onChange={onChange} agentType="codex" />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Effort:/ }));
    fireEvent.click(screen.getByRole("radio", { name: "Default" }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
  it("keeps the provider recommendation separate from the selected Persistent level", async () => {
    choices.mockReturnValue([
      { value: "medium", name: "Medium", recommended: true },
      { value: "persistent", name: "Persistent" },
    ]);
    const onChange = vi.fn();
    render(
      <AgentEffortSelect value={null} onChange={onChange} agentType="codex" />
    );
    fireEvent.click(screen.getByRole("button", { name: "Effort: Default" }));
    expect(screen.getByText("Medium recommended")).toBeTruthy();
    expect(screen.getByText(/higher usage/i)).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "Persistent" }));
    expect(onChange).toHaveBeenCalledWith("persistent");
    await waitFor(() =>
      expect(screen.queryByRole("radio", { name: "Persistent" })).toBeNull()
    );
  });

  it("shows workload choices without enabling the native catalog query", () => {
    choices.mockReturnValue([{ value: "native", name: "Native effort" }]);
    render(
      <AgentEffortSelect
        value={null}
        onChange={vi.fn()}
        agentType="codex"
        workload
        workloadChoices={[{ value: "workload", name: "Workload effort" }]}
      />
    );
    expect(choices).toHaveBeenLastCalledWith("codex", null, false);
    fireEvent.click(screen.getByRole("button", { name: /^Effort:/ }));
    expect(screen.getByRole("radio", { name: "Workload effort" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Native effort" })).toBeNull();
  });
  it.each([undefined, []])(
    "does not fabricate options when capabilities are %s",
    (value) => {
      choices.mockReturnValue(value);
      render(
        <AgentEffortSelect
          value={null}
          onChange={vi.fn()}
          agentType="opencode"
        />
      );
      fireEvent.click(screen.getByRole("button", { name: /^Effort:/ }));
      expect(screen.getAllByRole("radio")).toHaveLength(1);
      expect(screen.getByRole("radio", { name: "Default" })).toBeTruthy();
    }
  );
});
