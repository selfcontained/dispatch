// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LocalRunnerHealth } from "@/hooks/use-health";
import { LocalRunnerNotice } from "./local-runner-notice";
const state = vi.hoisted(() => ({
  localRunner: undefined as LocalRunnerHealth | undefined,
}));
vi.mock("@/hooks/use-health", () => ({ useHealth: () => state }));
afterEach(cleanup);

it("shows starting and failure with one reason line, and disappears when Local recovers", () => {
  state.localRunner = { state: "starting" };
  const view = render(<LocalRunnerNotice />);
  expect(screen.getByText("Local runner starting")).toBeTruthy();
  state.localRunner = {
    state: "failed",
    reason: "Runtime permissions or ownership are unsafe",
  };
  view.rerender(<LocalRunnerNotice />);
  expect(screen.getByText("Local runner unavailable")).toBeTruthy();
  expect(screen.getByText("Runner unavailable")).toBeTruthy();
  expect(screen.queryByText(state.localRunner.reason!)).toBeNull();
  state.localRunner = { state: "ready" };
  view.rerender(<LocalRunnerNotice />);
  expect(view.container.textContent).toBe("");
});
