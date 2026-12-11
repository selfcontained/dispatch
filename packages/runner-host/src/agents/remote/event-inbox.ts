import { hostEvent } from "@dispatch/runner-protocol/contract";
import type { DriverEvent } from "@dispatch/runner-protocol/host";

type Receipt = { journalId: string; seq: number; event: DriverEvent };

/** Controller-owned storage; the runner layer never names product tables. */
export interface EventInboxStore {
  receive(agentId: string, receipt: Receipt): Promise<void>;
  projected(agentId: string, journalId: string, seq: number): Promise<void>;
  pending(agentId: string): Promise<Receipt | undefined>;
}
export class RemoteEventInbox {
  constructor(private readonly store: EventInboxStore) {}
  receive(agentId: string, receipt: Receipt) {
    return this.store.receive(agentId, receipt);
  }
  projected(agentId: string, journalId: string, seq: number) {
    return this.store.projected(agentId, journalId, seq);
  }
  async recover(
    agentId: string,
    project: (event: DriverEvent) => Promise<void>
  ): Promise<void> {
    const pending = await this.store.pending(agentId);
    if (!pending) return;
    if (hostEvent.check(pending.event)) await project(pending.event);
    else console.warn("Cleared invalid pending runner event", { agentId });
    await this.projected(agentId, pending.journalId, pending.seq);
  }
}
