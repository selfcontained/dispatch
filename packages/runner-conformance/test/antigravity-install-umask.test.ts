import { installJsFixtureProcesses } from "../../runner/test/helpers/js-fixture-process.js";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { engineHandlers } from "../../runner/src/core/engines.js";
import { enrolledEngineCalls } from "../../runner/src/workload/agents/remote/machine-operations.js";
import {
  EngineRunnerExecutor,
  localEngineWorkload,
} from "../../runner/src/workload/agents/remote/engine-runner-executor.js";
import { applied } from "@dispatch/runner-protocol/contract";
import { randomUUID } from "node:crypto";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it.each(["local", "enrolled"] as const)(
  "a %s runner install under a Linux-style umask remains updatable",
  async (assembly) => {
    const disposeProcesses = installJsFixtureProcesses();
    const home = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-agy-managed-"))
    );
    const bin = path.join(home, ".local/bin/agy");
    const version = path.join(home, "version");
    const installer = path.join(home, "installer.cjs");
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    // A fake of Google's cp + chmod +x installation with umask 0002: both
    // directories and executable can be group-writable. No download or auth.
    const cli = `#!/usr/bin/env node\nconst fs=require('node:fs');if(process.argv[2] === '--version')console.log(fs.readFileSync(${JSON.stringify(version)},'utf8'));else if(process.argv[2] === 'update')fs.writeFileSync(${JSON.stringify(version)},'1.5.23');else process.exit(1);\n`;

    await writeFile(
      installer,
      `const fs = require('node:fs');\nconst path = require('node:path');\nconst home = ${JSON.stringify(home)};\nfs.mkdirSync(path.join(home, '.local/bin'), {recursive:true});\nfor (const dir of [home, path.join(home, '.local'), path.join(home, '.local/bin')]) fs.chmodSync(dir, 0o775);\nfs.writeFileSync(${JSON.stringify(bin)}, ${JSON.stringify(cli)});\nfs.chmodSync(${JSON.stringify(bin)}, 0o775);\nfs.writeFileSync(${JSON.stringify(version)}, '1.5.22');\n`
    );
    const install = { executable: process.execPath, args: [installer] };
    const bins = {
      antigravity: bin,
      claude: path.join(home, "missing-claude"),
      codex: path.join(home, "missing-codex"),
      opencode: path.join(home, "missing-opencode"),
    };
    const env = { HOME: home, PATH: process.env.PATH, SHELL: "/bin/sh" };
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ version: "1.5.23" })))
    );
    const local = localEngineWorkload(bins, {
      env,
      installs: { antigravity: install },
    });
    const remote = new EngineRunnerExecutor({
      uid: process.getuid!(),
      gid: process.getgid!(),
      env,
      engines: Object.fromEntries(
        Object.entries(bins).map(([id, bin]) => [
          id,
          { bin, ...(id === "antigravity" ? { install } : {}) },
        ])
      ),
      hostCall: async (op, request) => {
        const calls = engineHandlers({ engines: local } as never);
        return calls[op]!(request as never, {
          emit() {},
          receiveBlob: async () => {
            throw new Error("No blobs expected");
          },
        }) as never;
      },
      hostCommand: [
        "bun",
        "--no-env-file",
        fileURLToPath(
          new URL("./fixtures/public-runner-entry.ts", import.meta.url)
        ),
        "runner-engine-host",
      ],
      wrap: (bin, args) => ({ bin, args }),
    });
    const handlers =
      assembly === "local"
        ? engineHandlers({ engines: local } as never)
        : enrolledEngineCalls(remote);
    const calls = {
      call: async (op: string, input: unknown): Promise<any> =>
        handlers[op as keyof typeof handlers]!(input as never, {} as never),
    };
    const { fileUpdateRuntime } =
      await import("../../runner/src/workload/agents/engine-update-operations.js");
    const runtime = fileUpdateRuntime(path.join(home, "updates"));
    runtime.identity = async () => "fixture-identity";
    await local.initializeUpdates(path.join(home, "updates"), runtime);
    const update = async (action: "install" | "update") => {
      const operation = await calls.call(
        action === "install" ? "engine.install" : "engine.update",
        { engine: "antigravity", requestId: randomUUID() }
      );
      await vi.waitFor(
        async () =>
          expect((await calls.call("engine.operation", operation)).status).toBe(
            "succeeded"
          ),
        { timeout: 10000 }
      );
    };
    try {
      const before = await calls.call("engine.list", {
        refresh: true,
        include: ["version", "actions"],
      });
      expect(
        before.entries.find((row: { id: string }) => row.id === "antigravity")
          ?.actions
      ).toContain("install");
      await update("install");
      const installed = (
        await calls.call("engine.list", {
          refresh: true,
          include: ["version", "actions"],
        })
      ).entries.find((row: { id: string }) => row.id === "antigravity")!;
      expect(installed).toMatchObject({ installed: true, version: "1.5.22" });
      expect(installed.actions).toContain("update");
      expect(installed.unsupported?.update).toBeUndefined();
      await update("update");
      expect(
        (await calls.call("engine.status", {})).engines.find(
          (row: any) => row.id === "antigravity"
        ).version
      ).toBe("1.5.23");
      // Neither an unsafe world-writable directory nor a package-manager symlink
      // becomes manageable merely because an earlier install succeeded.
      await chmod(path.join(home, ".local/bin"), 0o777);
      expect(
        (await calls.call("engine.status", {})).engines.find(
          (row: any) => row.id === "antigravity"
        ).update.canUpdate
      ).toBe(false);
    } finally {
      remote.close();
      disposeProcesses();
      local.close();
      await rm(home, { recursive: true, force: true });
    }
  }
);
