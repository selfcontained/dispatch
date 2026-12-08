import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LINUX, RUNNER_COMMAND } from "@dispatch/runner-protocol/distribution";
import {
  sha256File,
  syncDirectory,
  trusted,
  writeAtomic,
} from "./update-verify.js";

export type MaintenanceAssets = { installer: string; wrapper: string };
type SavedFile = { text: string; mode: number } | null;
type Snapshot = {
  sha256: string;
  previousSha256: string;
  target: MaintenanceAssets;
  previous: { installer: SavedFile; wrapper: SavedFile };
  links: { command: boolean; legacy: boolean };
};
const RECORD = "trial-maintenance.json";
const MAX_SCRIPT = 256 * 1024;

function assets(value: unknown): MaintenanceAssets {
  const input = value as Partial<MaintenanceAssets> | null;
  if (
    !input ||
    [input.installer, input.wrapper].some(
      (text) =>
        typeof text !== "string" ||
        !text.startsWith("#!/usr/bin/env bash\n") ||
        text.length > MAX_SCRIPT
    )
  )
    throw new Error("Invalid embedded maintenance scripts");
  return input as MaintenanceAssets;
}

/** Executes only the already verified, privately staged candidate. No shell or profile. */
export async function readMaintenanceAssets(
  executable: string
): Promise<MaintenanceAssets> {
  try {
    const { stdout } = await promisify(execFile)(
      executable,
      ["runner-maintenance-assets"],
      {
        env: { HOME: "/root", PATH: "/usr/bin:/bin" },
        maxBuffer: 2 * MAX_SCRIPT,
        timeout: 30_000,
      }
    );
    return assets(JSON.parse(stdout));
  } catch (error) {
    throw new Error(
      "The verified runner cannot export its maintenance tools. Install this release manually.",
      { cause: error }
    );
  }
}

export type ToolTransaction = ReturnType<typeof maintenanceTransaction>;

