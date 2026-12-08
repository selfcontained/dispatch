import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

async function fixtureFile(file: string, data: string, mode = 0o600) {
  await writeFile(file, data, { mode });
  await chmod(file, mode);
}

it.skipIf(process.platform !== "linux")(
  "an unchanged old wrapper prints and runs the one-time repair, then the new status command is clean",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "old-runner-wrapper-"));
    try {
      await chmod(root, 0o700);
      for (const name of ["bin", "update", "state"]) {
        const mode = name === "bin" ? 0o755 : 0o700;
        await mkdir(path.join(root, name), { mode });
        await chmod(path.join(root, name), mode);
      }
      await fixtureFile(path.join(root, "install.lock"), "");
      await fixtureFile(path.join(root, "state", "stage.lock"), "");
      const bun =
        process.env.BUN_BINARY ??
        execFileSync("which", ["bun"], { encoding: "utf8" }).trim();
      const fixture = fileURLToPath(
        new URL("./fixtures/maintenance-cli-entry.ts", import.meta.url)
      );
      const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
      const executable = path.join(root, "dispatch");
      const shim = `#!/bin/sh\nexec ${quote(bun)} ${quote(fixture)} "$@"\n`;
      await fixtureFile(executable, shim, 0o755);
      // The old wrapper passes every non-connect invocation to the installed binary.
      await fixtureFile(
        path.join(root, "runner-cli"),
        '#!/usr/bin/env bash\nset -euo pipefail\nruntime=$(dirname "$(readlink -f "$0")")\nexec "$runtime/dispatch" "$@"\n',
        0o755
      );
      await fixtureFile(
        path.join(root, "install-dispatch-runner.sh"),
        "old installer\n",
        0o755
      );
      const old = path.join(root, "bin", "dispatch-runner");
      await symlink(path.join(root, "runner-cli"), old);
      await fixtureFile(
        path.join(root, "state", "confirmed.json"),
        JSON.stringify({
          version: "2.0.0-beta.10",
          revision: "a".repeat(40),
          sha256: createHash("sha256").update(shim).digest("hex"),
        })
      );
      const run = (file: string, args: string[]) =>
        promisify(execFile)(file, args, {
          env: { ...process.env, HOME: root, TOOL_FIXTURE_ROOT: root },
          timeout: 20_000,
        });
      const notice = `Run "sudo ${executable} runner repair" once to finish updating this runner's tools.`;
      expect((await run(old, [])).stdout.trim()).toBe(notice);
      expect((await run(old, ["status"])).stdout.split("\n")[0]).toBe(notice);
      expect((await run(old, ["runner", "status"])).stdout.split("\n")[0]).toBe(
        notice
      );
      expect((await run(executable, ["runner", "repair"])).stdout).toContain(
        "Runner tools updated."
      );
      const current = path.join(root, "bin", "dispatch");
      expect((await run(current, ["runner", "status"])).stdout).toBe(
        "fixture service active\n"
      );
      expect(await readFile(executable, "utf8")).toBe(shim);
      await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
