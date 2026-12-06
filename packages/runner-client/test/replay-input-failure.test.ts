import { Duplex } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { HostClient } from "../src/host-client.js";
import {
  encodeMessage,
  ndjsonDecoder,
  type ClientMessage,
} from "../src/host-framing.js";

const clients: HostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  vi.useRealTimers();
});
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const welcome = {
  type: "welcome",
  agentId: "agent",
  sessionProtocolVersion: 2,
  session: { eventsVersion: 1, adapter: null, engineProtocol: null },
  settings: [],
  commands: [],
  engine: "claude",
  sessionId: "same-session",
  resumed: true,
  running: true,
  journalId: "journal",
  journalSeq: 0,
  replayCompleteSupported: true,
  turn: null,
};
async function fixture() {
  const sockets: Duplex[] = [],
    commands: ClientMessage[] = [];
  const onGone = vi.fn(),
    onUnavailable = vi.fn(),
    onEvent = vi.fn();
  const client = new HostClient({
    agentId: "agent",
    validSource: () => true,
    fromSeq: () => 0,
    journalId: () => "journal",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    onGone: (reason, inputUnavailable) => {
      onGone(reason);
      if (inputUnavailable) onUnavailable(reason);
    },
    onEvent,
    onWelcome() {},
    openSocket: async () => {
      const decode = ndjsonDecoder<ClientMessage>();
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          for (const message of decode(chunk)) {
            commands.push(message);
            if (message.type === "hello")
              queueMicrotask(() => socket.push(encodeMessage(welcome)));
          }
          done();
        },
      });
      sockets.push(socket);
      return socket;
    },
  });
  clients.push(client);
  await client.connect(1000);
  const send = (frame: unknown) => sockets.at(-1)!.push(encodeMessage(frame));
  return { client, sockets, commands, send, onGone, onUnavailable, onEvent };
}

it.each([
  {
    type: "event",
    seq: 1,
    at: "now",
    event: {
      type: "exit",
      agentId: "agent",
      code: 0,
      signal: null,
      expected: true,
      stderrTail: "",
    },
  },
  {
    type: "event",
    v: 1,
    seq: 1,
    at: "now",
    journalId: "other",
    event: { type: "commands", agentId: "agent", commands: [] },
  },
  null,
])(
  "terminates invalid replay without forwarding it or retrying",
  async (frame) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture();
    f.send(frame);
    await flush();
    expect(f.onUnavailable).toHaveBeenCalledOnce();
    expect(f.onGone).toHaveBeenCalledWith(
      "Agent connection failed. Restart the agent and retry."
    );
    expect(f.onEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sockets).toHaveLength(1);
  }
);

it("fails after exactly three incomplete replays, even though every reconnect welcomes successfully", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = await fixture();
  for (let failure = 1; failure <= 3; failure++) {
    expect(f.client.canDeliverInput()).toBe(false);
    f.client.replay();
    await flush();
    expect(f.onUnavailable).toHaveBeenCalledTimes(failure === 3 ? 1 : 0);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
  }
  expect(f.sockets).toHaveLength(3);
  expect(f.onGone).toHaveBeenCalledOnce();
});

it("recovers before the budget and sends the prompt exactly once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = await fixture();
  for (let failure = 0; failure < 2; failure++) {
    f.client.replay();
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    await flush();
  }
  f.send({ type: "replay_complete" });
  await flush();
  expect(f.client.canDeliverInput()).toBe(true);
  const delivered = f.client.prompt("p1", "keep my text");
  await flush();
  f.send({ type: "prompt_accepted", id: "p1" });
  await expect(delivered).resolves.toBe("accepted");
  expect(f.commands.filter((c) => c.type === "prompt")).toHaveLength(1);
  expect(f.onUnavailable).not.toHaveBeenCalled();
});

it("never replays a sent prompt whose acknowledgement is lost to invalid input", async () => {
  const f = await fixture();
  f.send({ type: "replay_complete" });
  await flush();
  const delivered = f.client.prompt("p1", "keep my text");
  const outcome = expect(delivered).rejects.toThrow("execution is unknown");
  f.send({ type: "event", seq: 1, event: { type: "config" } });
  await outcome;
  expect(f.commands.filter((c) => c.type === "prompt")).toHaveLength(1);
});

it.each([false, true])(
  "only new validated replay positions reset the failure budget (progress=%s)",
  async (progress) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture();
    for (let attempt = 1; attempt <= 3; attempt++) {
      f.send({
        type: "event",
        v: 1,
        seq: progress ? attempt : 1,
        at: "now",
        journalId: "journal",
        event: { type: "commands", agentId: "agent", commands: [] },
      });
      await flush();
      f.client.replay();
      await flush();
      await vi.advanceTimersByTimeAsync(500);
      await flush();
    }
    expect(f.onUnavailable).toHaveBeenCalledTimes(progress ? 0 : 1);
  }
);

it("terminates malformed JSON instead of silently dropping the frame", async () => {
  const f = await fixture();
  f.sockets.at(-1)!.push("not-json\n");
  await flush();
  expect(f.onUnavailable).toHaveBeenCalledOnce();
  expect(f.onEvent).not.toHaveBeenCalled();
});
