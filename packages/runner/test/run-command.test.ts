import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { installJsFixtureProcesses } from "./helpers/js-fixture-process.js";
import { runCommand } from "../src/workload/shared/lib/run-command.js";
let dispose: () => void;
beforeAll(() => {
  dispose = installJsFixtureProcesses();
});
afterAll(() => dispose());
const command = (source: string, args: string[] = []) => [
  "-e",
  source,
  ...args,
];
async function deadline<T>(run: () => Promise<T>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = run();
  void pending.catch(() => {});
  await vi.advanceTimersByTimeAsync(100);
  try {
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

it.each([
  ["captures stdout", "console.log('hello')", [], "hello", ""],
  ["captures stderr", "console.error('err')", [], "", "err"],
  ["trims output whitespace", "console.log('  padded  ')", [], "padded", ""],
  [
    "passes multiple arguments",
    "console.log(process.argv.slice(1).join(' '))",
    ["one", "two", "three"],
    "one two three",
    "",
  ],
  ["handles empty output", "", [], "", ""],
] as const)("%s", async (_name, source, args, stdout, stderr) => {
  expect(
    await runCommand(process.execPath, command(source, [...args]))
  ).toEqual({ exitCode: 0, stdout, stderr });
});
it("rejects a nonzero exit by default", async () => {
  await expect(
    runCommand(process.execPath, command("process.exit(1)"))
  ).rejects.toThrow("exitCode=1");
});
it("accepts configured exit codes", async () => {
  expect(
    (
      await runCommand(process.execPath, command("process.exit(42)"), {
        allowedExitCodes: [0, 42],
      })
    ).exitCode
  ).toBe(42);
});
it("rejects an exit outside the configured set", async () => {
  await expect(
    runCommand(process.execPath, command("process.exit(2)"), {
      allowedExitCodes: [0, 1],
    })
  ).rejects.toThrow("exitCode=2");
});
it("passes cwd", async () => {
  expect(
    (
      await runCommand(
        process.execPath,
        command("console.log(process.cwd())"),
        { cwd: "/tmp" }
      )
    ).stdout
  ).toBe("/tmp");
});
it("passes environment overrides", async () => {
  expect(
    (
      await runCommand(
        process.execPath,
        command("console.log(process.env.TEST_VAR)"),
        { env: { TEST_VAR: "dispatch-test" } }
      )
    ).stdout
  ).toBe("dispatch-test");
});
it("rejects an unavailable executable", async () => {
  await expect(
    runCommand("fixture-unregistered-command", [])
  ).rejects.toMatchObject({ code: "ENOENT" });
});
it("rejects at its installed fake-clock deadline", async () => {
  await expect(
    deadline(() =>
      runCommand(process.execPath, command("process.stdin.resume()"), {
        timeoutMs: 100,
      })
    )
  ).rejects.toThrow("timed out");
});
it("retains exit details and the stderr tail", async () => {
  await expect(
    runCommand(
      process.execPath,
      command("process.stderr.write('install denied');process.exit(42)")
    )
  ).rejects.toMatchObject({
    timedOut: false,
    exitCode: 42,
    stderrTail: "install denied",
  });
  await expect(
    deadline(() =>
      runCommand(
        process.execPath,
        command(
          "process.stderr.write('still installing');process.stdin.resume()"
        ),
        { timeoutMs: 100 }
      )
    )
  ).rejects.toMatchObject({
    timedOut: true,
    timeoutMs: 100,
    stderrTail: "still installing",
  });
});
