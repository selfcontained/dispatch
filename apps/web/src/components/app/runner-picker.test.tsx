// @vitest-environment jsdom
import type { ReactNode, ButtonHTMLAttributes } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LaunchTarget } from "@/hooks/use-launch-targets";
import { RunnerPicker } from "./runner-picker";

vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  SelectTrigger: ({ children }: { children?: ReactNode }) => (
    <button>{children}</button>
  ),
  SelectValue: () => null,
  SelectItem: ({
    children,
    disabled,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button disabled={disabled} {...props}>
      {children}
    </button>
  ),
}));
afterEach(cleanup);
const targets = ["online", "offline", "pending"].map((status) => ({
  key: status,
  name: status,
  status,
})) as LaunchTarget[];

it("preserves the live create picker's online-only selection", () => {
  render(<RunnerPicker targets={targets} live onChange={() => {}} />);
  expect(
    (
      screen.getByTestId(
        "create-agent-runner-option-online"
      ) as HTMLButtonElement
    ).disabled
  ).toBe(false);
  for (const status of ["offline", "pending"])
    expect(
      (
        screen.getByTestId(
          `create-agent-runner-option-${status}`
        ) as HTMLButtonElement
      ).disabled
    ).toBe(true);
});
it("allows saved automations and triggers to select offline targets", () => {
  render(<RunnerPicker targets={targets} onChange={() => {}} />);
  expect(
    (
      screen.getByTestId(
        "create-agent-runner-option-offline"
      ) as HTMLButtonElement
    ).disabled
  ).toBe(false);
});

it("disables updating and needs_update targets in live mode with their short reason", () => {
  const updateTargets = [
    { key: "ready", name: "Local", status: "online", updateState: "current" },
    {
      key: "draining",
      name: "Builder A",
      status: "online",
      updateState: "updating",
      updateDetail: { workingAgents: 1, targetVersion: "2.0.0-beta.16" },
    },
    {
      key: "updating",
      name: "Builder B",
      status: "online",
      updateState: "updating",
      updateDetail: { targetVersion: "2.0.0-beta.16" },
    },
    {
      key: "manual",
      name: "Builder C",
      status: "online",
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    },
  ] as LaunchTarget[];
  render(
    <RunnerPicker
      targets={updateTargets}
      value="ready"
      live
      onChange={() => {}}
    />
  );
  expect(
    (
      screen.getByTestId(
        "create-agent-runner-option-ready"
      ) as HTMLButtonElement
    ).disabled
  ).toBe(false);
  for (const [key, expectedReason] of [
    ["draining", "Finishing 1 agent, then updating"],
    ["updating", "Updating to 2.0.0-beta.16"],
    ["manual", "Run the update command on this machine"],
  ] as const) {
    const button = screen.getByTestId(
      `create-agent-runner-option-${key}`
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain(expectedReason);
  }
});
