import { execFile } from "node:child_process";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LINUX, RUNNER_COMMAND } from "@dispatch/runner-protocol/distribution";
import type { BuildIdentity } from "@dispatch/runner-protocol/build-identity";
import {
  commandWrapper,
  installerScript,
} from "../../../generated/runtime-assets.js";
import {
  maintenanceTransaction,
  type MaintenanceAssets,
} from "./update-tools.js";
import { fileFenceStore } from "./update-fence-store.js";
import {
  RUNNER_UPDATE_LAYOUT,
  sha256File,
  trusted,
  type RunnerUpdateLayout,
} from "./update-verify.js";

export type ToolContext = {
  layout: RunnerUpdateLayout;
  uid: number;
  commandDirectory: string;
  assets: MaintenanceAssets;
};
const defaults: ToolContext = {
  layout: RUNNER_UPDATE_LAYOUT,
  uid: 0,
  commandDirectory: LINUX.commandDirectory,
  assets: { installer: installerScript, wrapper: commandWrapper },
};
export function finishToolsCommand(context: ToolContext = defaults) {
  const executable = context.layout.installed;
  const quoted = /^[A-Za-z0-9_./-]+$/.test(executable)
    ? executable
    : `'${executable.replace(/'/g, "'\\''")}'`;
  return `sudo ${quoted} runner repair`;
}

/** Public metadata only: no enrollment keys or health/protocol fields. */
export async function toolsMigrationNotice(
  context: ToolContext = defaults
): Promise<string | undefined> {
  const runtime = path.dirname(context.layout.installed);
  try {
    await trusted(runtime, "directory", context.uid, false);
    for (const [name, expected] of [
      [LINUX.installerScript, context.assets.installer],
      [LINUX.commandWrapper, context.assets.wrapper],
    ]) {
      const file = path.join(runtime, name!);
      const stat = await trusted(file, "file", context.uid, false);
      if (stat.size > 256 * 1024 || (await readFile(file, "utf8")) !== expected)
        throw new Error("Old tools");
    }
    const expected = path.join(runtime, LINUX.commandWrapper);
    const command = path.join(context.commandDirectory, RUNNER_COMMAND);
    const stat = await lstat(command);
    if (
      !stat.isSymbolicLink() ||
      stat.uid !== context.uid ||
      (await readlink(command)) !== expected
    )
      throw new Error("Command not migrated");
    const legacy = path.join(context.commandDirectory, LINUX.legacyCommand);
    const old = await lstat(legacy).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (
      old?.isSymbolicLink() &&
      old.uid === context.uid &&
      (await readlink(legacy)) === expected
    )
      throw new Error("Old command");
    return;
  } catch {
    return `Run "${finishToolsCommand(context)}" once to finish updating this runner's tools.`;
  }
}

export function migrationReporter(
  context: ToolContext,
  log: (line: string) => void
) {
  let reported = false;
  return async () => {
    if (reported) return;
    const notice = await toolsMigrationNotice(context);
    if (notice && !reported) {
      reported = true;
      log(notice);
    }
  };
}
async function managedBinary() {
  if (
    process.platform !== "linux" ||
    (await realpath(process.execPath)) !== defaults.layout.installed
  )
    return false;
  try {
    await trusted(defaults.layout.installed, "file", 0, false);
    await trusted(
      path.join(LINUX.installDir, "managed-install"),
      "file",
      0,
      false
    );
    return true;
  } catch {
    return false;
  }
}
const report = migrationReporter(defaults, (line) =>
  process.stderr.write(line + "\n")
);
export async function reportStartupToolMigration() {
  if (await managedBinary()) await report();
}
export async function reportLegacyToolMigration() {
  if (!(await managedBinary())) return false;
  const notice = await toolsMigrationNotice();
  if (!notice) return false;
  process.stdout.write(notice + "\n");
  return true;
}

async function privateRecord(context: ToolContext, name: string) {
  const file = path.join(context.layout.state, name);
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  await trusted(file, "file", context.uid, true);
  if (stat.size > 512 * 1024) throw new Error("Oversized update record");
  return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
}

