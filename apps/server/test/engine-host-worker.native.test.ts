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
import { describe, expect, it, vi } from "vitest";
import {
  EngineUpdateOperations,
  engineUpdatePort,
  type EngineOperationStore,
} from "../src/agents/engine-update-operations.js";
import { startPublicRunner } from "./helpers/public-runner.js";
import { localLaunchSettings } from "../src/agents/acp/launch-env.js";
import { nativeDeadline } from "./helpers/native-process-exits.js";

describe("app engine updates over the public runner host", () => {
  it("detects and updates only a fixture npm installation without configured commands", async () => {
    const home = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-engine-detected-"))
    );
    const prefix = path.join(home, "prefix");
    const version = path.join(home, "version");
    const file = async (name: string, content: string) => {
      const target = path.join(prefix, name);
      // Main rejects group-writable package prefixes. Keep this fixture
      // user-owned independently of the test host's umask.
      await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      await writeFile(target, content, { mode: 0o755 });
      return target;
    };
    await writeFile(version, "1.0.0");
    const real = await file(
      "lib/node_modules/@openai/codex/bin/codex.js",
      `#!/usr/bin/env node
console.log('codex-cli '+require('node:fs').readFileSync(${JSON.stringify(version)},'utf8'));
`
    );
    await file(
      "lib/node_modules/@openai/codex/package.json",
      JSON.stringify({ name: "@openai/codex", bin: { codex: "bin/codex.js" } })
    );
    const npm = await file(
      "lib/node_modules/npm/bin/npm-cli.js",
      `require('node:fs').writeFileSync(${JSON.stringify(version)},'2.0.0'); console.log('fixture npm updated');`
    );
    await file(
      "lib/node_modules/npm/package.json",
      JSON.stringify({ name: "npm" })
    );
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    await file("bin/node", `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`);
    const bin = path.join(prefix, "bin/codex");
    await symlink(real, bin);
    await symlink(npm, path.join(prefix, "bin/npm"));
    const runner = await startPublicRunner({
      env: {
        HOME: home,
        PATH: process.env.PATH!,
        CODEX_HOME: path.join(home, "codex"),
        CLAUDE_CONFIG_DIR: path.join(home, "claude"),
        SHELL: "/bin/sh",
      },
      launchEnvironment: JSON.stringify(
        localLaunchSettings({
          filesRoot: home,
          dispatchBinDir: home,
          tls: undefined,
          acpAdapter: undefined,
          codexBin: bin,
          claudeBin: path.join(home, "missing-claude"),
          opencodeBin: path.join(home, "missing-opencode"),
          antigravityBin: path.join(home, "missing-agy"),
        })
      ),
    });
    try {
      const plan = await runner.engines.call("engine.update.inspect", {
        engine: "codex",
      });
      expect(plan).toMatchObject({
        source: "npm",
        canUpdate: true,
        probePath: bin,
        packageChannel: "@openai/codex",
      });
      expect(
        (
          await runner.engines.call("engine.list", {
            refresh: false,
            include: ["actions"],
          })
        ).entries.find((entry) => entry.id === "codex")?.actions
      ).toContain("update");
      const manual = await runner.engines.call("engine.update.inspect", {
        engine: "codex",
        action: "install",
      });
      expect(manual.canUpdate).toBe(true);
      expect(manual.run).toMatchObject({
        executable: "npm",
        args: ["install", "--global", "@openai/codex@latest"],
      });
      let records = {};
      let queue = Promise.resolve();
      const store: EngineOperationStore = {
        exclusive(work) {
          const result = queue.then(async () => {
            const next = structuredClone(records);
            const value = await work(next);
            records = next;
            return value;
          });
          queue = result.then(
            () => {},
            () => {}
          );
          return result;
        },
      };
      const calls = runner.engines;
      const manager = new EngineUpdateOperations(
        store,
        engineUpdatePort(calls)
      );
      const executions = vi.spyOn(
        manager as unknown as { execute(...args: unknown[]): Promise<void> },
        "execute"
      );
      const deadline = nativeDeadline();
      try {
        await manager.start("codex", {});
        await deadline.wait(executions.mock.results[0].value);
        expect((await manager.read()).codex).toMatchObject({
          status: "succeeded",
          retryBlocked: false,
          message: "Update completed. Verified installed version 2.0.0.",
        });
      } finally {
        deadline.close();
      }
      expect(await readFile(version, "utf8")).toBe("2.0.0");
      expect((await manager.read()).codex?.output).toContain(
        "fixture npm updated"
      );
    } finally {
      await runner.stop();
      await rm(home, { recursive: true, force: true });
    }
  });
});
