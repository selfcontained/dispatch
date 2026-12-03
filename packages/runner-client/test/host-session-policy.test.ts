import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JOURNALED_HOST_SESSION_POLICY,
  LEGACY_HOST_SESSION_POLICY,
  type HostSessionPolicy,
} from "@dispatch/runner-protocol/host";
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

/** These expected policies record the pre-negotiation behavior, not the new constants. */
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
    advertised: LEGACY_HOST_SESSION_POLICY,
    journal: false,
    gaps: true,
    connectedInput: true,
    recovery: false,
  },
  {
    name: "supervised enrolled host",
    advertised: JOURNALED_HOST_SESSION_POLICY,
    journal: true,
    gaps: false,
    connectedInput: false,
    recovery: true,
  },
];

async function fixture(policy: Readonly<HostSessionPolicy> | undefined) {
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
                ...(policy && { sessionPolicy: policy }),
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
      expect(Boolean(client.nativeWelcome())).toBe(host.connectedInput);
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