/** The CLI invokes this only under both existing maintenance locks. No downloads. */
export async function repairCurrentTools(
  context: ToolContext,
  build: BuildIdentity
) {
  const { layout, uid } = context;
  for (const directory of [layout.state, layout.staging])
    await trusted(directory, "directory", uid, true);
  await trusted(layout.installed, "file", uid, false);
  if (await fileFenceStore(layout.state, uid).read())
    throw new Error("An update is active. Let it finish, then retry");
  const trial = await privateRecord(context, "trial.json");
  if (
    trial &&
    !["confirmed", "rolled_back", "deferred"].includes(String(trial.phase))
  )
    throw new Error("Recover the interrupted update before repairing tools");
  const sha256 = await sha256File(layout.installed);
  const confirmed = await privateRecord(context, "confirmed.json");
  if (
    !confirmed ||
    confirmed.sha256 !== sha256 ||
    confirmed.version !== build.version ||
    confirmed.revision !== build.revision
  )
    throw new Error(
      "This binary has no matching confirmed update. Use the manual install command from Settings"
    );
  const tx = maintenanceTransaction({
    runtime: path.dirname(layout.installed),
    staging: layout.staging,
    uid,
    commandDirectory: context.commandDirectory,
    readAssets: async () => context.assets,
  });
  let prepared = false;
  try {
    await tx.prepare(layout.installed, sha256);
    prepared = true;
    await tx.activate(sha256);
    await tx.cleanup();
  } catch (error) {
    if (prepared) {
      await tx.restore(sha256);
      await tx.cleanup();
    }
    throw error;
  }
}

type Result = { code: number; stdout: string; stderr: string };
async function execute(file: string, args: string[]): Promise<Result> {
  try {
    const result = await promisify(execFile)(file, args, {
      env: { HOME: "/root", PATH: "/usr/bin:/bin" },
      maxBuffer: 512 * 1024,
    });
    return { code: 0, ...result };
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (!Number.isInteger(result.code)) throw error;
    return {
      code: result.code!,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }
}
export function repairLockArgs(layout: RunnerUpdateLayout) {
  return [
    "--nonblock",
    "--conflict-exit-code",
    "75",
    "--close",
    path.join(path.dirname(layout.installed), "install.lock"),
    "/usr/bin/flock",
    "--nonblock",
    "--conflict-exit-code",
    "75",
    "--close",
    path.join(layout.state, "stage.lock"),
    layout.installed,
    "runner-maintenance-repair",
  ];
}
export async function runToolsStatus(
  context: ToolContext,
  run = execute,
  print: (line: string) => void = (line) => {
    process.stdout.write(line);
  }
) {
  const notice = await toolsMigrationNotice(context);
  if (notice) print(notice + "\n");
  const result = await run("/usr/bin/systemctl", [
    "status",
    "--no-pager",
    LINUX.service,
  ]);
  print(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.code;
}
export async function runMaintenanceCli(
  action: "status" | "repair" | "repair-locked",
  build: BuildIdentity
) {
  try {
    if (!(await managedBinary()))
      throw new Error("Run this command on the managed Linux runner");
    if (action === "status") {
      process.exitCode = await runToolsStatus(defaults);
      return;
    }
    if (process.getuid?.() !== 0) throw new Error("Run this command with sudo");
    if (action === "repair-locked") {
      await repairCurrentTools(defaults, build);
      process.stdout.write(
        `Runner tools updated. Next: ${RUNNER_COMMAND} runner status\n`
      );
      return;
    }
    process.stdout.write("Updating runner tools…\n");
    const result = await execute(
      "/usr/bin/flock",
      repairLockArgs(defaults.layout)
    );
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.code === 75)
      throw new Error(
        "Another runner update is active. Let it finish, then retry"
      );
    process.exitCode = result.code;
  } catch (error) {
    process.stderr.write(
      `Runner tools ${action === "status" ? "status" : "repair"} failed: ${error instanceof Error ? error.message : String(error)}\nNext: ${finishToolsCommand()}\n`
    );
    process.exitCode = 1;
  }
}
