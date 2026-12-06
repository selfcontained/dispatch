import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import { setRunnerEmbedding } from "../src/embedding.js";
import { installJsFixtureProcesses } from "./helpers/js-fixture-process.js";
import { inProcessEngineHost } from "./helpers/inprocess-engine-host.js";
import {
  mkdtemp,
  writeFile,
  mkdir,
  readFile,
  rm,
  symlink,
  realpath,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { EngineRunnerExecutor } from "../src/workload/agents/remote/engine-runner-executor.js";

let disposeProcesses: () => void;
beforeEach(() => {
  setRunnerEmbedding(EMBEDDING);
  disposeProcesses = installJsFixtureProcesses({
    spawn: (bin, _args, options) =>
      bin === "inprocess-engine-host"
        ? inProcessEngineHost(options.env ?? {})
        : undefined,
  });
});
afterEach(() => disposeProcesses());
describe("persistent workload engine port", () => {
  it("relays the request-id safety alarm to the supervisor log without forwarding private stderr", async () => {
    const home = await mkdtemp(
      path.join(os.tmpdir(), "dispatch-engine-alarm-")
    );
    const worker = path.join(home, "worker.mjs");
    await writeFile(
      worker,
      `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id } = JSON.parse(line);
  console.error('fixture private diagnostics');
  console.log(JSON.stringify({ id, error: { code: 'busy', message: 'Engine update host request-id safety ceiling reached.' } }));
});
`
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: { HOME: home, PATH: process.env.PATH },
      engines: {},
      hostCommand: [process.execPath, worker],
      wrap: (bin, args) => ({ bin, args }),
    });
    try {
      for (let i = 0; i < 2; i++) {
        await expect(
          executor.callHost("engine.update.spawn", {
            requestId: String(i),
            command: { executable: "fixture", args: [] },
            timeoutMs: 1000,
          })
        ).rejects.toMatchObject({ code: "busy" });
      }
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "Engine update host request-id safety ceiling reached; no request ids were evicted."
      );
    } finally {
      executor.close();
      log.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("retains plugin failure details and cache across request connections", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "dispatch-engine-host-"));
    const bin = path.join(home, "fixture-cli");
    const log = path.join(home, "calls");
    await writeFile(
      bin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(log)}, args + '\\n');
if (args === '--version') console.log('codex-cli 1.0.0');
else { console.error('fixture raw probe failure'); process.exitCode = 1; }
`,
      { mode: 0o755 }
    );
    const wrapped: string[] = [];
    const executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        CODEX_HOME: path.join(home, "codex"),
        CLAUDE_CONFIG_DIR: path.join(home, "claude"),
        SHELL: "/bin/sh",
      },
      engines: {
        codex: { bin },
        claude: { bin: path.join(home, "missing-claude") },
        opencode: { bin: path.join(home, "missing-opencode") },
      },
      hostCommand: ["inprocess-engine-host"],
      wrap: (bin, args) => {
        wrapped.push(bin);
        return { bin, args };
      },
    });
    try {
      const request = { engine: "codex", plugin: "dispatch@dispatch" };
      const first = await executor.callHost("engine.plugin.status", request);
      expect(first).toMatchObject({
        agentType: "codex",
        installed: false,
        updateAvailable: false,
        actions: ["install"],
      });
      expect(first.detectionError).toBeTruthy();
      expect(first.detectionError).not.toContain("fixture raw probe failure");
      expect(await executor.callHost("engine.plugin.status", request)).toEqual(
        first
      );
      expect(
        (await readFile(log, "utf8")).match(/plugin list --json/g)
      ).toHaveLength(1);
      await executor.callHost("engine.plugin.status", {
        ...request,
        refresh: true,
      });
      expect(
        (await readFile(log, "utf8")).match(/plugin list --json/g)
      ).toHaveLength(2);
      const failure = await executor.callHost("engine.plugin.apply", {
        ...request,
        action: "update",
        requestId: "fixture-plugin-update",
      });
      expect(failure.error).toBe("Failed to refresh the dispatch marketplace.");
      expect(failure.ranCommands).toEqual([
        "plugin marketplace upgrade dispatch --json",
      ]);
      expect(failure.probeFailed).toBe(true);
      expect(failure.detectionError).toEqual(first.detectionError);
      expect(wrapped).toContain("inprocess-engine-host");
    } finally {
      executor.close();
      await rm(home, { recursive: true, force: true });
    }
  });
  it("plans bundled Node preparation without installing anything during inspection", async () => {
    const home = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-engine-runtime-"))
    );
    const prefix = path.join(home, ".local");
    const commands: string[] = [];
    const executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      bundledRuntime: "/fixture/runtime",
      env: { HOME: home, PATH: process.env.PATH, SHELL: "/bin/sh" },
      engines: {
        codex: {
          bin: path.join(prefix, "bin/codex"),
          install: {
            executable: "npm",
            args: [
              "install",
              "--global",
              "--prefix",
              prefix,
              "@openai/codex@latest",
            ],
          },
        },
        claude: {
          bin: path.join(prefix, "bin/claude"),
          install: {
            executable: "/fixture/runtime",
            args: ["custom-update"],
            env: { BUN_BE_BUN: "1", BUN_INSTALL: prefix },
          },
        },
        opencode: { bin: path.join(home, "missing-opencode") },
      },
      hostCommand: ["inprocess-engine-host"],
      wrap: (bin, args) => {
        commands.push(bin);
        return bin === "inprocess-engine-host"
          ? { bin, args }
          : { bin: "/bin/false", args: [] };
      },
    });
    try {
      const plan = await executor.callHost("engine.update.inspect", {
        engine: "codex",
        action: "install",
      });
      expect(plan.run).toMatchObject({
        executable: "/fixture/runtime",
        env: { BUN_BE_BUN: "1", BUN_INSTALL: prefix },
        refresh: {
          executable: "/fixture/runtime",
          args: ["add", "--global", `node-linux-${process.arch}@22`],
        },
      });
      expect(commands).not.toContain("/fixture/runtime");
      const custom = await executor.callHost("engine.update.inspect", {
        engine: "claude",
        action: "install",
      });
      expect(custom.run).toMatchObject({
        executable: "/fixture/runtime",
        args: ["custom-update"],
      });
      expect(custom.run?.refresh).toBeUndefined();
    } finally {
      executor.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
