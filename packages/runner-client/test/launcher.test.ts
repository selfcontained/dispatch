import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { socketRequest } from "../src/transport/local-socket.js";
import { operations } from "@dispatch/runner-protocol/contract";
import {
  launchRunner,
  superviseRunner,
  launcherSurface,
  LauncherError,
} from "../src/launcher/index.js";

describe("launcher channel (E8)", () => {
  it("launcher-surface.json is the committed launcher schema; regenerate with `pnpm --filter @dispatch/runner-client surface`", () => {
    const committed = JSON.parse(
      readFileSync(new URL("../launcher-surface.json", import.meta.url), "utf8")
    );
    expect(launcherSurface()).toEqual(committed);
  });

  it("has exactly start/ready, freeze/thaw with their fence answer, import with its imported answer and the EOF lifeline", () => {
    const surface = launcherSurface();
    expect(Object.keys(surface.toRunner).sort()).toEqual([
      "freeze",
      "import",
      "start",
      "thaw",
    ]);
    expect(Object.keys(surface.fromRunner).sort()).toEqual([
      "fence",
      "imported",
      "ready",
    ]);
    expect(surface.lifeline).toBe("eof");
  });

  it("reports a program that cannot start instead of throwing", async () => {
    const error = await launchRunner({
      command: ["/nonexistent/runner-binary", "local-runner"],
      env: {},
      start: {
        build: { version: "0" },
        roots: { state: "/nonexistent", files: "/nonexistent" },
        config: { runnerId: "r", displayName: "R", engines: [] },
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LauncherError);
    expect((error as LauncherError).reason).toBe("exited");
  });
});

describe("binding import is launcher-only", () => {
  const bindings = [
    { session: "s", path: "/tmp/x", currentPath: null, worktree: null },
  ];

  it("no operation of the wire contract imports, adopts or binds a path", () => {
    expect(
      Object.keys(operations).filter((name) => /import|adopt|bind/i.test(name))
    ).toEqual([]);
  });

  it("the operation socket refuses a launcher import frame", () => {
    for (const kind of ["import", "launcher.import", "adopt"])
      expect(
        socketRequest.check({
          type: "request",
          id: "r",
          command: { workspace: "w", agentId: "s", kind, bindings },
        })
      ).toBe(false);
  });
});

describe("supervisor health", () => {
  it("counts misses only once the child is exposed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let exposed = false;
    let probes = 0;
    const states: string[] = [];
    let ready!: () => void;
    const isReady = new Promise<void>((resolve) => (ready = resolve));
    const supervisor = superviseRunner({
      command: [
        process.execPath,
        "-e",
        `process.stdin.once('data', data => { const start = JSON.parse(data); console.log(JSON.stringify({type:'ready', protocol:start.protocol, nonce:start.nonce, build:start.build, socket:'/tmp/fake-runner-health', frozen:false})); }); setInterval(() => {}, 1000);`,
      ],
      env: {},
      start: {
        build: { version: "test" },
        roots: { state: "/tmp", files: "/tmp" },
        config: { runnerId: "test", displayName: "test", engines: [] },
      },
      health: {
        intervalMs: 1_000,
        timeoutMs: 500,
        misses: 2,
        exposed: () => exposed,
        probe: async () => {
          probes++;
          await new Promise(() => {});
        },
      },
      backoff: { initialMs: 10_000 },
      onState: (state) => {
        states.push(state.state);
        if (state.state === "ready") ready();
      },
    });
    try {
      await isReady;
      // Still importing: never probed, never restarted however long it takes.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probes).toBe(0);
      expect(states).toEqual(["starting", "ready"]);

      // Exposed, then stops answering: restarted as before.
      exposed = true;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(probes).toBe(1);
      expect(states).toEqual(["starting", "ready"]);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(probes).toBe(2);
      await vi.waitFor(() => expect(states).toContain("waiting"));
    } finally {
      await supervisor.stop(0);
      vi.useRealTimers();
    }
  });

  it("restarts an unresponsive child with increasing backoff and stops probing on shutdown", async () => {
    const waits: number[] = [];
    let probes = 0;
    const supervisor = superviseRunner({
      command: [
        process.execPath,
        "-e",
        `process.stdin.once('data', data => { const start = JSON.parse(data); console.log(JSON.stringify({type:'ready', protocol:start.protocol, nonce:start.nonce, build:start.build, socket:'/tmp/fake-runner-health', frozen:false})); }); setInterval(() => {}, 1000);`,
      ],
      env: {},
      start: {
        build: { version: "test" },
        roots: { state: "/tmp", files: "/tmp" },
        config: { runnerId: "test", displayName: "test", engines: [] },
      },
      health: {
        intervalMs: 5,
        timeoutMs: 5,
        misses: 2,
        probe: async () => {
          probes++;
          await new Promise(() => {});
        },
      },
      backoff: { initialMs: 10, maxMs: 100, stableMs: 1 },
      onState: (state) => {
        if (state.state === "waiting") waits.push(state.retryInMs);
      },
    });
    try {
      await expect
        .poll(() => waits.length, { timeout: 5000 })
        .toBeGreaterThanOrEqual(2);
      expect(waits.slice(0, 2)).toEqual([10, 20]);
    } finally {
      await supervisor.stop(0);
    }
    const stopped = probes;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(probes).toBe(stopped);
  });
});

it("notifies subscribers added after a channel has already closed", async () => {
  const { PassThrough } = await import("node:stream");
  const { operationChannel } = await import("../src/session/local-runner.js");
  const duplex = new PassThrough();
  const channel = operationChannel("terminal.open", duplex);
  duplex.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  const closed = new Promise<void>((resolve) =>
    channel.onClose(() => resolve())
  );
  await closed;
});
