import {
  type Infer,
  type clientMessage,
  type hostMessage,
} from "@dispatch/runner-protocol/contract";
import { fakeRunner, memoryChannel } from "./fake-runner.js";

type HostMessage = Infer<typeof hostMessage>;
type ClientMessage = Infer<typeof clientMessage>;
/** Persistent host journal outside the replaceable runner carrier. */
export function fakeSessionHost(agentId: string, now: () => number = () => 0) {
  const fake = fakeRunner({ now });
  let state: "live" | "stale" | "gone" = "live";
  const entries: Extract<HostMessage, { type: "event" }>[] = [];
  const prompts: Extract<ClientMessage, { type: "prompt" }>[] = [];
  const received: Extract<ClientMessage, { type: "prompt" }>[] = [];
  const receipts = new Set<string>();
  let seq = 0;
  fake.on("session.list", async () => ({
    sessions: [{ session: agentId as never, state }],
  }));
  fake.on("session.alive", async () => ({ state }));
  fake.on("session.logs", async () => ({
    text: "host ready\nprompt accepted\n",
  }));
  fake.on("session.launch", async () => {
    state = "live";
    return {};
  });
  fake.on("session.stop", async () => {
    state = "gone";
    return {};
  });
  fake.stream("session.attach", () => {
    const { client, incoming, outgoing } = memoryChannel();
    const send = (message: HostMessage) =>
      incoming.write(JSON.stringify(message) + "\n");
    const event = (value: Extract<HostMessage, { type: "event" }>["event"]) => {
      const entry = {
        type: "event" as const,
        v: 1 as const,
        seq: ++seq,
        at: new Date(now()).toISOString(),
        journalId: "journal",
        event: value,
      };
      entries.push(entry);
      send(entry);
    };
    let buffer = "";
    outgoing.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, end)) as ClientMessage;
        buffer = buffer.slice(end + 1);
        if (message.type === "hello") {
          send({
            type: "welcome",
            session: { eventsVersion: 1, adapter: null, engineProtocol: null },
            engine: "claude",
            sessionId: "session",
            resumed: true,
            running: true,
            sessionProtocolVersion: 2,
            replayCompleteSupported: true,
            promptReceiptSupported: true,
            hostInstanceId: "host",
            journalId: "journal",
            journalSeq: seq,
            turn: null,
            commands: [],
            settings: [],
            permissions: [],
          });
          for (const entry of entries)
            if (entry.seq > message.fromSeq) send(entry);
          send({ type: "replay_complete" });
        } else if (message.type === "prompt") {
          received.push(message);
          if (message.journalId && message.journalId !== "journal") {
            send({
              type: "error",
              id: message.id,
              message: "Prompt execution is unknown; do not resubmit.",
            });
            continue;
          }
          if (message.journalId && receipts.has(message.id)) {
            send({ type: "prompt_accepted", id: message.id });
            continue;
          }
          prompts.push(message);
          if (message.journalId) receipts.add(message.id);
          send({ type: "prompt_accepted", id: message.id });
          event({
            type: "turn",
            state: "started",
            origin: "prompt",
            text: message.text,
          });
          event({
            type: "message_chunk",
            stream: "assistant",
            part: { type: "text", text: message.text },
          });
          event({ type: "turn", state: "settled", stopReason: "end_turn" });
        } else if (message.type === "prompt_receipt") {
          send({
            type: "prompt_receipt_result",
            id: message.id,
            journalId: "journal",
            state:
              message.journalId !== "journal"
                ? "rotated"
                : receipts.has(message.id)
                  ? "accepted"
                  : "unclaimed",
          });
        } else if (message.type === "ping") send({ type: "pong" });
      }
    });
    return { info: {}, channel: client };
  });
  return {
    ...fake,
    prompts,
    received,
    entries,
    stale() {
      state = "stale";
    },
  };
}
