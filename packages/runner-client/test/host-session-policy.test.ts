import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostClient } from "../src/host-client.js";
import {
  encodeMessage,
  ndjsonDecoder,
  type ClientMessage,
} from "../src/host-framing.js";

const clients: HostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

/** Every current host has the same strict behavior; only old binaries differ. */
const hosts = [
  {
    name: "main-release host",
    advertised: undefined,
    journal: false,
    gaps: true,
    connectedInput: true,
    recovery: false,
  },
  {
    name: "built-in host",
    advertised: 2,
    journal: true,
    gaps: false,
    connectedInput: false,
    recovery: true,
  },
  {
    name: "supervised enrolled host",
    advertised: 2,
    journal: true,
    gaps: false,
    connectedInput: false,
    recovery: true,
  },
];

async function fixture(protocolVersion: number | undefined) {
  const commands: ClientMessage[] = [];
  let acceptPrompts = true;
  const deadline = vi.fn(() => Date.now() + 100);
  const decode = ndjsonDecoder<ClientMessage>();
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      for (const command of decode(chunk)) {
        commands.push(command);
        if (command.type === "hello")
          queueMicrotask(() => {
            socket.push(
              encodeMessage({
                type: "welcome",
                agentId: "session",
                engine: "claude",
                sessionId: "engine-session",
                resumed: false,
                running: true,
                journalId: "journal",
                journalSeq: 0,
                turn: null,
                commands: [],
                ...(protocolVersion && {
                  sessionProtocolVersion: protocolVersion as 2,
                }),
              })
            );
          });
        if (command.type === "prompt" && acceptPrompts)
          queueMicrotask(() =>
            socket.push(
              encodeMessage({ type: "prompt_accepted", id: command.id })
            )
          );
      }
      callback();
    },
  });
  const client = new HostClient({
    agentId: "session",
    validSource: () => true,
    openSocket: async () => socket,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fromSeq: () => 0,
    journalId: () => null,
    onEvent() {},
    onWelcome() {},
    onGone() {},
    updateDeadline: deadline,
  });
  clients.push(client);
  await client.connect(1000);
  return {
    client,
    socket,
    commands,
    deadline,
    holdPrompts() {
      acceptPrompts = false;
    },
  };
}

for (const host of hosts)
  describe(host.name, () => {
    it("preserves prompt journal requirements and sequence-gap policy", async () => {
      const { client, commands } = await fixture(host.advertised);
      await expect(client.prompt("prompt", "hello")).resolves.toBe("accepted");
      const prompt = commands.find((command) => command.type === "prompt")!;
      expect("journalId" in prompt).toBe(host.journal);
      if (host.journal) expect(prompt).toMatchObject({ journalId: "journal" });
      expect(client.acceptsJournalSequence(4, 5)).toBe(true);
      expect(client.acceptsJournalSequence(4, 8)).toBe(host.gaps);
    });
    it("preserves connected versus replay-ready input and attachment semantics", async () => {
      const { client } = await fixture(host.advertised);
      vi.spyOn(client, "isReady").mockReturnValue(false);
      expect(client.canDeliverInput()).toBe(host.connectedInput);
      expect(client.canReuseAttachment()).toBe(host.connectedInput);
      expect(Boolean(client.attachedWelcome())).toBe(host.connectedInput);
    });
    it("preserves acknowledgement-loss handling on disconnect", async () => {
      const { client, socket, deadline, holdPrompts } = await fixture(
        host.advertised
      );
      holdPrompts();
      const result = client.prompt("pending", "hello").catch((error) => error);
      socket.destroy();
      const error = await result;
      expect(error.message).toBe(
        host.recovery
          ? "Runner connection dropped before acknowledgement; execution is unknown."
          : "the agent host connection closed"
      );
      expect(deadline).toHaveBeenCalledTimes(host.recovery ? 1 : 0);
    });
  });

it.each([1, 2] as const)(
  "reconnects without cursor advance after a pre-welcome event (protocol %s)",
  async (protocolVersion) => {
    let cursor = 10;
    const applied: number[] = [];
    const hellos: number[] = [];
    let connection = 0;
    const client = new HostClient({
      agentId: "session",
      validSource: () => true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      fromSeq: () => cursor,
      journalId: () => "journal",
      onEvent(entry) {
        expect(entry.seq).toBe(cursor + 1);
        expect(entry.event.agentId).toBe("session");
        cursor = entry.seq;
        applied.push(entry.seq);
      },
      onWelcome() {},
      onGone() {},
      openSocket: async () => {
        const attempt = ++connection;
        const decode = ndjsonDecoder<ClientMessage>();
        const socket = new Duplex({
          read() {},
          write(chunk, _encoding, callback) {
            for (const command of decode(chunk)) {
              if (command.type !== "hello") continue;
              hellos.push(command.fromSeq);
              queueMicrotask(() => {
                if (attempt === 1) {
                  socket.push(
                    encodeMessage({
                      type: "event",
                      seq: 50,
                      at: new Date().toISOString(),
                      journalId: "foreign",
                      event: {
                        type: "config",
                        agentId: "foreign",
                        options: [],
                      },
                    })
                  );
                  return;
                }
                socket.push(
                  encodeMessage({
                    type: "welcome",
                    sessionProtocolVersion: protocolVersion,
                    agentId: "session",
                    engine: "claude",
                    sessionId: "engine",
                    resumed: true,
                    running: true,
                    journalId: "journal",
                    journalSeq: 50,
                    turn: null,
                    commands: [],
                    replayCompleteSupported: true,
                  })
                );
                for (let seq = 11; seq <= 50; seq++)
                  socket.push(
                    encodeMessage({
                      type: "event",
                      seq,
                      at: new Date().toISOString(),
                      journalId: "journal",
                      event: {
                        type: "config",
                        agentId: "session",
                        options: [],
                      },
                    })
                  );
                socket.push(
                  encodeMessage({
                    type: "replay_complete",
                    journalId: "journal",
                    seq: 50,
                  })
                );
              });
            }
            callback();
          },
        });
        return socket;
      },
    });
    clients.push(client);
    await client.connect(2000, () => false, true);
    expect(hellos.slice(0, 2)).toEqual([10, 10]);
    expect(applied).toEqual(Array.from({ length: 40 }, (_, i) => i + 11));
    expect(cursor).toBe(50);
    expect(client.isReady()).toBe(true);
  }
);
