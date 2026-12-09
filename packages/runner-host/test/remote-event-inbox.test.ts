import { expect, it, vi } from "vitest";
import { RemoteEventInbox } from "../src/agents/remote/event-inbox.js";
const agentId = "agt_remote_receipt";
const journalId = "first journal";
const event = {
  type: "turn",
  agentId,
  state: "settled",
  stopReason: "end_turn",
} as const;

let seq = 0;
let pending: Parameters<RemoteEventInbox["receive"]>[1] | undefined;
const store = {
  async receive(
    _id: string,
    receipt: Parameters<RemoteEventInbox["receive"]>[1]
  ) {
    if (
      receipt.journalId !== journalId ||
      !(
        (receipt.seq === seq + 1 && !pending) ||
        (receipt.seq === seq &&
          JSON.stringify(receipt) === JSON.stringify(pending))
      )
    )
      throw new Error("Remote journal cursor or session changed");
    seq = receipt.seq;
    pending = receipt;
  },
  async projected() {
    pending = undefined;
  },
  async pending() {
    return pending;
  },
};

it("recovers the last contiguous committed payload across service restart", async () => {
  const first = new RemoteEventInbox(store);
  const input = { journalId, seq: 1, event };
  await expect(first.receive(agentId, { ...input, seq: 2 })).rejects.toThrow();
  await expect(
    first.receive(agentId, { ...input, journalId: "replaced" })
  ).rejects.toThrow();
  await first.receive(agentId, input);
  // Lost SQL reply after commit. Same receipt is idempotent, a newer event
  // cannot overwrite the pending payload.
  await first.receive(agentId, input);
  await expect(first.receive(agentId, { ...input, seq: 2 })).rejects.toThrow();
  const restarted = new RemoteEventInbox(store);
  const project = vi.fn(async () => {});
  await restarted.recover(agentId, project);
  await restarted.recover(agentId, project);
  expect(project).toHaveBeenCalledExactlyOnceWith(event);
  await restarted.receive(agentId, { ...input, seq: 2 });
  expect(seq).toBe(2);
});