/** Called only under the trial's install/stage locks. Every path is root controlled. */
export function maintenanceTransaction(input: {
  runtime: string;
  staging: string;
  uid: number;
  commandDirectory?: string;
  readAssets?: typeof readMaintenanceAssets;
  checkpoint?: (name: string) => Promise<void>;
}) {
  const { runtime, staging, uid } = input;
  const directory = input.commandDirectory ?? LINUX.commandDirectory;
  const wrapper = path.join(runtime, LINUX.commandWrapper);
  const names = {
    installer: LINUX.installerScript,
    wrapper: LINUX.commandWrapper,
  };
  const links = { command: RUNNER_COMMAND, legacy: LINUX.legacyCommand };
  const checkpoint = input.checkpoint ?? (async () => {});

  async function ownedLink(name: string, tolerateForeign = false) {
    const file = path.join(directory, name);
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return false;
    if (
      !stat.isSymbolicLink() ||
      stat.uid !== uid ||
      (await readlink(file)) !== wrapper
    ) {
      if (tolerateForeign) return null;
      throw new Error(
        `Another command occupies ${file}. Move it before retrying`
      );
    }
    return true;
  }
  async function saveFile(name: string): Promise<SavedFile> {
    const file = path.join(runtime, name);
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    await trusted(file, "file", uid, false);
    if (stat.size > MAX_SCRIPT)
      throw new Error("Oversized installed maintenance script");
    return { text: await readFile(file, "utf8"), mode: stat.mode & 0o777 };
  }
  async function read(sha256?: string): Promise<Snapshot> {
    const file = path.join(staging, RECORD);
    const stat = await trusted(file, "file", uid, true);
    if (stat.size > 6 * MAX_SCRIPT)
      throw new Error("Oversized maintenance rollback record");
    const saved = JSON.parse(await readFile(file, "utf8")) as Snapshot;
    if (
      !/^[a-f0-9]{64}$/.test(saved.sha256) ||
      !/^[a-f0-9]{64}$/.test(saved.previousSha256) ||
      (sha256 !== undefined && saved.sha256 !== sha256) ||
      !saved.previous ||
      !saved.links ||
      typeof saved.links.command !== "boolean" ||
      typeof saved.links.legacy !== "boolean"
    )
      throw new Error("Invalid maintenance rollback record");
    assets(saved.target);
    for (const value of [saved.previous.installer, saved.previous.wrapper]) {
      if (
        value !== null &&
        (!value ||
          typeof value.text !== "string" ||
          value.text.length > MAX_SCRIPT ||
          !Number.isInteger(value.mode) ||
          value.mode < 0 ||
          value.mode > 0o777 ||
          value.mode & 0o022)
      )
        throw new Error("Invalid saved maintenance script");
    }
    return saved;
  }
  async function publish(saved: Snapshot, restore: boolean) {
    await trusted(runtime, "directory", uid, false);
    await trusted(directory, "directory", uid, false);
    for (const key of ["installer", "wrapper"] as const) {
      // Refuse an unrelated symlink or writable file introduced since prepare.
      await saveFile(names[key]);
      const value = restore
        ? saved.previous[key]
        : { text: saved.target[key], mode: 0o755 };
      if (value) await writeAtomic(runtime, names[key], value.text, value.mode);
      else {
        await rm(path.join(runtime, names[key]), { force: true });
        await syncDirectory(runtime);
      }
      await checkpoint(`tools-${restore ? "restored-" : ""}${key}`);
    }
    for (const key of ["command", "legacy"] as const) {
      const exists = await ownedLink(links[key], key === "legacy");
      const wanted = restore ? saved.links[key] : key === "command";
      const destination = path.join(directory, links[key]);
      if (exists === null) {
        await checkpoint(`tools-${restore ? "restored-" : ""}${key}`);
        continue;
      }
      if (wanted && !exists) {
        const temporary = path.join(
          directory,
          `.runner-command-${randomUUID()}`
        );
        try {
          await symlink(wrapper, temporary);
          await rename(temporary, destination);
        } finally {
          await rm(temporary, { force: true });
        }
      } else if (!wanted && exists) await rm(destination);
      await syncDirectory(directory);
      await checkpoint(`tools-${restore ? "restored-" : ""}${key}`);
    }
  }
  return {
    async prepare(candidate: string, sha256: string) {
      await trusted(runtime, "directory", uid, false);
      await trusted(staging, "directory", uid, true);
      await trusted(directory, "directory", uid, false);
      await trusted(candidate, "file", uid, false);
      if ((await sha256File(candidate)) !== sha256)
        throw new Error("Maintenance candidate changed");
      const saved: Snapshot = {
        sha256,
        previousSha256: await sha256File(path.join(runtime, LINUX.executable)),
        target: assets(
          await (input.readAssets ?? readMaintenanceAssets)(candidate)
        ),
        previous: {
          installer: await saveFile(names.installer),
          wrapper: await saveFile(names.wrapper),
        },
        links: {
          command: (await ownedLink(links.command)) === true,
          legacy: (await ownedLink(links.legacy, true)) === true,
        },
      };
      if ((await sha256File(candidate)) !== sha256)
        throw new Error("Maintenance candidate changed");
      const serialized = JSON.stringify(saved);
      if (Buffer.byteLength(serialized) > 6 * MAX_SCRIPT)
        throw new Error("Oversized maintenance rollback record");
      await writeAtomic(staging, RECORD, serialized);
    },
    async activate(sha256: string) {
      await publish(await read(sha256), false);
    },
    async restore(sha256: string) {
      await publish(await read(sha256), true);
    },
    async recoverVerified(executable: string) {
      const stat = await lstat(path.join(staging, RECORD)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      );
      if (!stat) return;
      const saved = await read();
      const sha256 = await sha256File(executable);
      if (sha256 === saved.sha256) await publish(saved, false);
      else if (sha256 === saved.previousSha256) await publish(saved, true);
      else
        throw new Error(
          "Maintenance snapshot does not match the verified runner"
        );
    },
    async cleanup() {
      await rm(path.join(staging, RECORD), { force: true });
      await syncDirectory(staging);
    },
  };
}
