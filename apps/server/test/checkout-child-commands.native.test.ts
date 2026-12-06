/** One OS witness: cancellation stops waiting and leaves the workload alive. */
import net from "node:net";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  ownedEnvironment,
  killOwnedProcesses,
} from "@dispatch/runner-utils/shared/process/owned-processes";
import { startPublicRunner } from "./helpers/public-runner.js";
import {
  nativeDeadline,
  observeNativeProcessExits,
} from "./helpers/native-process-exits.js";
import { requestCheckoutCommand } from "../src/agents/checkout-commands.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import type { AgentRecord } from "../src/agents/types.js";

it("leaves a cancelled tool and its background job alive until explicit owned cleanup", async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "checkout-cancel-native-"))
  );
  const socketPath = path.join(root, "ready.sock");
  const owned = ownedEnvironment({});
  const abort = new AbortController();
  const deadline = nativeDeadline();
  const ready = Promise.withResolvers<{
    pid: number;
    job: number;
    port: number;
  }>();
  const sockets = new Set<net.Socket>();
  const listener = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let body = "";
    socket.on("data", (chunk) => {
      body += chunk.toString();
    });
    socket.once("end", () => {
      try {
        ready.resolve(JSON.parse(body));
      } catch (error) {
        ready.reject(error);
      }
      socket.end();
    });
  });
  listener.on("error", (error) => ready.reject(error));
  let runner: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
  let observed:
    | Awaited<ReturnType<typeof observeNativeProcessExits>>
    | undefined;
  try {
    await deadline.wait(
      new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(socketPath, resolve);
      })
    );
    const script = path.join(root, "command.mjs");
    // The job's listening socket keeps it alive independently of the parent.
    // Readiness and a post-cancel response replace PID/file polling and silence.
    await writeFile(
      script,
      `
import net from "node:net";
import { spawn } from "node:child_process";
const job = spawn(process.execPath, ["-e", ${JSON.stringify(`
const net = require("node:net");
const server = net.createServer(socket => socket.end(JSON.stringify({pid:process.pid,alive:true})));
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({pid:process.pid,port:server.address().port})));
`)}], { stdio:["ignore","pipe","ignore"],env:process.env });
let body="";
job.stdout.on("data",chunk=>{
  body+=chunk;
  if(!body.includes("\\n")) return;
  const info=JSON.parse(body.trim());
  const socket=net.createConnection(process.argv[2],()=>socket.end(JSON.stringify({pid:process.pid,job:info.pid,port:info.port})));
});
`
    );
    await mkdir(path.join(root, ".dispatch"));
    await writeFile(path.join(root, ".dispatch/tools.json"), "{}");
    const agent = {
      id: "agt_cancel_native",
      cwd: root,
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    } as AgentRecord;
    runner = await deadline.wait(
      startPublicRunner({
        env: { HOME: root, PATH: process.env.PATH! },
        agents: [agent],
      })
    );
    const runners = { child: () => runner!.lifecycle.connection()! };
    const target = {
      checkout: "effective",
      path: ".dispatch/tools.json",
    } as const;
    const manifest = await requestCheckoutCommand(runners, agent, {
      ...target,
      kind: "read",
    });
    const pending = requestCheckoutCommand(
      runners,
      agent,
      {
        ...target,
        kind: "run",
        state: manifest!.state,
        argv: [
          "/usr/bin/env",
          owned.marker,
          process.execPath,
          script,
          socketPath,
        ],
      },
      abort.signal
    );
    void pending.catch(() => {});
    const identity = await deadline.wait(ready.promise);
    expect(identity.pid).toBeGreaterThan(1);
    expect(identity.job).toBeGreaterThan(1);
    expect(identity.job).not.toBe(identity.pid);
    observed = await observeNativeProcessExits(
      [identity.pid, identity.job],
      deadline.signal
    );
    abort.abort();
    await expect(deadline.wait(pending)).rejects.toMatchObject({
      code: "cancelled",
    });
    const response = await deadline.wait(
      new Promise<string>((resolve, reject) => {
        const socket = net.createConnection({
          host: "127.0.0.1",
          port: identity.port,
        });
        sockets.add(socket);
        let body = "";
        socket.on("data", (chunk) => {
          body += chunk.toString();
        });
        socket.once("error", reject);
        socket.once("end", () => {
          socket.end();
          resolve(body);
        });
        socket.once("close", () => sockets.delete(socket));
      })
    );
    expect(JSON.parse(response)).toEqual({ pid: identity.job, alive: true });
    expect(observed.observed.size).toBe(0);
    killOwnedProcesses(owned.marker);
    await deadline.wait(observed.exited);
    expect([...observed.observed].sort()).toEqual(
      [identity.pid, identity.job].sort()
    );
  } finally {
    abort.abort();
    // Kill pipe/socket writers before awaiting the runner's owned teardown.
    killOwnedProcesses(owned.marker);
    try {
      await runner?.stop();
    } finally {
      await observed?.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
      deadline.close();
    }
  }
}, 30000);
