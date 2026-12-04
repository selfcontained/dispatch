import { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
/** Scripted v1 host fixture presented as session-contract frames. */
export function attachedHost(source: Duplex, session: string) {
  const decode = ndjsonDecoder<Record<string, any>>();
  const channel = new Duplex({
    read() {
      source.resume();
    },
    write(data, _encoding, done) {
      source.write(data, done);
    },
    final(done) {
      source.end();
      done();
    },
    destroy(error, done) {
      source.destroy();
      done(error);
    },
  });
  source.on("data", (chunk) => {
    for (const message of decode(chunk)) {
      if (
        message.type === "mcp_inventory_result" &&
        message.result?.agentId !== session
      ) {
        channel.push(
          encodeMessage({
            type: "error",
            id: message.id,
            message: "The host answered for another session.",
          })
        );
        continue;
      }
      // The scripted source names its agent; the receiving contract is already session-scoped.
      const frame = { ...message };
      if (frame.type === "welcome") delete frame.agentId;
      if (frame.type === "event") {
        frame.event = { ...frame.event };
        delete frame.event.agentId;
      }
      if (frame.type === "mcp_inventory_result") {
        frame.result = { ...frame.result };
        delete frame.result.agentId;
      }
      if (!channel.push(encodeMessage(frame))) source.pause();
    }
  });
  source.once("end", () => channel.push(null));
  source.once("close", () => channel.destroy());
  source.on("error", () => channel.destroy());
  return { info: {}, channel };
}

export function encodeMessage(value: unknown) {
  return JSON.stringify(value) + "\n";
}
export function ndjsonDecoder<T>() {
  const utf8 = new StringDecoder("utf8");
  let pending = "";
  return (chunk: Buffer | string): T[] => {
    pending += typeof chunk === "string" ? chunk : utf8.write(chunk);
    const lines = pending.split("\n");
    pending = lines.pop()!;
    return lines
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as T);
  };
}
export function hostFile(
  root: string,
  name: "pid" | "socket" | "launch" | "journal" | "log"
) {
  return path.join(
    root,
    {
      pid: "host.pid",
      socket: "host.sock",
      launch: "launch.json",
      journal: "journal.jsonl",
      log: "host.log",
    }[name]
  );
}
/** Scripted agent hosts on real sockets, for runner update hold tests. */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import {
  type ClientMessage,
  type HostMessage,
} from "@dispatch/runner-protocol/host";

/** A host for one agent that accepts and settles every prompt at once. */
export async function scriptedHost(
  cleanup: Array<() => void>,
  stateRoot: string,
  agentId: string
) {
  const dir = path.join(stateRoot, agentId);
  mkdirSync(dir, { recursive: true });
  const host = spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 120000)", "--", "agent-host", "--state", dir],
    { detached: true, stdio: "ignore" }
  );
  cleanup.push(() => host.kill());
  writeFileSync(hostFile(dir, "pid"), String(host.pid));
  const sockets = new Set<net.Socket>();
  const steers: string[] = [];
  const prompts: { text: string; images?: unknown }[] = [];
  let seq = 0;
  const journal: HostMessage[] = [];
  const event = (e: unknown): HostMessage => {
    const entry = {
      v: 1,
      type: "event",
      seq: ++seq,
      at: new Date().toISOString(),
      event: e,
    } as HostMessage;
    journal.push(entry);
    return entry;
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const decode = ndjsonDecoder<ClientMessage>();
    socket.on("data", (chunk) => {
      for (const message of decode(chunk)) {
        if (message.type === "hello") {
          socket.write(
            encodeMessage({
              session: {
                eventsVersion: 1,
                adapter: null,
                engineProtocol: null,
              },
              settings: [],
              type: "welcome",
              sessionProtocolVersion: 2,
              replayCompleteSupported: true,
              agentId,
              engine: "claude",
              sessionId: "sess",
              resumed: false,
              running: true,
              turn: null,
              commands: [],
              journalSeq: seq,
              steeringSupported: true,
              ...(message.replayComplete && { journalId: "journal" }),
            } satisfies HostMessage)
          );
          for (const entry of journal)
            if (entry.type === "event" && entry.seq > message.fromSeq)
              socket.write(encodeMessage(entry));
          if (message.replayComplete)
            socket.write(encodeMessage({ type: "replay_complete" }));
        } else if (message.type === "steer") {
          steers.push(message.text);
          socket.write(
            encodeMessage({
              type: "steer_result",
              id: message.id,
              outcome: "injected",
            } as HostMessage)
          );
        } else if (message.type === "prompt") {
          prompts.push({ text: message.text, images: message.images });
          socket.write(
            [
              event({
                origin: "prompt",
                type: "turn",
                agentId,
                state: "started",
                text: message.text,
                ...(message.source ? { source: message.source } : {}),
              }),
              { type: "prompt_accepted", id: message.id } satisfies HostMessage,
              event({ type: "turn", agentId, state: "settled" }),
            ]
              .map(encodeMessage)
              .join("")
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(hostFile(dir, "socket"), resolve)
  );
  const close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  cleanup.push(() => close());
  return {
    prompts,
    steers,
    socket: hostFile(dir, "socket"),
    turn(state: "started" | "settled", source?: unknown) {
      const message = encodeMessage(
        event(
          state === "started"
            ? {
                type: "turn",
                agentId,
                state,
                origin: "prompt",
                text: "fixture",
                ...(source ? { source } : {}),
              }
            : { type: "turn", agentId, state, stopReason: "end_turn" }
        )
      );
      for (const socket of sockets) socket.write(message);
    },
  };
}
