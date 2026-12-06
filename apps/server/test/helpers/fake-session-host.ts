import {
  RunnerCallError,
  type Infer,
  type clientMessage,
  type hostMessage,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { fakeRunner, memoryChannel } from "./fake-runner.js";

type HostMessage = Infer<typeof hostMessage>;
type ClientMessage = Infer<typeof clientMessage>;
type Event = Extract<HostMessage, { type: "event" }>["event"];
type Welcome = Extract<HostMessage, { type: "welcome" }>;
/** Persistent host state outside the replaceable carrier. Every transition is test-driven. */
export function fakeSessionHost(agentId: string, now: () => number = () => 0) {
  const fake = fakeRunner({ now });
  let state: "live" | "stale" | "gone" = "live";
  const entries: Extract<HostMessage, { type: "event" }>[] = [];
  const prompts: Extract<ClientMessage, { type: "prompt" }>[] = [];
  const received: Extract<ClientMessage, { type: "prompt" }>[] = [];
  const commands: ClientMessage[] = [];
  const receipts = new Map<string, "claimed" | "accepted">();
  const links = new Set<ReturnType<typeof memoryChannel>>();
  const observers = new Set<() => void>();
  let seq = 0;
  let openTurn: Welcome["turn"] = null;
  const snapshot: Welcome = {
    type: "welcome",
    session: { eventsVersion: 1, adapter: null, engineProtocol: null },
    engine: "claude",
    sessionId: "session",
    resumed: true,
    running: true,
    sessionProtocolVersion: 2,
    replayCompleteSupported: true,
    promptReceiptSupported: true,
    quiesceSupported: true,
    mcpInventorySupported: true,
    steeringSupported: true,
    interruptSupported: true,
    hostInstanceId: "host",
    journalId: "journal",
    journalSeq: 0,
    turn: null,
    commands: [],
    settings: [],
    permissions: [],
  };
  const controls = {
    autoSettle: true,
    offline: false,
    outbound: undefined as
      | ((message: ClientMessage, drop: () => void) => false | void)
      | undefined,
    inbound: undefined as
      | ((message: HostMessage, drop: () => void) => HostMessage | false | void)
      | undefined,
    onPrompt: undefined as
      | ((message: Extract<ClientMessage, { type: "prompt" }>) => void)
      | undefined,
    onLaunch: undefined as ((input: Req<"session.launch">) => void) | undefined,
  };
  const notify = () => {
    for (const observer of observers) observer();
  };
  /** An event barrier, never a timer or a poll. Register before releasing the scripted transition. */
  const observe = (check: () => boolean) => {
    if (check()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const observer = () => {
        if (check()) {
          observers.delete(observer);
          resolve();
        }
      };
      observers.add(observer);
    });
  };
  const sendTo = (
    link: ReturnType<typeof memoryChannel>,
    message: HostMessage
  ) => {
    const drop = () => {
      controls.offline = true;
      link.client.destroy();
    };
    const changed = controls.inbound?.(message, drop);
    if (changed !== false && !link.client.destroyed)
      link.incoming.write(JSON.stringify(changed ?? message) + "\n");
    queueMicrotask(notify);
  };
  const send = (message: HostMessage) => {
    for (const link of links) sendTo(link, message);
  };
  const event = (value: Event) => {
    const entry = {
      type: "event" as const,
      v: 1 as const,
      seq: ++seq,
      at: new Date(now()).toISOString(),
      journalId: snapshot.journalId,
      event: value,
    };
    entries.push(entry);
    if (value.type === "turn") {
      openTurn =
        value.state === "started"
          ? {
              seq,
              startedAt: entry.at,
              ...(value.source && { source: value.source }),
            }
          : null;
    }
    if (value.type === "permissions") {
      snapshot.permissions = value.requests;
      send({ type: "permissions", requests: value.requests });
    }
    send(entry);
    return entry;
  };
  const settle = () =>
    event({ type: "turn", state: "settled", stopReason: "end_turn" });
  const start = (message: Extract<ClientMessage, { type: "prompt" }>) => {
    event({
      type: "turn",
      state: "started",
      origin: "prompt",
      text: message.text,
      ...(message.source && { source: message.source }),
    });
  };
  fake.on("session.list", async () => ({
    sessions: [{ session: agentId as never, state }],
  }));
  fake.on("session.alive", async () => ({ state }));
  fake.on("session.logs", async () => ({
    text: "host ready\nprompt accepted\n",
  }));
  fake.on("session.launch", async (input) => {
    state = "live";
    snapshot.engine = input.engine;
    snapshot.resumed = !!input.resume;
    controls.onLaunch?.(input);
    return {};
  });
  fake.on("session.stop", async (input) => {
    if (input.idleOnly && openTurn)
      throw new RunnerCallError({
        code: "busy",
        message: "Turn opened before idle stop",
      });
    state = "gone";
    for (const link of links) link.client.destroy();
    return {};
  });
  fake.on("session.discard", async () => {
    state = "gone";
    return {};
  });
  fake.stream("session.attach", () => {
    if (controls.offline)
      throw new RunnerCallError({
        code: "unavailable",
        message: "Scripted carrier outage",
      });
    const link = memoryChannel();
    links.add(link);
    link.client.once("close", () => {
      links.delete(link);
      queueMicrotask(notify);
    });
    let buffer = "";
    link.outgoing.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, end)) as ClientMessage;
        buffer = buffer.slice(end + 1);
        commands.push(message);
        const drop = () => {
          controls.offline = true;
          link.client.destroy();
        };
        if (controls.outbound?.(message, drop) === false) {
          queueMicrotask(notify);
          continue;
        }
        const sendHere = (reply: HostMessage) => sendTo(link, reply);
        switch (message.type) {
          case "hello": {
            sendHere({
              ...snapshot,
              running: state === "live",
              journalSeq: seq,
              turn: openTurn,
            });
            const from =
              (message.journalId && message.journalId !== snapshot.journalId) ||
              message.fromSeq > seq
                ? 0
                : message.fromSeq;
            for (const entry of entries) if (entry.seq > from) sendHere(entry);
            sendHere({ type: "replay_complete" });
            break;
          }
          case "prompt": {
            received.push(message);
            if (
              message.journalId &&
              (message.journalId !== snapshot.journalId ||
                receipts.get(message.id) === "claimed")
            ) {
              sendHere({
                type: "error",
                id: message.id,
                message: "Prompt execution is unknown; do not resubmit.",
              });
              break;
            }
            if (message.journalId && receipts.get(message.id) === "accepted") {
              sendHere({ type: "prompt_accepted", id: message.id });
              break;
            }
            prompts.push(message);
            if (controls.onPrompt) {
              controls.onPrompt(message);
              break;
            }
            if (message.journalId) receipts.set(message.id, "accepted");
            sendHere({ type: "prompt_accepted", id: message.id });
            start(message);

            if (controls.autoSettle) {
              event({
                type: "message_chunk",
                stream: "assistant",
                part: { type: "text", text: message.text },
              });
              settle();
            }
            break;
          }
          case "prompt_receipt":
            sendHere({
              type: "prompt_receipt_result",
              id: message.id,
              journalId: snapshot.journalId!,
              state:
                message.journalId !== snapshot.journalId
                  ? "rotated"
                  : (receipts.get(message.id) ?? "unclaimed"),
            });
            break;
          case "quiesce":
            sendHere({
              type: "quiesce_result",
              id: message.id,
              state: openTurn ? "busy" : "idle",
            });
            break;
          case "shutdown": {
            if ("quiesceId" in message)
              sendHere({
                type: "quiesce_shutdown_result",
                id: message.quiesceId,
                accepted: !openTurn,
              });
            if (!openTurn || ("force" in message && message.force)) {
              state = "gone";
              link.client.end();
              link.incoming.end();
            }
            break;
          }
          case "release_quiesce":
            break;
          case "ping":
            sendHere({ type: "pong" });
            break;
          case "steer":
            sendHere({
              type: "steer_result",
              id: message.id,
              outcome: "injected",
            });
            event({
              type: "steered",
              text: message.text,
              ...(message.source && { source: message.source }),
            });
            break;
          case "interrupt":
            sendHere({ type: "interrupt_result", id: message.id });
            if (state === "live" && openTurn?.seq === message.turnSeq) settle();
            break;
          case "cancel":
            event({ type: "permissions", requests: [] });
            settle();
            break;
          case "answer_permission": {
            const request = snapshot.permissions?.find(
              (p) => p.id === message.requestId
            );
            if (
              !request ||
              (message.optionId !== null &&
                !request.options.some((o) => o.optionId === message.optionId))
            ) {
              sendHere({
                type: "error",
                id: message.id,
                message: !request
                  ? "This permission request is no longer pending."
                  : "The engine did not offer that permission choice.",
              });
              break;
            }
            snapshot.permissions = snapshot.permissions?.filter(
              (p) => p.id !== message.requestId
            );
            sendHere({ type: "permission_answered", id: message.id });
            event({
              type: "permissions",
              requests: snapshot.permissions ?? [],
            });
            settle();
            break;
          }
          case "set_config": {
            snapshot.settings = snapshot.settings.map((s) => {
              if (s.id !== message.configId) return s;
              return s.kind === "boolean"
                ? { ...s, current: message.value === "true" }
                : { ...s, current: message.value };
            });
            sendHere({
              type: "config_set",
              id: message.id,
              settings: snapshot.settings,
            });
            event({
              type: "settings",
              source: "engine",
              settings: snapshot.settings,
            });
            break;
          }
          case "mcp_inventory":
            sendHere({
              type: "mcp_inventory_result",
              id: message.id,
              result: { status: "ok", inventory: { version: 1, servers: [] } },
            });
            break;
        }
        queueMicrotask(notify);
      }
    });
    return { info: {}, channel: link.client };
  });
  return {
    ...fake,
    snapshot,
    controls,
    commands,
    prompts,
    received,
    entries,
    receipts,
    event,
    send,
    settle,
    start,
    observe,
    notify,
    rotate() {
      snapshot.journalId = "rotated";
      entries.length = 0;
      receipts.clear();
      seq = 0;
      openTurn = null;
    },
    stale() {
      state = "stale";
    },
    gone() {
      state = "gone";
    },
  };
}
