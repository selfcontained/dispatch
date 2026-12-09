import { expect, it, vi } from "vitest";
import type {
  CallerChannel,
  Runner,
  RunnerSignInEvent,
} from "@dispatch/runner-protocol/contract";
import { RunnerSignInReports } from "../src/runners/signin-reports.js";

const waiting = {
  type: "github_login_update",
  phase: "waiting",
  account: { status: "pending", code: "ABCD-1234" },
} as const;
function channel() {
  const data = new Set<(event: RunnerSignInEvent) => void>();
  const closed = new Set<() => void>();
  const value: CallerChannel<"runner.signin.watch"> = {
    write: vi.fn((message) => {
      expect(message).toEqual({ type: "subscribe" });
      for (const listener of data) listener(waiting);
    }),
    onData(listener) {
      data.add(listener);
      return () => data.delete(listener);
    },
    onClose(listener) {
      closed.add(listener);
      return () => closed.delete(listener);
    },
    close: vi.fn(() => {
      for (const listener of closed) listener();
    }),
  };
  return { value, data };
}
it("subscribes after installing its reader and ignores a replaced connection's late reports", async () => {
  const first = channel(),
    second = channel();
  let epoch = 1;
  const open = vi
    .fn()
    .mockResolvedValueOnce({ info: {}, channel: first.value })
    .mockResolvedValueOnce({ info: {}, channel: second.value });
  const runner = {
    connection: {
      state: "ready",
      get epoch() {
        return epoch;
      },
    },
    open,
  } as unknown as Runner;
  const report = vi.fn();
  const reset = vi.fn();
  const reports = new RunnerSignInReports(report, undefined, reset);
  reports.watch("runner", runner);
  await open.mock.results[0]!.value;
  expect(report).toHaveBeenCalledWith("runner", waiting);
  const oldDelivery = [...first.data][0]!;
  reports.watch("runner", runner);
  expect(open).toHaveBeenCalledOnce();
  epoch++;
  reports.watch("runner", runner);
  await open.mock.results[1]!.value;
  expect(first.value.close).toHaveBeenCalledOnce();
  expect(reset).toHaveBeenCalledWith("runner");
  expect(report).toHaveBeenCalledTimes(2);
  oldDelivery({
    type: "github_login_update",
    phase: "failed",
    account: { status: "failed" },
  });
  expect(report).toHaveBeenCalledTimes(2);
  reports.close();
  expect(second.value.close).toHaveBeenCalledOnce();
  expect(second.data.size).toBe(0);
});
it("closes a pending open that finishes after shutdown", async () => {
  const source = channel();
  const pending = Promise.withResolvers<{
    info: {};
    channel: CallerChannel<"runner.signin.watch">;
  }>();
  const open = vi.fn(() => pending.promise);
  const reports = new RunnerSignInReports(vi.fn());
  reports.watch("runner", {
    connection: { state: "ready", epoch: 1 },
    open,
  } as unknown as Runner);
  reports.close();
  pending.resolve({ info: {}, channel: source.value });
  await pending.promise;
  expect(source.value.close).toHaveBeenCalledOnce();
  expect(source.value.write).not.toHaveBeenCalled();
});
