import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  hostFile,
  ndjsonDecoder,
  type HostMessage,
  type JournalEntry,
} from "@dispatch/runner-client/host-framing";

const fixture = fileURLToPath(
  new URL("./fixtures/crash-agent-host.ts", import.meta.url)
);
const children: ChildProcess[] = [];
const sockets: net.Socket[] = [];
const roots: string[] = [];
afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.destroy());
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    })
  );
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});
function setup() {
  const dir = mkdtempSync("/tmp/host-crash-");
  roots.push(dir);
  writeFileSync(
    hostFile(dir, "launch"),
    JSON.stringify({
      agentId: "agt_crash",
      engine: "claude",
      cwd: dir,
      env: {},
      pathPrefix: [],
      resumeSessionId: null,
      systemPrompt: null,
      bins: {
        claudeBin: process.execPath,
        codexBin: null,
        adapter: { bin: "bun", args: [fixture, "--adapter"] },
      },
    })
  );
  return dir;
}
async function start(dir: string) {
  const child = spawn("bun", [fixture, "--state", dir], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  // An explicit host signal, rather than filesystem polling or startup sleeps.
  await new Promise<void>((resolve, reject) => {
    let logs = "";
    child.stderr!.on("data", (chunk) => {
      logs += String(chunk);
      if (logs.includes("host: listening")) resolve();
    });
    child.once("exit", () => reject(new Error(logs)));
  });
  const socket = net.createConnection(hostFile(dir, "socket"));
  sockets.push(socket);
  const messages: HostMessage[] = [];
  const waiters = new Set<() => void>();
  const decode = ndjsonDecoder<HostMessage>();
  socket.on("data", (chunk) => {
    messages.push(...decode(chunk));
    waiters.forEach((run) => run());
  });
  function wait(
    predicate: (message: HostMessage) => boolean
  ): Promise<HostMessage> {
    return new Promise((resolve) => {
      const check = () => {
        const found = messages.find(predicate);
        if (found) {
          waiters.delete(check);
          resolve(found);
        }
      };
      waiters.add(check);
      check();
    });
  }
  const send = (message: object) =>
    socket.write(JSON.stringify(message) + "\n");
  send({
    type: "hello",
    fromSeq: 0,
    events: { version: 1 },
    replayComplete: true,
  });
  const welcome = await wait((m) => m.type === "welcome" && m.running);
  if (welcome.type !== "welcome") throw new Error("welcome");
  return { child, send, wait, welcome };
}
const history = (dir: string): JournalEntry[] =>
  readFileSync(hostFile(dir, "journal"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const settlements = (dir: string) =>
  history(dir).filter(
    (row) => row.event.type === "turn" && row.event.state === "settled"
  );
async function stop(child: ChildProcess) {
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
}

it.each(["current", "legacy"])(
  "settles a SIGKILLed turn once with a %s marker before the next turn",
  async (markerVersion) => {
    const dir = setup();
    let host = await start(dir);
    host.send({
      type: "prompt",
      id: "old",
      journalId: host.welcome.journalId,
      text: "hold",
    });
    await host.wait((m) => m.type === "prompt_accepted");
    expect(existsSync(hostFile(dir, "turnActive"))).toBe(true);
    await stop(host.child);
    if (markerVersion === "legacy")
      writeFileSync(hostFile(dir, "turnActive"), "");
    expect(settlements(dir)).toHaveLength(0);
    host = await start(dir);
    expect(host.welcome.resumed).toBe(true);
    expect(settlements(dir)).toHaveLength(1);
    expect(settlements(dir)[0]!.event).toMatchObject({
      stopReason: "cancelled",
      error: "Host interrupted while the turn was open.",
    });
    expect(existsSync(hostFile(dir, "turnActive"))).toBe(false);
    host.send({
      type: "prompt_receipt",
      id: "old",
      journalId: host.welcome.journalId,
    });
    expect(
      await host.wait((m) => m.type === "prompt_receipt_result")
    ).toMatchObject({ state: "claimed", outcome: "interrupted" });
    host.send({
      type: "prompt",
      id: "old",
      journalId: host.welcome.journalId,
      text: "hold",
    });
    await host.wait((m) => m.type === "error" && m.id === "old");
    const recoveredSeq = settlements(dir)[0]!.seq;
    host.send({
      type: "prompt",
      id: "next",
      journalId: host.welcome.journalId,
      text: "done",
    });
    await host.wait(
      (m) =>
        m.type === "event" &&
        m.event.type === "turn" &&
        m.event.state === "settled" &&
        m.seq > recoveredSeq
    );
    expect(
      history(dir)
        .filter(
          (row) => row.event.type === "turn" && row.event.state === "started"
        )
        .at(-1)!.seq
    ).toBeGreaterThan(recoveredSeq);
    await stop(host.child);
    host = await start(dir);
    expect(settlements(dir)).toHaveLength(2);
  }
);

it.each([
  "clean shutdown",
  "force shutdown",
  "settled before kill",
  "settled with stale marker",
])("does not settle again after %s", async (mode) => {
  const dir = setup();
  let host = await start(dir);
  host.send({
    type: "prompt",
    id: "done",
    journalId: host.welcome.journalId,
    text: mode.endsWith("shutdown") ? "hold" : "done",
  });
  await host.wait((m) => m.type === "prompt_accepted");
  if (mode.endsWith("shutdown")) {
    const exit = once(host.child, "exit");
    host.send({ type: "shutdown", force: mode === "force shutdown" });
    await exit;
  } else {
    await host.wait(
      (m) =>
        m.type === "event" &&
        m.event.type === "turn" &&
        m.event.state === "settled"
    );
    await stop(host.child);
    if (mode === "settled with stale marker")
      writeFileSync(
        hostFile(dir, "turnActive"),
        JSON.stringify({
          journalId: host.welcome.journalId,
          seq: 2,
          promptId: "done",
        })
      );
  }
  // Before restart, a requested stop already has its boundary and no marker.
  if (mode.endsWith("shutdown")) {
    expect(settlements(dir)).toHaveLength(1);
    expect(settlements(dir)[0]!.event).not.toHaveProperty("error");
    expect(existsSync(hostFile(dir, "turnActive"))).toBe(false);
  }
  host = await start(dir);
  expect(settlements(dir)).toHaveLength(1);
  expect(existsSync(hostFile(dir, "turnActive"))).toBe(false);
  host.send({
    type: "prompt_receipt",
    id: "done",
    journalId: host.welcome.journalId,
  });
  const receipt = await host.wait((m) => m.type === "prompt_receipt_result");
  expect(receipt).toMatchObject({ state: "accepted" });
  expect(receipt).not.toHaveProperty("outcome");
});

it("finishes receipt cleanup after a crash following the recovery journal append", async () => {
  const dir = setup();
  let host = await start(dir);
  host.send({
    type: "prompt",
    id: "old",
    journalId: host.welcome.journalId,
    text: "hold",
  });
  await host.wait((m) => m.type === "prompt_accepted");
  const marker = readFileSync(hostFile(dir, "turnActive"));
  const receipts = readFileSync(hostFile(dir, "receipts"));
  await stop(host.child);
  host = await start(dir);
  await stop(host.child);
  // Keep the durable recovery append but restore pre-cleanup receipt/marker,
  // the exact disk state of a second crash between those synchronous writes.
  writeFileSync(hostFile(dir, "turnActive"), marker);
  writeFileSync(hostFile(dir, "receipts"), receipts);
  host = await start(dir);
  expect(settlements(dir)).toHaveLength(1);
  host.send({
    type: "prompt_receipt",
    id: "old",
    journalId: host.welcome.journalId,
  });
  expect(
    await host.wait((m) => m.type === "prompt_receipt_result")
  ).toMatchObject({ state: "claimed", outcome: "interrupted" });
  expect(existsSync(hostFile(dir, "turnActive"))).toBe(false);
});

it.each([false, 0])(
  "preserves source %s on started and steered journal events",
  async (source) => {
    const dir = setup();
    const host = await start(dir);
    host.send({
      type: "prompt",
      id: "hold",
      journalId: host.welcome.journalId,
      text: "hold",
      source,
    });
    await host.wait((m) => m.type === "prompt_accepted");
    host.send({ type: "steer", id: "steer", text: "followup", source });
    await host.wait((m) => m.type === "steer_result");
    expect(
      history(dir).find(
        (row) => row.event.type === "turn" && row.event.state === "started"
      )!.event
    ).toMatchObject({ source });
    expect(
      history(dir).find((row) => row.event.type === "steered")!.event
    ).toMatchObject({ source });
  }
);
