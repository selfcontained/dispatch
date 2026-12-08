import os from "node:os";
import * as fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { parseRunnerHealth } from "@dispatch/runner-protocol";
import { runnerHealthSampler } from "../src/health.js";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn(), lstat: vi.fn() }));
afterEach(() => vi.restoreAllMocks());
it("samples macOS through portable OS readings with the enrolled health shape", async () => {
  vi.spyOn(os, "platform").mockReturnValue("darwin");
  const cpus = vi.spyOn(os, "cpus");
  const reading = (user: number, idle: number) => [
    {
      model: "Apple M4",
      speed: 0,
      times: { user, nice: 0, sys: 0, idle, irq: 0 },
    },
  ];
  cpus
    .mockReturnValueOnce(reading(20, 80))
    .mockReturnValueOnce(reading(45, 155));
  vi.spyOn(os, "totalmem").mockReturnValue(16 * 1024 ** 3);
  vi.spyOn(os, "freemem").mockReturnValue(4 * 1024 ** 3);
  vi.mocked(fs.readFile).mockRejectedValue(new Error("not present"));
  vi.mocked(fs.lstat).mockImplementation(async (file) => {
    if (String(file).endsWith("/busy/turn-active"))
      return { isFile: () => true } as never;
    throw new Error("not present");
  });
  const sample = runnerHealthSampler("/fixture", {
    version: "1.7.41",
    revision: "abcdef0",
  });
  expect((await sample([])).cpuPercent).toBeNull();
  const next = await sample(["/busy", "/idle"]);
  expect(next).toEqual({
    version: "1.7.41",
    revision: "abcdef0",
    sessions: 2,
    working: 1,
    cpuPercent: 25,
    memoryUsed: 12 * 1024 ** 3,
    memoryTotal: 16 * 1024 ** 3,
  });
  expect(parseRunnerHealth(next)).toEqual(next);
  expect(fs.readFile).not.toHaveBeenCalledWith(
    expect.stringContaining("/proc"),
    expect.anything()
  );
});
it.each(["starting", "ready", "unavailable"])(
  "retains agent tools health status %s for the controller",
  (agentTools) => {
    const sample = {
      version: "test",
      sessions: 0,
      working: 0,
      cpuPercent: null,
      memoryUsed: 0,
      memoryTotal: 0,
      agentTools,
    };
    expect(parseRunnerHealth(sample)).toEqual(sample);
    expect(
      parseRunnerHealth({ ...sample, agentTools: "invalid" })
    ).not.toHaveProperty("agentTools");
  }
);
