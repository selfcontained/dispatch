import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { nativeDeadline } from "./helpers/native-process-exits.js";
import { copyTruncateFile } from "../src/diagnostics.js";
const LIMIT = 10 * 1024 * 1024;
let tmpDir: string;
beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "diagnostics-native-"));
});
afterEach(() => rm(tmpDir, { recursive: true, force: true }));
it("preserves inode and real open append stdout/stderr writers over repeated rotations", async () => {
  const filePath = path.join(tmpDir, "server.log");
  await writeFile(filePath, Buffer.alloc(LIMIT * 3, "old"));
  const stdout = await open(filePath, "a");
  const stderr = await open(filePath, "a");
  const inode = (await stat(filePath)).ino;
  // A real process keeps stdout/stderr attached throughout all rotations,
  // just as the bundled server inherits the launcher's open descriptors.
  const writer = spawn(
    process.execPath,
    [
      "-e",
      `
      const fs = require('node:fs');
      process.on('message', ({ phase, round }) => {
        fs.writeSync(1, 'stdout-' + phase + '-' + round + '\\n');
        fs.writeSync(2, 'stderr-' + phase + '-' + round + '\\n');
        process.send('written');
      });
    `,
    ],
    { stdio: ["ignore", stdout.fd, stderr.fd, "ipc"] }
  );
  const exited = once(writer, "exit");
  const deadline = nativeDeadline();
  const writeStreams = async (phase: string, round: number) => {
    const written = once(writer, "message");
    writer.send({ phase, round });
    await deadline.wait(written);
  };
  try {
    for (let round = 0; round < 5; round++) {
      await writeStreams("before", round);
      await copyTruncateFile(filePath, 3);
      expect((await stat(filePath)).ino).toBe(inode);
      expect((await stat(filePath)).size).toBe(0);
      const backup = await readFile(`${filePath}.1`, "utf8");
      expect(
        backup.endsWith(`stdout-before-${round}\nstderr-before-${round}\n`)
      ).toBe(true);
      expect((await stat(`${filePath}.1`)).size).toBe(LIMIT);
      await writeStreams("after", round);
      expect(await readFile(filePath, "utf8")).toBe(
        `stdout-after-${round}\nstderr-after-${round}\n`
      );
      if (round < 4) await stdout.write(Buffer.alloc(LIMIT, "x"));
    }
    expect((await readdir(tmpDir)).sort()).toEqual([
      "server.log",
      "server.log.1",
      "server.log.2",
      "server.log.3",
    ]);
    for (const suffix of [1, 2, 3])
      expect((await stat(`${filePath}.${suffix}`)).size).toBe(LIMIT);
  } finally {
    if (writer.connected) writer.disconnect();
    if (writer.exitCode === null && writer.signalCode === null)
      writer.kill("SIGKILL");
    await exited.catch(() => {});
    await stdout.close();
    await stderr.close();
    deadline.close();
  }
});
