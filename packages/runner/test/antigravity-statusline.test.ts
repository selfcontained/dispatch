import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import { beforeEach, vi } from "vitest";
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  mkdtemp: vi.fn(async () => "/fixture/agy-status"),
  readFile: vi.fn(),
  rm: vi.fn(async () => {}),
}));
vi.mock("../src/workload/shared/process/owned-processes.js", () => ({
  ownedEnvironment: (env: NodeJS.ProcessEnv) => ({
    env,
    marker: "fixture-owned",
  }),
  killOwnedProcesses: vi.fn(),
}));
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
  withTerminal,
} from "../src/workload/agents/antigravity-statusline.js";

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
  let payload: string | undefined;
  let spawned: ReturnType<typeof Promise.withResolvers<void>>;
  let child: ReturnType<typeof makeChild>;
  function makeChild() {
    const value = Object.assign(new EventEmitter(), {
      pid: 123456789,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {
        value.stdout.end();
        value.stderr.end();
        value.emit("exit", 0, null);
        return true;
      },
    });
    return value;
  }
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    spawned = Promise.withResolvers<void>();
    child = makeChild();
    payload = undefined;
    vi.mocked(fs.readFile).mockImplementation((async () => {
      if (payload === undefined)
        throw Object.assign(new Error("No status"), { code: "ENOENT" });
      return payload;
    }) as unknown as typeof fs.readFile);
    vi.mocked(childProcess.spawn).mockImplementation((() => {
      spawned.resolve();
      return child;
    }) as unknown as typeof childProcess.spawn);
    vi.spyOn(process, "kill").mockImplementation((pid) => {
      expect(pid).toBe(-child.pid);
      return child.kill();
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  async function start(
    options: Partial<Parameters<typeof probeAntigravityStatusLine>[0]> = {}
  ) {
    let args: string[] = [];
    const result = probeAntigravityStatusLine({
      bin: "/fixture/agy",
      terminal: (command) => command,
      command: (bin, argv) => {
        args = argv;
        return { bin, args: argv };
      },
      ...options,
    });
    await spawned.promise;
    return { result, args };
  }
  it("invokes settings without model turns and accepts incremental complete updates", async () => {
    const { result, args } = await start();
    expect(args).toHaveLength(2);
    expect(args[0]).toBe("--settings");
    expect(JSON.parse(args[1]!)).toMatchObject({
      statusLine: { enabled: true, type: "command" },
    });
    payload = JSON.stringify({ agent_state: "authenticating" });
    await vi.advanceTimersByTimeAsync(50);
    payload = JSON.stringify({
      agent_state: "initializing",
      email: "person@example.com",
      plan_tier: "Pro",
      quota: {
        weekly: { remaining_fraction: 0.8, reset_time: "2026-12-08T20:14:19Z" },
      },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject({
      email: "person@example.com",
      planTier: "Pro",
      quota: {
        weekly: { remainingFraction: 0.8, resetsAt: "2026-12-08T20:14:19Z" },
      },
    });
  });
  it("settles signed-out authentication on the installed fake-clock deadline", async () => {
    const { result } = await start({ authSettleMs: 60, settleMs: 500 });
    payload = JSON.stringify({ agent_state: "authenticating" });
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(60);
    expect(await result).toEqual({
      email: null,
      planTier: null,
      agentState: "authenticating",
      quota: {},
    });
  });
  it("cancels the authentication deadline when partial identity arrives", async () => {
    const { result } = await start({ authSettleMs: 1000, settleMs: 60 });
    payload = JSON.stringify({ agent_state: "authenticating" });
    await vi.advanceTimersByTimeAsync(50);
    payload = JSON.stringify({
      agent_state: "initializing",
      email: "partial@example.com",
    });
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(60);
    expect(await result).toMatchObject({
      email: "partial@example.com",
      agentState: "initializing",
    });
  });
  it("reads a last payload on exit and returns null for spawn and empty failures", async () => {
    let probe = await start();
    payload = JSON.stringify({
      agent_state: "initializing",
      email: "fast@example.com",
    });
    child.emit("exit", 0);
    expect(await probe.result).toMatchObject({ email: "fast@example.com" });
    payload = undefined;
    probe = await start();
    child.emit("error", new Error("Unavailable"));
    expect(await probe.result).toBeNull();
    probe = await start();
    child.emit("exit", 1);
    expect(await probe.result).toBeNull();
  });
});

describe("probe terminal under a caller's wrapper", () => {
  it("hands the terminal-wrapped invocation to the wrapper, which stays outermost", async () => {
    const seen: string[][] = [];
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    spawn.mockImplementation((() => {
      const proc = Object.assign(new EventEmitter(), {
        pid: undefined,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      queueMicrotask(() => proc.emit("error", new Error("stop")));
      return proc;
    }) as unknown as typeof childProcess.spawn);
    await probeAntigravityStatusLine({
      bin: "/opt/agy",
      terminal: (command) => ({
        bin: "/usr/bin/script",
        args: [command.bin, ...command.args],
      }),
      command: (bin, args) => {
        seen.push([bin, ...args]);
        return { bin: "/usr/bin/setpriv", args: ["--", bin, ...args] };
      },
    });
    expect(seen[0]?.slice(0, 2)).toEqual(["/usr/bin/script", "/opt/agy"]);
    expect(spawn.mock.calls[0]?.[0]).toBe("/usr/bin/setpriv");
    expect(spawn.mock.calls[0]?.[1]?.slice(0, 2)).toEqual([
      "--",
      "/usr/bin/script",
    ]);
  });
});

describe("withTerminal", () => {
  const agy = { bin: "/opt/agy", args: ["--settings", `{"a":"it's $X"}`] };
  it("runs agy under util-linux script on Linux, quoted for /bin/sh", () => {
    const wrapped = withTerminal(agy, "linux", () => true);
    expect(wrapped).toEqual({
      bin: "/usr/bin/env",
      args: [
        "SHELL=/bin/sh",
        "/usr/bin/script",
        "-q",
        "-e",
        "-c",
        `'/opt/agy' '--settings' '{"a":"it'\\''s $X"}'`,
        "/dev/null",
      ],
    });
  });
  it("uses BSD script on macOS and leaves agy alone without script", () => {
    expect(withTerminal(agy, "darwin", () => true)).toEqual({
      bin: "/usr/bin/script",
      args: ["-q", "/dev/null", "/opt/agy", ...agy.args],
    });
    expect(withTerminal(agy, "linux", () => false)).toBe(agy);
  });
});
