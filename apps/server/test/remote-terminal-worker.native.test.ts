import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  cleanupNativeFixture,
  nativeDeadline,
  observeNativeProcessExits,
} from "./helpers/native-process-exits.js";

import {
  ownedEnvironment,
  killOwnedProcesses,
} from "@dispatch/runner-utils/shared/process/owned-processes";

const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));

// Stand in for the supervisor so SIGKILL exercises the worker's kernel pipe
// lifeline without killing the test process or touching the machine's runner.
const supervisorScript = `
  const { spawn } = require("node:child_process");
  const { createWriteStream } = require("node:fs");
  const [bun, entry, cwd] = process.argv.slice(1);
  const worker = spawn(bun, ["--no-env-file", entry, "runner-terminal", cwd, "91", "37"], {
    stdio: ["pipe", "pipe", "inherit", "pipe"],
  });
  process.stdin.pipe(worker.stdin);
  worker.stdout.pipe(process.stdout);
  worker.stdio[3].pipe(createWriteStream(null, { fd: 3 }));
  worker.on("close", () => process.stdin.destroy());
`;

const isLive = (pid: number) => {
  try {
    const state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return state !== "" && !state.startsWith("Z");
  } catch {
    return false;
  }
};

it
  .skipIf(process.getuid?.() === 0 || process.platform === "win32")
  .each(["channel EOF", "supervisor SIGKILL"])(
  "reaps the workload shell and its background job on %s",
  async (reason) => {
    const cwd = await mkdtemp(join(tmpdir(), "terminal-worker-"));
    const owned = ownedEnvironment({
      PATH: process.env.PATH,
      HOME: cwd,
      USER: userInfo().username,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH:
        process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
    });
    const shell = join(cwd, "fixture-shell");
    const hold = join(cwd, "hold-job");
    execFileSync("mkfifo", [hold]);
    // Keep login profiles and the CI account's shell syntax out of the fixture.
    await writeFile(
      shell,
      `#!/bin/sh\nexport ${owned.marker}\nexec /bin/bash --noprofile --norc "$@"\n`,
      {
        mode: 0o700,
      }
    );
    const supervisor = spawn(
      process.execPath,
      ["-e", supervisorScript, process.env.BUN_BINARY ?? "bun", entry, cwd],
      {
        env: { ...owned.env, SHELL: shell },
        stdio: ["pipe", "pipe", "inherit", "pipe"],
      }
    );
    const exited = once(supervisor, "close");
    const deadline = nativeDeadline();
    const pids = new Map<string, number>();
    let lines = "";
    let observed:
      | Awaited<ReturnType<typeof observeNativeProcessExits>>
      | undefined;
    let readyPids!: () => void;
    const workloadReady = new Promise<void>((resolve) => {
      readyPids = resolve;
    });
    try {
      const ready = supervisor.stdio[3]!;
      const chunks: Buffer[] = [];
      await deadline.wait(
        (async () => {
          for await (const chunk of ready) chunks.push(chunk);
        })()
      );
      expect(JSON.parse(Buffer.concat(chunks).toString()).user).toBe(
        userInfo().username
      );
      let pending = "";
      supervisor.stdout!.on("data", (chunk: Buffer) => {
        pending += chunk.toString();
        const frames = pending.split("\n");
        pending = frames.pop()!;
        for (const frame of frames) {
          const event = JSON.parse(frame);
          if (event.type === "output")
            lines += Buffer.from(event.data, "base64").toString();
        }
        for (const match of lines.matchAll(/PTY_(SHELL|JOB)=(\d+)[\r\n]/g))
          pids.set(match[1]!, Number(match[2]));
        if (pids.size === 2) readyPids();
      });
      supervisor.stdin!.write(
        JSON.stringify({
          type: "input",
          data: `/bin/cat < '${hold.replaceAll("'", "'\\''")}' > /dev/null &\necho PTY_SHELL=$$\necho PTY_JOB=$!\n`,
        }) + "\n"
      );
      await deadline.wait(
        Promise.race([
          workloadReady,
          exited.then(() => {
            throw new Error("Supervisor exited before workload readiness");
          }),
        ])
      );
      const workloadPids = [...pids.values()];
      expect(new Set(workloadPids).size).toBe(2);
      expect(workloadPids.filter(isLive)).toEqual(workloadPids);
      observed = await observeNativeProcessExits(workloadPids, deadline.signal);
      if (reason === "channel EOF") supervisor.stdin!.end();
      else supervisor.kill("SIGKILL");
      await deadline.wait(exited);
      await deadline.wait(observed.exited);
      expect([...observed.observed].sort()).toEqual([...workloadPids].sort());
    } finally {
      deadline.close();
      try {
        await cleanupNativeFixture(
          () => {
            supervisor.stdin!.destroy();
            // The fixture shell restores the inherited capability that the
            // product's terminal environment deliberately strips.
            killOwnedProcesses(owned.marker);
          },
          exited.catch(() => {}),
          observed
        );
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  }
);
