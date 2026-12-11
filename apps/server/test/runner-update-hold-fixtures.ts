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
/** Hold-policy hosts use the shared typed runner and memory carrier. */
import { fakeSessionHost } from "./helpers/fake-session-host.js";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import type { ClientMessage } from "@dispatch/runner-protocol/host";
export async function scriptedHost(
  cleanup: Array<() => void>,
  _stateRoot: string,
  agentId: string
) {
  const host = fakeSessionHost(agentId, () => Date.now());
  host.snapshot.sessionId = "sess";
  host.snapshot.resumed = false;
  const prompts: { text: string; images?: unknown }[] = [];
  const steers: string[] = [];
  host.controls.outbound = (message) => {
    if (message.type === "prompt")
      prompts.push({ text: message.text, images: message.images });
    if (message.type === "steer") steers.push(message.text);
  };
  cleanup.push(() => host.close());
  return {
    host,
    prompts,
    steers,
    open: () =>
      host.session.openStream("session.attach", {
        session: sessionFromWire(agentId),
      }),
    turn(
      state: "started" | "settled",
      source?: Extract<ClientMessage, { type: "prompt" }>["source"]
    ) {
      if (state === "settled") host.settle();
      else
        host.event({
          type: "turn",
          state,
          origin: "prompt",
          text: "fixture",
          ...(source && { source }),
        });
    },
  };
}
