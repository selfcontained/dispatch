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
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { maintenanceTransaction } from "../src/workload/agents/remote/update-tools.js";
import { sha256File } from "../src/workload/agents/remote/update-verify.js";
import {
  installerScript,
  commandWrapper,
} from "../src/generated/runtime-assets.js";

async function fixtureFile(file: string, data: string, mode = 0o600) {
  await writeFile(file, data, { mode });
  await chmod(file, mode);
}

let root: string;
let staging: string;
let commands: string;
let candidate: string;
const target = {
  installer: "#!/usr/bin/env bash\n# new installer\n",
  wrapper: "#!/usr/bin/env bash\n# new wrapper\n",
};
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "runner-tools-"));
  await chmod(root, 0o700);
  staging = path.join(root, "update");
  commands = path.join(root, "bin");
  for (const directory of [staging, commands]) {
    await mkdir(directory, { mode: 0o700 });
    await chmod(directory, 0o700);
  }
  await fixtureFile(path.join(root, "dispatch"), "old runner", 0o755);
  await fixtureFile(path.join(root, "runner-cli"), "old wrapper", 0o750);
  await fixtureFile(
    path.join(root, "install-dispatch-runner.sh"),
    "old installer",
    0o755
  );
  await symlink(
    path.join(root, "runner-cli"),
    path.join(commands, "dispatch-runner")
  );
  candidate = path.join(staging, "candidate");
  await fixtureFile(candidate, "verified candidate", 0o700);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
function transaction(readAssets = async () => target) {
  return maintenanceTransaction({
    runtime: root,
    staging,
    uid: process.getuid!(),
    commandDirectory: commands,
    readAssets,
  });
}

it("embeds the exact installer and wrapper source bytes", async () => {
  expect(installerScript).toBe(
    await readFile(
      new URL("../../../bin/install-dispatch-runner.sh", import.meta.url),
      "utf8"
    )
  );
  expect(commandWrapper).toBe(
    await readFile(
      new URL("../../../bin/dispatch-runner", import.meta.url),
      "utf8"
    )
  );
});

it("restores previous bytes, executable permissions and both pre-existing owned links", async () => {
  await symlink(path.join(root, "runner-cli"), path.join(commands, "dispatch"));
  const tx = transaction();
  const sha = await sha256File(candidate);
  await tx.prepare(candidate, sha);
  await tx.activate(sha);
  expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
    target.wrapper
  );
  expect((await lstat(path.join(root, "runner-cli"))).mode & 0o777).toBe(0o755);
  await tx.restore(sha);
  expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
    "old wrapper"
  );
  expect((await lstat(path.join(root, "runner-cli"))).mode & 0o777).toBe(0o750);
  for (const name of ["dispatch", "dispatch-runner"])
    expect(await readlink(path.join(commands, name))).toBe(
      path.join(root, "runner-cli")
    );
});

it("refuses a candidate that changes while its assets are read", async () => {
  const sha = await sha256File(candidate);
  const tx = transaction(async () => {
    await fixtureFile(candidate, "changed", 0o700);
    return target;
  });
  await expect(tx.prepare(candidate, sha)).rejects.toThrow("candidate changed");
  expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
    "old wrapper"
  );
  await expect(
    lstat(path.join(staging, "trial-maintenance.json"))
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses untrusted script paths before changing any files", async () => {
  await rm(path.join(root, "runner-cli"));
  const unrelated = path.join(root, "unrelated");
  await fixtureFile(unrelated, "keep");
  await symlink(unrelated, path.join(root, "runner-cli"));
  await expect(
    transaction().prepare(candidate, await sha256File(candidate))
  ).rejects.toThrow();
  expect(await readFile(unrelated, "utf8")).toBe("keep");
});

it("refuses a foreign command introduced between prepare and activate", async () => {
  const tx = transaction();
  const sha = await sha256File(candidate);
  await tx.prepare(candidate, sha);
  await fixtureFile(path.join(commands, "dispatch"), "keep this command");
  await expect(tx.activate(sha)).rejects.toThrow("Another command occupies");
  expect(await readFile(path.join(commands, "dispatch"), "utf8")).toBe(
    "keep this command"
  );
});

it("requires the snapshot to match this candidate", async () => {
  const tx = transaction();
  await tx.prepare(candidate, await sha256File(candidate));
  await expect(tx.activate("f".repeat(64))).rejects.toThrow(
    "Invalid maintenance rollback record"
  );
  expect(await readFile(path.join(root, "runner-cli"), "utf8")).toBe(
    "old wrapper"
  );
});
