import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseAntigravityStatusLine,
  probeAntigravityStatusLine,
} from "../src/workload/agents/antigravity-statusline.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

it("cleans up detached/setsid child descendants via owned process marker before resolving", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agy-sl-orphan-"));
  dirs.push(dir);
  const pidFile = path.join(dir, "child.pid");
  const bin = path.join(dir, "agy");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'SETTINGS="$2"',
      'CMD=$(node -e "const s=JSON.parse(process.argv[1]); process.stdout.write(s.statusLine.command)" "$SETTINGS")',
      // Spawn a detached non-SIP descendant (node, since /bin/sleep hides env under macOS SIP).
      `node -e "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' }); c.unref(); require('node:fs').writeFileSync('${pidFile}', String(c.pid));"`,
      'echo \'{"agent_state":"initializing","email":"person@example.com","plan_tier":"Pro","quota":{"gemini-weekly":{"remaining_fraction":0.9,"reset_time":"2026-12-08T20:14:19Z"}}}\' | sh -c "$CMD"',
    ].join("\n"),
    { mode: 0o755 }
  );
  const result = await probeAntigravityStatusLine({
    bin,
    command: (b, a) => ({ bin: b, args: a }),
    timeoutMs: 3_000,
  });
  expect(result?.email).toBe("person@example.com");
  expect(existsSync(pidFile)).toBe(true);
  const childPid = Number(readFileSync(pidFile, "utf8").trim());
  expect(Number.isFinite(childPid)).toBe(true);
  // The owned descendant should have been killed by killOwnedProcesses before probe returned.
  let alive = false;
  try {
    process.kill(childPid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  expect(alive).toBe(false);
});
