import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../src/workload/shared/lib/run-command.js";

it("drains both output sockets, kills timed-out children and records failures in a compiled runner", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "compiled-command-"));
  const binary = path.join(root, "command");
  const fixture = fileURLToPath(
    new URL("./fixtures/run-command.ts", import.meta.url)
  );
  try {
    await runCommand(
      "bun",
      ["build", "--compile", fixture, "--outfile", binary],
      {
        timeoutMs: 30_000,
      }
    );
    const run = async (mode: string) =>
      JSON.parse(
        (
          await runCommand(binary, [process.execPath, mode], {
            timeoutMs: 15_000,
          })
        ).stdout
      );
    expect(await run("output")).toEqual({
      exitCode: 0,
      stdoutLength: 16 * 1024 * 1024,
      stderrLength: 16 * 1024 * 1024,
    });
    expect(await run("exit")).toMatchObject({
      exitCode: 42,
      timedOut: false,
      stderrTail: "x".repeat(8192),
    });
    expect(await run("timeout")).toMatchObject({
      timedOut: true,
      timeoutMs: 500,
      stderrTail: "install pending",
    });
    expect(await run("missing")).toMatchObject({ code: "ENOENT" });
    const killed = await run("kill");
    expect(killed).toMatchObject({ timedOut: true, timeoutMs: 500 });
    const pid = Number(killed.stderrTail);
    expect(pid).toBeGreaterThan(0);
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            return false;
          }
        },
        { timeout: 2_000 }
      )
      .toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
