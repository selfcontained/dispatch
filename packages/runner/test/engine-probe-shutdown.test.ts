import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect, it } from "vitest";
import { superviseRunner } from "@dispatch/runner-client/launcher";
import { callLocalSocket } from "@dispatch/runner-client/transport/local-socket";

const alive = (pid: number) => {
  try {
    return /^[^Z\s]/.test(
      execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim()
    );
  } catch {
    return false;
  }
};
it("kills local and enrolled inventory probes and their descendants before the runner exits", async () => {
  const root = mkdtempSync("/tmp/runner-probe-stop-");
  const record = join(root, "pids");
  const bin = join(root, "slow-cli");
  writeFileSync(
    bin,
    `#!${process.execPath}\nconst {spawn}=require('node:child_process'); const {appendFileSync}=require('node:fs'); process.on('SIGTERM',()=>{}); const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'}); appendFileSync(${JSON.stringify(record)},JSON.stringify([process.pid,child.pid])+'\\n');setInterval(()=>{},1000);\n`,
    { mode: 0o755 }
  );
  const ready =
    Promise.withResolvers<
      import("@dispatch/runner-client/launcher").LaunchedRunner
    >();
  const unrelated = spawn(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    { stdio: "ignore" }
  );
  const supervisor = superviseRunner({
    command: [
      process.env.BUN_BINARY ?? "bun",
      fileURLToPath(
        new URL("./fixtures/probe-shutdown-runner.ts", import.meta.url)
      ),
    ],
    env: { PATH: process.env.PATH, HOME: root, PROBE_TEST_BIN: bin },
    start: {
      build: { version: "0.0.0-test" },
      roots: { state: root, files: root },
      config: { runnerId: "local", displayName: "Local", engines: [] },
    },
    onState: (state) => {
      if (state.state === "ready") ready.resolve(state.runner);
    },
  });
  const pids = () =>
    existsSync(record)
      ? readFileSync(record, "utf8")
          .trim()
          .split("\n")
          .flatMap((line) => JSON.parse(line) as number[])
      : [];
  try {
    const runner = await ready.promise;
    const request = callLocalSocket(
      runner.ready.socket,
      runner.ready.nonce,
      "engine.models",
      { engine: "claude" }
    ).catch(() => {});
    await expect.poll(() => pids().length, { timeout: 5000 }).toBe(4);
    await supervisor.stop(2000);
    await expect
      .poll(() => pids().filter(alive), { timeout: 1000 })
      .toEqual([]);
    expect(alive(unrelated.pid!)).toBe(true);
    await request;
  } finally {
    await supervisor.stop(2000);
    for (const pid of pids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    unrelated.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ["SIGTERM", 0],
  ["SIGINT", 0],
  ["SIGHUP", 129],
] as const)(
  "exits with %s status %i after closing transport",
  async (signal, status) => {
    const module = fileURLToPath(
      new URL(
        "../src/workload/shared/process/engine-probes.ts",
        import.meta.url
      )
    );
    const child = spawn(
      process.env.BUN_BINARY ?? "bun",
      [
        "-e",
        `import { installEngineProbeShutdown } from ${JSON.stringify(module)};
installEngineProbeShutdown(() => console.log('closed'));
setInterval(() => {}, 1000);
console.log('ready');`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let output = "";
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    try {
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
      });
      await expect.poll(() => output, { timeout: 5000 }).toContain("ready");
      child.kill(signal);
      expect(await exited).toBe(status);
      expect(output).toContain("closed");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }
);
