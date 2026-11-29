import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

import { BLOCK_SECRET_NAME_PATTERN } from "@dispatch/shared";

const AGENT_DIR_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Where secrets a user hands an agent live: one private directory per
 * agent under the server's state dir (`<root>/<agentId>/<name>`), dir 0700
 * and file 0600. Short-lived by design — the stream service deletes each
 * file on TTL, `delete_secret`, agent stop/archive, and server start.
 */
export class SecretFiles {
  constructor(readonly root: string) {}

  /** The file a secret is (or would be) written to. */
  pathFor(agentId: string, name: string): string {
    return path.join(this.dirFor(agentId), checkName(name));
  }

  /** Write a value, replacing any earlier one under the name; returns its path. */
  async write(agentId: string, name: string, value: string): Promise<string> {
    const dir = this.dirFor(agentId);
    await ensurePrivateDir(this.root);
    await ensurePrivateDir(dir);
    const file = this.pathFor(agentId, name);
    // Written beside the target and renamed over it, so a reader never sees
    // a partial value and the file never exists with looser permissions.
    const temp = path.join(dir, `.${randomUUID()}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(value, "utf8");
    } finally {
      await handle.close();
    }
    try {
      await chmod(temp, 0o600);
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    return file;
  }

  async remove(agentId: string, name: string): Promise<void> {
    await rm(this.pathFor(agentId, name), { force: true });
  }

  async removeAgent(agentId: string): Promise<void> {
    await rm(this.dirFor(agentId), { recursive: true, force: true });
  }

  /** Remove every secret: run at server start, when nothing may be live. */
  async sweep(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }

  private dirFor(agentId: string): string {
    if (!AGENT_DIR_PATTERN.test(agentId)) {
      throw new Error("Invalid agent id for a secret.");
    }
    return path.join(this.root, agentId);
  }
}

function checkName(name: string): string {
  if (!BLOCK_SECRET_NAME_PATTERN.test(name)) {
    throw new Error("Invalid secret name.");
  }
  return name;
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by umask and ignored for an existing dir.
  await chmod(dir, 0o700);
}
