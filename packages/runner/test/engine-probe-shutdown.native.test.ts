import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  superviseRunner,
  type LaunchedRunner,
} from "@dispatch/runner-client/launcher";
import { callLocalSocket } from "@dispatch/runner-client/transport/local-socket";

it("kills local and enrolled inventory probes and descendants while preserving unrelated processes", async () => {
  const root = mkdtempSync("/tmp/runner-probe-stop-");
  const socket = join(root, "ready.sock");
  const ready = Promise.withResolvers<void>();
  const closed: Promise<unknown>[] = [];
  const pids: number[] = [];
  const server = net.createServer((peer) => {
    closed.push(once(peer, "close"));
    let input = "";
    peer.on("data", (chunk) => {
      input += chunk;
      if (input.includes("\n")) {
        pids.push(...JSON.parse(input));
        if (pids.length === 4) ready.resolve();
      }
    });
  });
  server.listen(socket);
  await once(server, "listening");
  const descendant = `const peer=require('node:net').connect(${JSON.stringify(socket)},()=>peer.write(JSON.stringify([Number(process.argv[1]),process.pid])+'\\n'));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`;
  const bin = join(root, "slow-cli");
  writeFileSync(
    bin,
    `#!${process.execPath}\nrequire('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)},String(process.pid)],{stdio:'ignore'});process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`,
    { mode: 0o755 }
  );
  const runnerReady = Promise.withResolvers<LaunchedRunner>();
  const unrelated = spawn(
    process.execPath,
    ["-e", "console.log('ready');setInterval(()=>{},1000)"],
    { stdio: ["ignore", "pipe", "ignore"] }
  );
  const unrelatedClosed = once(unrelated, "close");
  await once(unrelated.stdout!, "data");
  const supervisor = superviseRunner({
    command: [
      process.env.BUN_BINARY ?? "bun",
      fileURLToPath(
        new URL("./fixtures/probe-shutdown-runner.ts", import.meta.url)
      ),
    ],
    env: { PATH: process.env.PATH, HOME: root, PROBE_TEST_BIN: bin },
    start: {
      build: { version: "0.0.0-test" },
      roots: { state: root, files: root },
      config: { runnerId: "local", displayName: "Local", engines: [] },
    },
    onState: (state) => {
      if (state.state === "ready") runnerReady.resolve(state.runner);
    },
  });
  try {
    const runner = await runnerReady.promise;
    const request = callLocalSocket(
      runner.ready.socket,
      runner.ready.nonce,
      "engine.models",
      { engine: "claude" }
    ).catch(() => {});
    await ready.promise;
    await supervisor.stop();
    await Promise.all(closed);
    await request;
    expect(unrelated.exitCode).toBeNull();
    expect(process.kill(unrelated.pid!, 0)).toBe(true);
  } finally {
    await supervisor.stop();
    for (const pid of pids)
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    unrelated.kill("SIGKILL");
    await unrelatedClosed;
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
