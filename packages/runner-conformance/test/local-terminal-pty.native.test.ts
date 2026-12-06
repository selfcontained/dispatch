import { createReadStream } from "node:fs";
import { once } from "node:events";
import { EventEmitter } from "node:events";
import {
  applied,
  pathFromWire,
  runnerIdFromWire,
} from "@dispatch/runner-protocol/contract";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchRunner } from "../../runner-client/src/launcher/index.js";
import { LocalRunnerSession } from "../../runner-client/src/session/local-runner.js";

const embeddedBuild = { version: "1.0.0-fixture", revision: "a".repeat(40) };
import { terminalBackendFor } from "../../runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../runner-host/src/runners/placement.js";

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "runs a real terminal with resize and reaps its shell and job on lifeline EOF",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "local-terminal-pty-"));
    const entry = fileURLToPath(
      new URL(
        "../../runner/test/fixtures/runner-program-entry.ts",
        import.meta.url
      )
    );
    const { version, revision } = embeddedBuild;
    const build = { version, ...(revision && { revision }) };
    const state = join(root, "state");
    const workspace = join(root, "workspace");
    const runner = new LocalRunnerSession({
      description: {
        runnerId: runnerIdFromWire("local"),
        displayName: "Local",
        build,
        protocol: 1,
        engines: [],
        capabilities: {},
      },
    });
    const isLive = (pid: number) => {
      try {
        return !execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        })
          .trim()
          .startsWith("Z");
      } catch {
        return false;
      }
    };
    const pids = new Set<number>();
    const changed = new EventEmitter();
    const until = (check: () => boolean) =>
      new Promise<void>((resolve) => {
        function notify() {
          if (check()) {
            changed.off("change", notify);
            resolve();
          }
        }
        changed.on("change", notify);
        notify();
      });
    let child: Awaited<ReturnType<typeof launchRunner>> | undefined;
    try {
      await mkdir(workspace);
      for (const profile of [".zshrc", ".bash_profile", ".profile"]) {
        await writeFile(join(root, profile), "printf '\\nT21_READY\\n'\n");
      }
      child = await launchRunner({
        command: [
          process.env.BUN_BINARY ?? "bun",
          "--no-env-file",
          entry,
          "local-runner",
        ],
        env: {
          PATH: process.env.PATH,
          HOME: root,
          SHELL: userInfo().shell ?? "/bin/sh",
          USER: userInfo().username,
          TMPDIR: process.env.TMPDIR,
          DISPATCH_STATE_DIR: state,
        },
        start: {
          build,
          roots: { state, files: root },
          config: { runnerId: "local", displayName: "Local", engines: [] },
        },
      });
      runner.setEndpoint(child.ready);
      await runner.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      await child.importBindings(
        [
          {
            session: "agent",
            path: state,
            currentPath: workspace,
            worktree: null,
          },
        ],
        5000
      );
      const backend = terminalBackendFor(
        { child: () => runner },
        {
          id: "agent",
          cwd: state,
          worktreePath: null,
          workspacePath: workspace,
          placement: controllerPlacement(),
        }
      );
      const open = async () => {
        let output = "";
        const terminal = await backend(
          (data) => {
            output += Buffer.from(data).toString();
            for (const match of output.matchAll(
              /PTY_(?:SHELL|JOB)=(\d+)[\r\n]/g
            ))
              pids.add(Number(match[1]));
            changed.emit("change");
          },
          () => {
            throw new Error("Unexpected full input buffer");
          }
        );
        expect(terminal.cwd).toBe(await realpath(workspace));
        const readOutput = () => output;
        await until(() => readOutput().includes("T21_READY"));
        return { terminal, output: readOutput };
      };

      const terminal = await open();
      terminal.terminal.terminal.resize(91, 37);
      terminal.terminal.terminal.write("stty size\n");
      await until(() => /37 91[\r\n]/.test(terminal.output()));
      terminal.terminal.terminal.write(
        "sleep 300 &\necho PTY_SHELL=$$\necho PTY_JOB=$!\n"
      );
      await until(() => pids.size === 2);
      expect([...pids].every(isLive)).toBe(true);
      expect(await child.close(3000)).toEqual({ code: 0, signal: null });
      await expect(terminal.terminal.exited).resolves.toBeNull();
      expect([...pids].filter(isLive)).toEqual([]);
      expect(isLive(child.pid)).toBe(false);
    } finally {
      runner.close();
      await child?.close(3000);
      for (const pid of pids) if (isLive(pid)) process.kill(pid, "SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  }
);
