// Isolated executable fixture for the old wrapper ABI. Never part of a build.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  commandWrapper,
  installerScript,
} from "../../src/generated/runtime-assets.js";
import {
  repairCurrentTools,
  repairLockArgs,
  runToolsStatus,
  toolsMigrationNotice,
  type ToolContext,
} from "../../src/workload/agents/remote/update-tools-cli.js";
const root = process.env.TOOL_FIXTURE_ROOT!;
if (!root) throw new Error("Missing isolated fixture root");
const context: ToolContext = {
  uid: process.getuid!(),
  commandDirectory: path.join(root, "bin"),
  layout: {
    installed: path.join(root, "dispatch"),
    config: path.join(root, "config"),
    staging: path.join(root, "update"),
    state: path.join(root, "state"),
  },
  assets: { installer: installerScript, wrapper: commandWrapper },
};
const argv = process.argv.slice(2);
if (argv[0] === "runner-maintenance-repair") {
  await repairCurrentTools(context, {
    version: "2.0.0-beta.10",
    revision: "a".repeat(40),
  });
  process.stdout.write("Runner tools updated.\n");
} else if (argv[0] === "runner" && argv[1] === "repair") {
  const result = await promisify(execFile)(
    "/usr/bin/flock",
    repairLockArgs(context.layout),
    { env: process.env }
  );
  process.stdout.write(result.stdout);
} else if (
  argv[0] === "status" ||
  (argv[0] === "runner" && argv[1] === "status")
) {
  process.exitCode = await runToolsStatus(context, async () => ({
    code: 0,
    stdout: "fixture service active\n",
    stderr: "",
  }));
} else {
  const notice = await toolsMigrationNotice(context);
  if (notice) process.stdout.write(notice + "\n");
}
