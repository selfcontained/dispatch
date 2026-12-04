import net from "node:net";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import type {
  ClientMessage,
  HostMessage,
} from "@dispatch/runner-protocol/host";
import {
  encodeMessage,
  hostFile,
  ndjsonDecoder,
} from "../../runner-client/src/host-framing.js";
import {
  localSessionHandlers,
  createSessionCore,
} from "../../runner/src/cli.js";
import { localHostEntry } from "../../runner/src/host/local-host-entry.js";
const agentId = "agt_queue_test",
  cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});
it("checks the current host welcome before exposing the typed attach channel", async () => {
  const stateRoot = mkdtempSync("/tmp/attach-preflight-");
  const dir = path.join(stateRoot, agentId);
  mkdirSync(dir, { recursive: true });
  const hellos: number[] = [];
  const entries: HostMessage[] = [
    {
      v: 1,
      type: "event",
      seq: 1,
      at: new Date().toISOString(),
      event: {
        origin: "prompt",
        type: "turn",
        agentId,
        state: "started",
        text: "old turn",
      },
    },
    {
      v: 1,
      type: "event",
      seq: 2,
      at: new Date().toISOString(),
      event: {
        type: "turn",
        agentId,
        state: "settled",
      },
    },
  ];
  const server = net.createServer((socket) => {
    const decode = ndjsonDecoder<ClientMessage>();
    socket.on("data", (chunk) => {
      for (const message of decode(chunk)) {
        if (message.type !== "hello") continue;
        hellos.push(message.fromSeq);
        socket.write(
          encodeMessage({
            sessionProtocolVersion: 2,
            session: {
              eventsVersion: 1,
              adapter: null,
              engineProtocol: null,
            },
            settings: [],
            type: "welcome",
            agentId,
            engine: "claude",
            sessionId: "session",
            journalId: "fixture-journal",
            resumed: true,
            running: true,
            turn: null,
            journalSeq: 2,
            commands: [],
          } satisfies HostMessage)
        );
        for (const entry of entries) {
          if (
            entry.type === "event" &&
            entry.seq > (message.fromSeq > 2 ? 0 : message.fromSeq)
          ) {
            socket.write(encodeMessage(entry));
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(hostFile(dir, "socket"), resolve)
  );
  cleanup.push(() => {
    server.close();
    rmSync(stateRoot, { recursive: true, force: true });
  });

  const handlers = localSessionHandlers({
    root: stateRoot,
    entry: localHostEntry(),
    command: ["/fixture/unused"],
    createSessions: createSessionCore,
  });
  const opened = await handlers.opens!["session.attach"]!(
    { session: sessionFromWire(agentId) },
    {
      receiveBlob: async () => {
        throw new Error("No fixture blobs");
      },
      emit: () => {},
    } as never
  );
  cleanup.push(() => opened.channel.destroy());
  expect(hellos).toEqual([Number.MAX_SAFE_INTEGER]);
  const decode = ndjsonDecoder<Record<string, unknown>>(),
    frames: Array<Record<string, unknown>> = [];
  opened.channel.on("data", (chunk) => frames.push(...decode(chunk)));
  opened.channel.write(
    encodeMessage({ type: "hello", fromSeq: 10, events: { version: 1 } })
  );
  await vi.waitFor(() =>
    expect(
      frames.filter((frame) => frame.type === "event").map((frame) => frame.seq)
    ).toEqual([1, 2])
  );
  expect(hellos).toEqual([Number.MAX_SAFE_INTEGER, 10]);
  for (const frame of frames) {
    expect(frame).not.toHaveProperty("agentId");
    if (frame.type === "event")
      expect(frame.event).not.toHaveProperty("agentId");
  }
});
