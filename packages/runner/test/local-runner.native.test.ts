import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { connect } from "node:net";
import { expect, it } from "vitest";
import { launchRunner } from "@dispatch/runner-client/launcher";
import {
  callLocalSocket,
  jsonLines,
} from "@dispatch/runner-client/transport/local-socket";

it("spawns the packaged runner with authenticated framing, private socket and EOF shutdown", async () => {
  const root = await mkdtemp("/tmp/runner-native-");
  const runner = await launchRunner({
    command: [
      process.env.BUN_BINARY ?? "bun",
      fileURLToPath(new URL("./fixtures/runner-entry.ts", import.meta.url)),
      "local-runner",
    ],
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR },
    start: {
      build: { version: "0.0.0-test" },
      roots: { state: root, files: root },
      config: { runnerId: "local", displayName: "Local", engines: [] },
    },
  });
  const socket = connect(runner.ready.socket);
  const connected = once(socket, "connect");
  try {
    expect(
      await callLocalSocket(
        runner.ready.socket,
        runner.ready.nonce,
        "runner.describe",
        {}
      )
    ).toMatchObject({
      runnerId: "local",
      builtIn: true,
      build: { version: "0.0.0-test" },
    });
    expect(
      await callLocalSocket(
        runner.ready.socket,
        runner.ready.nonce,
        "runner.health",
        {}
      )
    ).toMatchObject({ version: "0.0.0-test", sessions: 0, working: 0 });
    await expect(
      callLocalSocket(runner.ready.socket, "wrong-nonce", "runner.describe", {})
    ).rejects.toMatchObject({ code: "unavailable" });
    expect((await stat(runner.ready.socket)).mode & 0o777).toBe(0o600);
    await connected;
    const frames: unknown[] = [];
    const response = Promise.withResolvers<void>();
    jsonLines(socket, (frame) => {
      frames.push(frame);
      if (frames.length === 3) response.resolve();
    });
    socket.write(
      [
        { nonce: runner.ready.nonce, streamCredit: true },
        { type: "stream", action: "open", id: "unregistered" },
        { id: 1, op: "runner.describe", input: {} },
      ]
        .map((frame) => JSON.stringify(frame) + "\n")
        .join("")
    );
    await response.promise;
    expect(frames).toEqual([
      { type: "stream", action: "accept" },
      { type: "stream", action: "cancel", id: "unregistered", code: "invalid" },
      {
        id: 1,
        ok: true,
        value: expect.objectContaining({ runnerId: "local" }),
      },
    ]);
  } finally {
    socket.destroy();
    expect(await runner.close(2000)).toEqual({ code: 0, signal: null });
    await rm(root, { recursive: true, force: true });
  }
});

it("replaces a stopped leftover runner after its controller dies", async () => {
  const root = await mkdtemp("/tmp/runner-orphan-");
  function controller() {
    const child = spawn(
      process.env.BUN_BINARY ?? "bun",
      [fileURLToPath(new URL("./fixtures/app.ts", import.meta.url))],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: process.env.TMPDIR,
          STATE_ROOT: root,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    const closed = once(child, "close");
    child.stderr.resume();
    const ready = new Promise<{ pid: number; socket: string; nonce: string }>(
      (resolve) => {
        jsonLines(child.stdout, (event) => {
          if ((event as { event?: string }).event === "ready")
            resolve(event as never);
        });
      }
    );
    return { child, closed, ready };
  }
  const first = controller();
  let second: ReturnType<typeof controller> | undefined;
  try {
    const old = await first.ready;
    process.kill(old.pid, "SIGSTOP");
    first.child.kill("SIGKILL");
    await first.closed;
    second = controller();
    const replacement = await second.ready;
    expect(replacement.pid).not.toBe(old.pid);
    expect(
      await callLocalSocket(
        replacement.socket,
        replacement.nonce,
        "runner.health",
        {}
      )
    ).toMatchObject({ version: "0.0.0-test" });
    let status = "";
    try {
      status = execFileSync("ps", ["-o", "stat=", "-p", String(old.pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}
    expect(status === "" || status.startsWith("Z")).toBe(true);
  } finally {
    first.child.kill("SIGKILL");
    await first.closed;
    if (second) {
      second.child.kill("SIGTERM");
      await second.closed;
    }
    await rm(root, { recursive: true, force: true });
  }
});
