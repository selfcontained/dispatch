import { mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
const marker = "RUNNER_OWNED_00000000000000000000000000000000=1";
it.skipIf(process.platform !== "linux")(
  "verifies real kernel credentials for a pinned host socket",
  async () => {
    const dir = await mkdtemp("/tmp/runner-peer-");
    const module = fileURLToPath(
      new URL(
        "../../runner/src/workload/agents/remote/session-processes.ts",
        import.meta.url
      )
    );
    try {
      const { stdout } = await promisify(execFile)(
        "bun",
        [
          "-e",
          `
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { createSessionProcesses, parseProcessStat } from ${JSON.stringify(module)};
const root = ${JSON.stringify(dir)};
const hostSocket = root + "/host.sock";
const child = spawn(process.execPath, ["-e", \`
  require("node:net").createServer((socket) => socket.end())
    .listen(\${JSON.stringify(hostSocket)}, () => console.log("ready"));
\`], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
const exited = once(child, "exit");
try {
  await once(child.stdout, "data");
  const { start } = parseProcessStat(readFileSync("/proc/" + child.pid + "/stat", "utf8"));
  const scope = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":" + readlinkSync("/proc/self/ns/pid");
  const identity = { scope, pid: child.pid, start, marker: ${JSON.stringify(marker)} };
  const processes = createSessionProcesses(process.getuid(), async () => "");
  assert.equal(processes.socketMatchesHost(hostSocket, identity), true);
  assert.equal(processes.socketMatchesHost(hostSocket, { ...identity, start: "0" }), false);
  assert.equal(processes.socketMatchesHost(hostSocket, { ...identity, scope: "stale" }), false);

  const other = createServer((socket) => socket.end());
  other.listen(root + "/spoof.sock");
  await once(other, "listening");
  try {
    assert.equal(processes.socketMatchesHost(root + "/spoof.sock", identity), false);
    symlinkSync(hostSocket, root + "/link.sock");
    assert.throws(() => processes.socketMatchesHost(root + "/link.sock", identity));
    const otherUid = createSessionProcesses(process.getuid() + 1, async () => "");
    assert.equal(otherUid.socketMatchesHost(hostSocket, identity), false);
  } finally {
    other.close();
  }
  console.log("credentials verified");
} finally {
  child.kill("SIGKILL");
  await exited;
}
`,
        ],
        { timeout: 10_000 }
      );
      expect(stdout.trim()).toBe("credentials verified");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);
