// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { PathInput } from "./path-input";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});
it("revalidates and recompletes the same path on the selected target's URLs", async () => {
  vi.useFakeTimers();
  vi.mocked(api).mockImplementation(async (url) =>
    String(url).includes("path-info")
      ? {
          exists: true,
          isDirectory: true,
          isGitRepo: true,
          resolvedPath: "/same",
        }
      : { completions: [] }
  );
  const onPathInfoChange = vi.fn();
  const props = (runner: string) => ({
    value: "/same",
    onChange: vi.fn(),
    onPathInfoChange,
    pathInfoUrl: `/api/v1/system/path-info?runner=${runner}`,
    pathCompletionsUrl: `/api/v1/system/path-completions?runner=${runner}`,
  });
  const { rerender } = render(<PathInput {...props("selected")} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(450);
  });
  expect(
    vi
      .mocked(api)
      .mock.calls.some(([url]) => String(url).includes("runner=selected&path="))
  ).toBe(true);
  rerender(<PathInput {...props("second")} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(450);
  });
  expect(
    vi
      .mocked(api)
      .mock.calls.some(([url]) => String(url).includes("runner=second&path="))
  ).toBe(true);
  expect(
    vi
      .mocked(api)
      .mock.calls.some(([url]) => String(url).includes("runner=second&prefix="))
  ).toBe(true);
  expect(
    vi.mocked(api).mock.calls.every(([url]) => String(url).includes("runner="))
  ).toBe(true);
});
