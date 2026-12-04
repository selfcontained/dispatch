import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { engineHandlers } from "../../../packages/runner/src/core/engines.js";
import { enrolledEngineCalls } from "../../../packages/runner/src/workload/agents/remote/machine-operations.js";
import {
  EngineRunnerExecutor,
  localEngineWorkload,
} from "../../../packages/runner/src/workload/agents/remote/engine-runner-executor.js";
import {
  EngineUpdateOperations,
  engineUpdatePort,
  type EngineOperationStore,
} from "../src/agents/engine-update-operations.js";
import type { EngineCalls } from "../../../packages/runner-host/src/runners/local.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it.each(["local", "enrolled"] as const)(
  "a %s runner install under a Linux-style umask remains updatable",
  async (assembly) => {
    const home = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-agy-managed-"))
    );
    const bin = path.join(home, ".local/bin/agy");
    const version = path.join(home, "version");
    const installer = path.join(home, "installer.cjs");
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    // A fake of Google's cp + chmod +x installation with umask 0002: both
    // directories and executable can be group-writable. No download or auth.
    const cli = `#!/bin/sh\ncase "$1" in\n--version) cat ${quote(version)};;\nupdate) printf '1.5.23' > ${quote(version)};;\n*) exit 1;;\nesac\n`;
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
      hostCommand: [
        "bun",
        "--no-env-file",
        fileURLToPath(new URL("../src/main.ts", import.meta.url)),
        "runner-engine-host",
      ],
      wrap: (bin, args) => ({ bin, args }),
    });
    const handlers =
      assembly === "local"
        ? engineHandlers({ engines: local } as never)
        : enrolledEngineCalls(remote);
    const calls = {
      call: async (op, input) => handlers[op]!(input as never, {} as never),
    } as EngineCalls;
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
    const updates = new EngineUpdateOperations(store, engineUpdatePort(calls));
    try {
      const before = await calls.call("engine.list", {
        refresh: true,
        include: ["version", "actions"],
      });
      expect(
        before.entries.find((row) => row.id === "antigravity")?.actions
      ).toContain("install");
      await updates.start("antigravity", {}, "install");
      await vi.waitFor(
        async () =>
          expect((await updates.read()).antigravity?.status).toBe("succeeded"),
        { timeout: 10_000 }
      );
      const installed = (
        await calls.call("engine.list", {
          refresh: true,
          include: ["version", "actions"],
        })
      ).entries.find((row) => row.id === "antigravity")!;
      expect(installed).toMatchObject({ installed: true, version: "1.5.22" });
      expect(installed.actions).toContain("update");
      expect(installed.unsupported?.update).toBeUndefined();
      await updates.start("antigravity", {});
      await vi.waitFor(
        async () =>
          expect((await updates.read()).antigravity).toMatchObject({
            status: "succeeded",
            message: "Update completed. Verified installed version 1.5.23.",
          }),
        { timeout: 10_000 }
      );
      // Neither an unsafe world-writable directory nor a package-manager symlink
      // becomes manageable merely because an earlier install succeeded.
      await chmod(path.join(home, ".local/bin"), 0o777);
      expect(
        (await calls.call("engine.update.inspect", { engine: "antigravity" }))
          .canUpdate
      ).toBe(false);
    } finally {
      remote.close();
      local.close();
      await rm(home, { recursive: true, force: true });
    }
  }
);
