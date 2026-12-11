import type {
  RunnerSnapshotKind,
  SharedUiEvent,
  StreamedAgentRecord,
} from "@dispatch/shared";
import type { ReleaseInfoSnapshot } from "../release-info.js";
import type { RunnerSnapshots } from "../runners/host.js";

/** The host's report kinds and the wire's must stay the same set. */
type HostSnapshotKind = Parameters<
  Parameters<RunnerSnapshots["onChange"]>[0]
>[1];
const sameSnapshotKinds: [HostSnapshotKind] extends [RunnerSnapshotKind]
  ? [RunnerSnapshotKind] extends [HostSnapshotKind]
    ? true
    : false
  : false = true;
void sameSnapshotKinds;

import type { DiffStats } from "@dispatch/shared";

/**
 * The four members whose payloads the web client models differently — see
 * `SharedUiEvent` in `@dispatch/shared` for why each one stays per side.
 * Every other member of the stream lives in that shared union.
 */
export type UiEvent =
  | { type: "snapshot"; agents: StreamedAgentRecord[] }
  | { type: "agent.upsert"; agent: StreamedAgentRecord }
  | {
      type: "agent.diff_state_changed";
      agentId: string;
      diffStats: DiffStats | null;
    }
  | {
      type: "release.cached_info_changed";
      snapshot: ReleaseInfoSnapshot | null;
    }
  | SharedUiEvent;

/** How every route and runtime module receives the broker's `publish`. */
export type PublishUiEvent = (event: UiEvent) => void;

/** Maximum events buffered per client while its initial SSE snapshot is pending. */
export const MAX_PENDING_SNAPSHOT_EVENTS = 1000;

export class UiEventBroker {
  /** Each connected stream and the app session (tab) that opened it, if it said. */
  private clients = new Map<NodeJS.WritableStream, string | null>();
  private readonly pendingSnapshots = new Map<
    NodeJS.WritableStream,
    UiEvent[]
  >();
  private nextId = 1;
  private eventsPublished = 0;
  private writeFailures = 0;

  subscribe(
    stream: NodeJS.WritableStream,
    sessionId: string | null = null,
    options: { snapshotPending?: boolean } = {}
  ): () => void {
    this.clients.set(stream, sessionId);
    if (options.snapshotPending) this.pendingSnapshots.set(stream, []);
    return () => {
      this.clients.delete(stream);
      this.pendingSnapshots.delete(stream);
    };
  }

  /** Name the changed report, so a client rereads only what shows it. */
  watchRunnerSnapshots(snapshots: {
    onChange(
      listener: (runnerId: string, kind: RunnerSnapshotKind) => void
    ): () => void;
  }): () => void {
    return snapshots.onChange((_runnerId, kind) =>
      this.publish({ type: "runners.changed", snapshot: kind })
    );
  }

  hasConnectedClient(): boolean {
    return this.clients.size > 0;
  }

  publish(event: UiEvent): void {
    this.eventsPublished += 1;
    this.write(event);
  }

  /** Send an event only to the streams opened by these app sessions; returns how many streams took it. */
  publishToSessions(event: UiEvent, sessionIds: Iterable<string>): number {
    const targets = new Set(sessionIds);
    if (targets.size === 0) return 0;
    this.eventsPublished += 1;
    return this.write(
      event,
      undefined,
      (sessionId) => sessionId !== null && targets.has(sessionId)
    );
  }

  getMetrics(): {
    clients: number;
    eventsPublished: number;
    writeFailures: number;
  } {
    return {
      clients: this.clients.size,
      eventsPublished: this.eventsPublished,
      writeFailures: this.writeFailures,
    };
  }

  sendSnapshot(
    stream: NodeJS.WritableStream,
    agents: StreamedAgentRecord[]
  ): void {
    if (!this.clients.has(stream)) return;
    this.write({ type: "snapshot", agents }, stream);
    const pending = this.pendingSnapshots.get(stream);
    this.pendingSnapshots.delete(stream);
    for (const event of pending ?? []) this.write(event, stream);
  }

  private write(
    event: UiEvent,
    target?: NodeJS.WritableStream,
    include?: (sessionId: string | null) => boolean
  ): number {
    const payload = `id: ${this.nextId++}\ndata: ${JSON.stringify(event)}\n\n`;
    if (target) {
      target.write(payload);
      return 1;
    }

    let written = 0;
    for (const [client, sessionId] of this.clients) {
      if (include && !include(sessionId)) continue;
      if ((client as { destroyed?: boolean }).destroyed) {
        this.clients.delete(client);
        this.pendingSnapshots.delete(client);
        continue;
      }
      const pending = this.pendingSnapshots.get(client);
      if (pending) {
        if (pending.length >= MAX_PENDING_SNAPSHOT_EVENTS) {
          this.clients.delete(client);
          this.pendingSnapshots.delete(client);
          try {
            client.end();
          } catch {
            // Stream may already be closed or broken; client is already removed.
          }
          continue;
        }
        pending.push(event);
        continue;
      }

      try {
        client.write(payload);
        written += 1;
      } catch {
        this.writeFailures += 1;
        this.clients.delete(client);
        this.pendingSnapshots.delete(client);
      }
    }
    return written;
  }
}
