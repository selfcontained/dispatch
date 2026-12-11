import net from "node:net";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { readRunnerCompatibility } from "../src/workload/agents/remote/update-probe.js";

it("kills a probe's descendants at its installed deadline", async () => {
  const dir = await mkdtemp("/tmp/probe-deadline-");
  const socket = dir + "/ready.sock";
  const server = net.createServer();
  server.listen(socket);
  await once(server, "listening");
  const connected = once(server, "connection");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const source = `const net=require('node:net');const connection=net.connect(${JSON.stringify(socket)},()=>connection.write('ready'));setInterval(()=>{},1000);`;
  const worker = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(source)}],{stdio:'ignore'});setInterval(()=>{},1000);`;
  const failure = expect(
    readRunnerCompatibility(process.execPath, ["-e", worker], "1.7.29", 100)
  ).rejects.toThrow("timed out");
  try {
    const [peer] = await connected;
    await once(peer, "data");
    const closed = once(peer, "close");
    peer.resume();
    await vi.advanceTimersByTimeAsync(100);
    await failure;
    await closed;
  } finally {
    vi.useRealTimers();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
