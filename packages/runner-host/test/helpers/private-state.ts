/** Test filesystem port. Host tests exercise persistence and port rejection; app IO security has separate tests. */
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PrivateStatePort } from "../../src/ports.js";
export const hostPrivateState: PrivateStatePort = {
  async readPrivate(file, options) {
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error("Fixture read port rejected unsafe file");
    if (stat.size > (options?.maxBytes ?? 16 * 1024 * 1024))
      throw new Error("Fixture read limit");
    return readFile(file, "utf8");
  },
  async writeAtomic(file, content) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    await hostPrivateState.syncDirectory(path.dirname(file));
  },
  async syncDirectory(directory) {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};
