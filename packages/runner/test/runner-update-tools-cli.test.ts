import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  finishToolsCommand,
  migrationReporter,
  repairCurrentTools,
  repairLockArgs,
  runToolsStatus,
  toolsMigrationNotice,
  type ToolContext,
} from "../src/workload/agents/remote/update-tools-cli.js";
import {
  commandWrapper,
  installerScript,
} from "../src/generated/runtime-assets.js";
import { sha256File } from "../src/workload/agents/remote/update-verify.js";

async function fixtureFile(file: string, data: string, mode = 0o600) {
  await writeFile(file, data, { mode });
  await chmod(file, mode);
}

let root: string;
let context: ToolContext;
const build = { version: "2.0.0-beta.10", revision: "a".repeat(40) };
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "runner-first-hop-"));
  await chmod(root, 0o700);
  context = {
    uid: process.getuid!(),
    commandDirectory: path.join(root, "bin"),
    layout: {
      installed: path.join(root, "dispatch"),
      staging: path.join(root, "update"),
      state: path.join(root, "state"),
      config: path.join(root, "config"),
    },
    assets: { installer: installerScript, wrapper: commandWrapper },
  };
  for (const dir of [
    context.commandDirectory,
    context.layout.staging,
    context.layout.state,
  ]) {
    const mode = dir === context.commandDirectory ? 0o755 : 0o700;
    await mkdir(dir, { mode });
    await chmod(dir, mode);
  }
  await fixtureFile(context.layout.installed, "new confirmed binary", 0o755);
  await fixtureFile(
    path.join(root, "install-dispatch-runner.sh"),
    "old installer",
    0o755
  );
  await fixtureFile(path.join(root, "runner-cli"), "old wrapper", 0o755);
  await symlink(
    path.join(root, "runner-cli"),
    path.join(context.commandDirectory, "dispatch-runner")
  );
  await fixtureFile(
    path.join(context.layout.state, "confirmed.json"),
    JSON.stringify({
      ...build,
      sha256: await sha256File(context.layout.installed),
    })
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("logs the exact finishing command once for a first-hop runner without any health changes", async () => {
  const log = vi.fn();
  const report = migrationReporter(context, log);
  await report();
  await report();
  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(
    `Run "sudo ${context.layout.installed} runner repair" once to finish updating this runner's tools.`
  );
});

it("prints the same one-line command before status, then repairs solely from confirmed embedded bytes", async () => {
  const output: string[] = [];
  const run = vi.fn(async () => ({
    code: 0,
    stdout: "service active\n",
    stderr: "",
  }));
  await runToolsStatus(context, run, (text) => {
    output.push(text);
  });
  expect(output[0]).toBe(
    `Run "${finishToolsCommand(context)}" once to finish updating this runner's tools.\n`
  );
  expect(run).toHaveBeenCalledWith("/usr/bin/systemctl", [
    "status",
    "--no-pager",
    "dispatch-runner.service",
  ]);
  await repairCurrentTools(context, build);
  expect(await toolsMigrationNotice(context)).toBeUndefined();
  expect(
    await readFile(path.join(root, "install-dispatch-runner.sh"), "utf8")
  ).toBe(installerScript);
  expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
    commandWrapper
  );
  expect((await lstat(path.join(root, "runner-cli"))).mode & 0o777).toBe(0o755);
  expect(await readlink(path.join(context.commandDirectory, "dispatch"))).toBe(
    path.join(root, "runner-cli")
  );
  await expect(
    lstat(path.join(context.commandDirectory, "dispatch-runner"))
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(context.layout.installed, "utf8")).toBe(
    "new confirmed binary"
  );
  await repairCurrentTools(context, build);
  output.length = 0;
  await runToolsStatus(context, run, (text) => {
    output.push(text);
  });
  expect(output.join("")).toBe("service active\n");
});

it("takes both existing maintenance locks around the installed binary command", () => {
  expect(repairLockArgs(context.layout)).toEqual([
    "--nonblock",
    "--conflict-exit-code",
    "75",
    "--close",
    path.join(root, "install.lock"),
    "/usr/bin/flock",
    "--nonblock",
    "--conflict-exit-code",
    "75",
    "--close",
    path.join(context.layout.state, "stage.lock"),
    context.layout.installed,
    "runner-maintenance-repair",
  ]);
});

it.each(["trial", "fence"])(
  "refuses repair while the %s does not prove a completed update",
  async (condition) => {
    if (condition === "trial")
      await fixtureFile(
        path.join(context.layout.state, "trial.json"),
        JSON.stringify({ phase: "committing" })
      );
    if (condition === "fence")
      await fixtureFile(path.join(context.layout.state, "fence.json"), "{}");
    const reason =
      condition === "trial"
        ? "Recover the interrupted update before repairing tools"
        : condition === "fence"
          ? "Runner update fence is malformed"
          : "This binary has no matching confirmed update";
    await expect(repairCurrentTools(context, build)).rejects.toThrow(reason);
    expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
      "old wrapper"
    );
  }
);

it("preserves an unrelated current command instead of overwriting it", async () => {
  await fixtureFile(
    path.join(context.commandDirectory, "dispatch"),
    "unrelated"
  );
  await expect(repairCurrentTools(context, build)).rejects.toThrow(
    "Another command occupies"
  );
  expect(
    await readFile(path.join(context.commandDirectory, "dispatch"), "utf8")
  ).toBe("unrelated");
  expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
    "old wrapper"
  );
});

it("reports a new wrapper paired with an old installer and ignores unrelated legacy commands after repair", async () => {
  await fixtureFile(path.join(root, "runner-cli"), commandWrapper, 0o755);
  await expect(toolsMigrationNotice(context)).resolves.toContain(
    "runner repair"
  );
  await repairCurrentTools(context, build);
  await fixtureFile(
    path.join(context.commandDirectory, "dispatch-runner"),
    "unrelated legacy command"
  );
  expect(await toolsMigrationNotice(context)).toBeUndefined();
});

it("manual installs need no confirmed update record and current tools repair is a no-op", async () => {
  await rm(path.join(context.layout.state, "confirmed.json"));
  await fixtureFile(
    path.join(root, "install-dispatch-runner.sh"),
    installerScript,
    0o755
  );
  await fixtureFile(path.join(root, "runner-cli"), commandWrapper, 0o755);
  await rm(path.join(context.commandDirectory, "dispatch-runner"));
  await symlink(
    path.join(root, "runner-cli"),
    path.join(context.commandDirectory, "dispatch")
  );
  expect(await toolsMigrationNotice(context)).toBeUndefined();
  expect(await repairCurrentTools(context, build)).toBe(false);
});

it("repairs old-helper tools without a confirmed record and clears the notice", async () => {
  await rm(path.join(context.layout.state, "confirmed.json"));
  expect(await toolsMigrationNotice(context)).toContain("runner repair");
  expect(await repairCurrentTools(context, build)).toBe(true);
  expect(await toolsMigrationNotice(context)).toBeUndefined();
  expect(await repairCurrentTools(context, build)).toBe(false);
});
