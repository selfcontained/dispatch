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
} from "../../../packages/runner/src/workload/agents/antigravity-statusline.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("parseAntigravityStatusLine", () => {
  it("extracts email, plan tier, and quota buckets from the official statusLine payload", () => {
    const raw = JSON.stringify({
      version: "1.5.21",
      product: "antigravity",
      agent_state: "initializing",
      plan_tier: "Antigravity Starter Quota",
      email: "person@example.com",
      quota: {
        "gemini-weekly": {
          remaining_fraction: 0.7315,
          reset_time: "2026-12-08T20:14:19Z",
          reset_in_seconds: 514092,
        },
      },
    });
    expect(parseAntigravityStatusLine(raw)).toEqual({
      email: "person@example.com",
      planTier: "Antigravity Starter Quota",
      agentState: "initializing",
      quota: {
        "gemini-weekly": {
          remainingFraction: 0.7315,
          resetsAt: "2026-12-08T20:14:19Z",
        },
      },
    });
  });

  it("handles missing fields, clamping, epoch resets, and reset_in_seconds fallback", () => {
    const now = new Date("2026-12-02T12:00:00Z");
    const raw = JSON.stringify({
      agent_state: "initializing",
      quota: {
        "3p-5h": {
          remaining_fraction: 1,
          reset_time: "1970-01-01T00:00:00Z",
          reset_in_seconds: 0,
        },
        "gemini-weekly": {
          remaining_fraction: 1.5,
          reset_in_seconds: 3600,
        },
        broken: { reset_time: "2026-12-08T20:14:19Z" },
      },
    });
    expect(parseAntigravityStatusLine(raw, now)).toEqual({
      email: null,
      planTier: null,
      agentState: "initializing",
      quota: {
        "3p-5h": {
          remainingFraction: 1,
          resetsAt: null,
        },
        "gemini-weekly": {
          remainingFraction: 1,
          resetsAt: "2026-12-02T13:00:00.000Z",
        },
      },
    });
  });

  it("returns null on invalid JSON", () => {
    expect(parseAntigravityStatusLine("not json")).toBeNull();
  });
});

describe("probeAntigravityStatusLine", () => {
  const writeFakeAgy = (bodyLines: string[]): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agy-sl-test-"));
    dirs.push(dir);
    const bin = path.join(dir, "agy");
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'SETTINGS="$2"',
        'CMD=$(node -e "const s=JSON.parse(process.argv[1]); process.stdout.write(s.statusLine.command)" "$SETTINGS")',
        ...bodyLines,
      ].join("\n"),
      { mode: 0o755 }
    );
    return bin;
  };

  it("invokes --settings without model turns and resolves once incremental updates complete", async () => {
    const bin = writeFakeAgy([
      'echo \'{"agent_state":"authenticating"}\' | sh -c "$CMD"',
      "sleep 0.1",
      'echo \'{"agent_state":"initializing","email":"person@example.com","plan_tier":"Antigravity Starter Quota","quota":{"gemini-weekly":{"remaining_fraction":0.8,"reset_time":"2026-12-08T20:14:19Z"}}}\' | sh -c "$CMD"',
      "sleep 5",
    ]);
    let capturedArgs: string[] = [];
    const result = await probeAntigravityStatusLine({
      bin,
      command: (b, a) => {
        capturedArgs = a;
        return { bin: b, args: a };
      },
      timeoutMs: 3_000,
    });
    expect(capturedArgs).toHaveLength(2);
    expect(capturedArgs[0]).toBe("--settings");
    expect(JSON.parse(capturedArgs[1]!)).toMatchObject({
      statusLine: { enabled: true, type: "command" },
    });
    expect(result).toEqual({
      email: "person@example.com",
      planTier: "Antigravity Starter Quota",
      agentState: "initializing",
      quota: {
        "gemini-weekly": {
          remainingFraction: 0.8,
          resetsAt: "2026-12-08T20:14:19Z",
        },
      },
    });
  });

  it("settles signed-out authenticating state via authSettleMs", async () => {
    const bin = writeFakeAgy([
      'echo \'{"agent_state":"authenticating"}\' | sh -c "$CMD"',
      "sleep 5",
    ]);
    const result = await probeAntigravityStatusLine({
      bin,
      command: (b, a) => ({ bin: b, args: a }),
      authSettleMs: 60,
      settleMs: 500,
      timeoutMs: 3_000,
    });
    expect(result).toEqual({
      email: null,
      planTier: null,
      agentState: "authenticating",
      quota: {},
    });
  });

  it("cancels authTimer when partial identity updates arrive and settles via settleMs", async () => {
    const bin = writeFakeAgy([
      'echo \'{"agent_state":"authenticating"}\' | sh -c "$CMD"',
      "sleep 0.04",
      'echo \'{"agent_state":"initializing","email":"partial@example.com"}\' | sh -c "$CMD"',
      "sleep 5",
    ]);
    const result = await probeAntigravityStatusLine({
      bin,
      command: (b, a) => ({ bin: b, args: a }),
      authSettleMs: 1_000,
      settleMs: 60,
      timeoutMs: 3_000,
    });
    expect(result).toEqual({
      email: "partial@example.com",
      planTier: null,
      agentState: "initializing",
      quota: {},
    });
  });

  it("resolves partial payload on fast write-then-exit and returns null on spawn error or empty error exit", async () => {
    const fastBin = writeFakeAgy([
      'echo \'{"agent_state":"initializing","email":"fast@example.com"}\' | sh -c "$CMD"',
    ]);
    await expect(
      probeAntigravityStatusLine({
        bin: fastBin,
        command: (b, a) => ({ bin: b, args: a }),
        settleMs: 2_000,
        timeoutMs: 3_000,
      })
    ).resolves.toEqual({
      email: "fast@example.com",
      planTier: null,
      agentState: "initializing",
      quota: {},
    });

    const failingBin = writeFakeAgy(["exit 1"]);
    await expect(
      probeAntigravityStatusLine({
        bin: failingBin,
        command: (b, a) => ({ bin: b, args: a }),
        timeoutMs: 3_000,
      })
    ).resolves.toBeNull();

    await expect(
      probeAntigravityStatusLine({
        bin: path.join(path.dirname(fastBin), "missing-agy-binary"),
        command: (b, a) => ({ bin: b, args: a }),
        timeoutMs: 1_000,
      })
    ).resolves.toBeNull();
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
});
