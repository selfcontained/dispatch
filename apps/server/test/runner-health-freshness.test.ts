import { expect, it } from "vitest";
import { healthReportFresh } from "../../../packages/runner-host/src/runners/directory.js";
it("requires a recent successful health report for every runner", () => {
  expect(healthReportFresh(undefined)).toBe(false);
  const report = {
    health: {} as never,
    healthReceivedAt: new Date(1000).toISOString(),
  };
  expect(healthReportFresh(report, 90_999)).toBe(true);
  expect(healthReportFresh(report, 91_000)).toBe(false);
});
