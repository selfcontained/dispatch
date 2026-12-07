// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LaunchTargetError } from "./launch-target-error";
afterEach(cleanup);
it.each([false, true])(
  "offers an accessible icon retry with cached=%s",
  (cached) => {
    const refetch = vi.fn().mockResolvedValue(undefined);
    const healthyRefetch = vi.fn();
    render(
      <LaunchTargetError
        compact
        queries={[
          {
            isError: true,
            error: Error("Forbidden"),
            data: cached ? [] : undefined,
            refetch,
          },
          { isError: false, error: null, refetch: healthyRefetch },
        ]}
      />
    );
    const message = cached
      ? "Using saved launch options"
      : "Launch options unavailable";
    const button = screen.getByRole("button", { name: `${message}. Retry` });
    expect(button.textContent).toBe("");
    fireEvent.click(button);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(healthyRefetch).not.toHaveBeenCalled();
    expect(screen.queryByText("Forbidden")).toBeNull();
  }
);
it("has no retry action while healthy", () => {
  render(<LaunchTargetError compact queries={[]} />);
  expect(screen.queryByRole("button")).toBeNull();
});
