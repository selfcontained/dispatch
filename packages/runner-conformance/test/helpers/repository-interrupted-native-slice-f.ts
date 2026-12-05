import {
  applied,
  sessionFromWire,
  displayPath,
} from "@dispatch/runner-protocol/contract";
import {
  createRepositorySource,
  publishRepository,
} from "./real-repository-slice-f.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";

import { startTestLocalRunner } from "./local-runner-child.js";
import { runCommand } from "../../../runner/src/workload/shared/lib/run-command.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;

export async function nativeInterruptedFixture(
  options: { interrupt?: boolean; existingBranch?: boolean; pool?: Pool } = {}
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "local-repo-interrupted-"))
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const { source, remote, hosts, hookLog } = await createRepositorySource(root);
  const installStarted = path.join(root, "install-started");
  const allowInstall = path.join(root, "allow-install");
  const installLog = path.join(root, "install-log");
  const bin = path.join(root, "bin");
  if (options.interrupt) {
    await mkdir(bin);
    await writeFile(
      path.join(source, "package.json"),
      '{"name":"partial","private":true}'
    );
    await writeFile(path.join(source, "pnpm-lock.yaml"), "");
    await writeFile(path.join(source, ".gitignore"), "installed\n");
    await writeFile(
      path.join(bin, "pnpm"),
      `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(installLog)}, 'install\\n');
fs.writeFileSync(${JSON.stringify(installStarted)}, JSON.stringify({ pid: process.pid, path: process.cwd() }));
const finish = () => fs.writeFileSync('installed', 'yes');
if (fs.existsSync(${JSON.stringify(allowInstall)})) finish();
else {
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(allowInstall)})) { clearInterval(timer); finish(); }
  }, 20);
}
`,
      { mode: 0o700 }
    );
  }
  const { repository, config } = await publishRepository(root, source, remote);
  const child = startTestLocalRunner(hosts, {
    env: {
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: bin + path.delimiter + process.env.PATH,
    },
  });
  cleanups.push(() => child.stop());
  await child.ready();
  const session = sessionFromWire("agt_archive_repository");
  const branch = options.existingBranch ? "main" : "feature/archive";
  const abort = new AbortController();
  const preparation = child.session
    .call(
      "workspace.prepare",
      {
        session,
        source: {
          repository,
          checkout: options.existingBranch
            ? { kind: "branch", branch }
            : { kind: "new", branch },
        },
        copyIgnored: [],
        installDependencies: Boolean(options.interrupt),
      },
      { signal: abort.signal }
    )
    .then(applied);
  let checkout: string;
  if (options.interrupt) {
    const result = preparation.catch((error: unknown) => error);
    await expect
      .poll(() => existsSync(installStarted), { timeout: 10_000 })
      .toBe(true);
    const installing = JSON.parse(await readFile(installStarted, "utf8"));
    checkout = installing.path;
    abort.abort();
    process.kill(child.current()!.pid, "SIGKILL");
    // This test owns the package-manager pid too; do not orphan it when the
    // parent is killed (launchd handles its service process group in production).
    process.kill(installing.pid, "SIGKILL");
    await result;
    await child.ready(1);
  } else {
    checkout = displayPath((await preparation).path);
  }
  const receipt = JSON.parse(
    await readFile(
      path.join(hosts, String(session), "workspace-preparation"),
      "utf8"
    )
  );
  return {
    root,
    hosts,
    hookLog,
    child,
    session,
    checkout,
    clone: receipt.source as string,
    branch,
    allowInstall,
    installLog,
  };
}
