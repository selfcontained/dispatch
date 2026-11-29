import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";

import { BLOCK_SECRET_NAME_PATTERN } from "@dispatch/shared";

const AGENT_DIR_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** What the sweep may remove: agent ids are `agt_` + 12 hex. */
const SWEEP_DIR_PATTERN = /^agt_[A-Za-z0-9_-]{1,124}$/;
const BLOCK_DIR_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where secrets a user hands an agent live:
 * `<root>/<agentId>/<blockId>/<name>`, dirs 0700 and file 0600. Each
 * request owns its own directory, so one request's cleanup never touches
 * another's file. Short-lived by design — the stream service deletes each
 * file on TTL, `delete_secret`, agent stop/archive, and server start/stop.
 */
export class SecretFiles {
  constructor(readonly root: string) {}

  /** The file a secret is (or would be) written to. */
  pathFor(agentId: string, blockId: string, name: string): string {
    return path.join(this.blockDir(agentId, blockId), checkName(name));
  }

  /** Write a request's value; returns its path. */
  async write(
    agentId: string,
    blockId: string,
    name: string,
    value: string
  ): Promise<string> {
    const agentDir = this.agentDir(agentId);
    const dir = this.blockDir(agentId, blockId);
    await ensurePrivateDir(this.root);
    await ensurePrivateDir(agentDir);
    await ensurePrivateDir(dir);
    const file = this.pathFor(agentId, blockId, name);
    // Written beside the target and renamed over it, so a reader never sees
    // a partial value and the file never exists with looser permissions.
    const temp = path.join(dir, `.${randomUUID()}.tmp`);
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(value, "utf8");
      } finally {
        await handle.close();
      }
      await chmod(temp, 0o600);
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    return file;
  }

  /** Remove one request's file (and its directory). */
  async remove(agentId: string, blockId: string): Promise<void> {
    await rm(this.blockDir(agentId, blockId), {
      recursive: true,
      force: true,
    });
  }

  async removeAgent(agentId: string): Promise<void> {
    await rm(this.agentDir(agentId), { recursive: true, force: true });
  }

  /**
   * Remove every secret: the agent directories this class writes (`agt_*`
   * holding only request directories), never the root or anything else.
   */
  async sweep(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!SWEEP_DIR_PATTERN.test(entry)) continue;
      const full = path.join(this.root, entry);
      const info = await lstat(full).catch(() => null);
      if (!info?.isDirectory()) continue;
      const children = await readdir(full).catch(() => null);
      if (!children?.every((child) => BLOCK_DIR_PATTERN.test(child))) continue;
      await rm(full, { recursive: true, force: true });
    }
  }

  private agentDir(agentId: string): string {
    if (!AGENT_DIR_PATTERN.test(agentId)) {
      throw new Error("Invalid agent id for a secret.");
    }
    return path.join(this.root, agentId);
  }

  private blockDir(agentId: string, blockId: string): string {
    if (!BLOCK_DIR_PATTERN.test(blockId)) {
      throw new Error("Invalid secret request id.");
    }
    return path.join(this.agentDir(agentId), blockId);
  }
}

function checkName(name: string): string {
  if (!BLOCK_SECRET_NAME_PATTERN.test(name)) {
    throw new Error("Invalid secret name.");
  }
  return name;
}

/** A real directory this process owns, 0700. Refuses a symlink or another user's dir. */
async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory()) {
    throw new Error("Secrets path is not a directory.");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error("Secrets directory is owned by another user.");
  }
  // mkdir's mode is masked by umask and ignored for an existing dir.
  await chmod(dir, 0o700);
}
