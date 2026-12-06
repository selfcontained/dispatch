import type { EngineScope } from "@dispatch/runner-protocol/engine-management";
import type { Pool } from "pg";

/**
 * What each runner last reported about itself, Local included: the UI's one
 * read source for runner details. Screens render from it instead of asking a
 * runner when they open; the runner's pushes, the periodic refresh and
 * explicit actions keep it current, and it outlives disconnects and server
 * restarts.
 */
export type RunnerSnapshotKind =
  | "engines"
  | "engine-status"
  | "plugins"
  | "github"
  | "health"
  | "pull-requests";

type Entry = { value: unknown; at: Date };

export type RunnerSnapshotView = {
  engines?: unknown;
  engineStatus?: unknown;
  plugins?: unknown;
  github?: unknown;
  /** When the newest of these was reported. */
  reportedAt?: string;
};

/** The snapshot key for an engine scope: Local's wire ID, else the runner's. */
export function snapshotRunnerId(scope: EngineScope): string {
  return scope.runnerId;
}

export class RunnerSnapshots {
  private readonly entries = new Map<string, Map<RunnerSnapshotKind, Entry>>();
  /** The last JSON written per key, so unchanged reports skip the database. */
  private readonly written = new Map<string, string>();
  private closing = false;
  private abandoned = false;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<
    (runnerId: string, kind: RunnerSnapshotKind) => void
  >();

  constructor(
    private readonly pool: Pick<Pool, "query"> | null,
    private readonly log: { warn(...args: unknown[]): void } = console
  ) {}

  async load(): Promise<void> {
    if (!this.pool) return;
    const { rows } = await this.pool.query<{
      runner_id: string;
      kind: RunnerSnapshotKind;
      value: unknown;
      received_at: Date;
    }>("SELECT runner_id, kind, value, received_at FROM runner_snapshots");
    for (const row of rows) {
      // A report that arrived while loading is newer than the stored one.
      if (this.entries.get(row.runner_id)?.has(row.kind)) continue;
      this.slot(row.runner_id).set(row.kind, {
        value: row.value,
        at: row.received_at,
      });
      this.written.set(
        `${row.runner_id}\0${row.kind}`,
        JSON.stringify(row.value)
      );
    }
  }

  get<T>(runnerId: string, kind: RunnerSnapshotKind): T | undefined {
    return this.entries.get(runnerId)?.get(kind)?.value as T | undefined;
  }

  at(runnerId: string, kind: RunnerSnapshotKind): Date | undefined {
    return this.entries.get(runnerId)?.get(kind)?.at;
  }

  /** Record a report; unchanged values only move the timestamp in memory. */
  set(runnerId: string, kind: RunnerSnapshotKind, value: unknown): void {
    if (this.closing) return;
    const at = new Date();
    this.slot(runnerId).set(kind, { value, at });
    const key = `${runnerId}\0${kind}`;
    const json = JSON.stringify(value);
    if (this.written.get(key) === json) return;
    this.written.set(key, json);
    for (const listener of this.listeners) listener(runnerId, kind);
    if (!this.pool) return;
    const pool = this.pool;
    this.writes = this.writes
      .then(() =>
        this.abandoned
          ? undefined
          : pool.query(
              `INSERT INTO runner_snapshots (runner_id, kind, value, received_at)
           VALUES ($1, $2, $3::jsonb, $4)
           ON CONFLICT (runner_id, kind)
           DO UPDATE SET value = EXCLUDED.value, received_at = EXCLUDED.received_at`,
              [runnerId, kind, json, at]
            )
      )
      .catch((error) => {
        // A later report retries the write.
        this.written.delete(key);
        this.log.warn("Could not store a runner snapshot", error);
      });
  }

  /** Change a stored value in place, e.g. after a launch proves it stale. */
  update<T>(
    runnerId: string,
    kind: RunnerSnapshotKind,
    change: (value: T) => T
  ): void {
    const current = this.get<T>(runnerId, kind);
    if (current !== undefined) this.set(runnerId, kind, change(current));
  }

  view(runnerId: string): RunnerSnapshotView | undefined {
    const slot = this.entries.get(runnerId);
    if (!slot?.size) return undefined;
    // Health is reported beside the snapshot (`health`, `healthReceivedAt`).
    let newest = 0;
    for (const [kind, entry] of slot)
      if (kind !== "health") newest = Math.max(newest, entry.at.getTime());
    if (!newest) return undefined;
    const value = (kind: RunnerSnapshotKind) => slot.get(kind)?.value;
    return {
      ...(slot.has("engines") && { engines: value("engines") }),
      ...(slot.has("engine-status") && {
        engineStatus: value("engine-status"),
      }),
      ...(slot.has("plugins") && { plugins: value("plugins") }),
      ...(slot.has("github") && { github: value("github") }),
      reportedAt: new Date(newest).toISOString(),
    };
  }

  /** Subscribe to changed values; returns the unsubscribe. */
  onChange(
    listener: (runnerId: string, kind: RunnerSnapshotKind) => void
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async forget(runnerIds: readonly string[]): Promise<void> {
    for (const id of runnerIds) {
      this.entries.delete(id);
      for (const key of this.written.keys())
        if (key.startsWith(`${id}\0`)) this.written.delete(key);
    }
    await this.writes;
    await this.pool?.query(
      "DELETE FROM runner_snapshots WHERE runner_id = ANY($1::text[])",
      [runnerIds]
    );
  }

  /** Settles once every write so far has reached the database. */
  flush(): Promise<unknown> {
    return this.writes;
  }

  /** Refuse late reports and drain writes while the database is still available. */
  async close(timeoutMs: number): Promise<boolean> {
    this.closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = await Promise.race([
        this.flush().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
      if (!settled) this.abandoned = true;
      return settled;
    } finally {
      clearTimeout(timer);
    }
  }

  private slot(runnerId: string) {
    let slot = this.entries.get(runnerId);
    if (!slot) {
      slot = new Map();
      this.entries.set(runnerId, slot);
    }
    return slot;
  }
}

type StoredEngine = {
  id: string;
  label?: string;
  installed?: boolean;
  signedIn?: boolean | null;
  version?: string | null;
  detail?: string;
  compatibilityError?: string;
  actions?: string[];
};

/**
 * The runners' last reports as a launch uses them: names for a failure's
 * message, and the correction a failed start proves. Keyed by runner ID
 * alone, whichever runner it is.
 */
export function runnerReports(
  snapshots: Pick<RunnerSnapshots, keyof RunnerSnapshots>,
  list: () => Promise<Array<{ id: string; name: string }>>
): {
  names(
    runnerId: string,
    engine: string
  ): Promise<{ runnerName: string; engineName: string }>;
  stale(failure: {
    kind:
      | "engine_missing"
      | "signed_out"
      | "incompatible"
      | "runner_unavailable";
    engine: string;
    runnerId: string;
    detail: string;
  }): void;
} {
  return {
    async names(runnerId, engine) {
      const runner =
        (await list()).find((candidate) => candidate.id === runnerId)?.name ??
        runnerId;
      const label = snapshots
        .get<StoredEngine[]>(runnerId, "engines")
        ?.find((entry) => entry.id === engine)?.label;
      return { runnerName: runner, engineName: label ?? engine };
    },
    stale({ kind, engine, runnerId, detail }) {
      const correct = (entry: StoredEngine): StoredEngine => {
        if (entry.id !== engine) return entry;
        if (kind === "engine_missing")
          return {
            ...entry,
            installed: false,
            signedIn: null,
            version: null,
            detail: undefined,
            actions: entry.actions?.some(
              (action) => action === "install" || action === "update"
            )
              ? ["install"]
              : [],
          };
        if (kind === "signed_out")
          return { ...entry, signedIn: false, detail: undefined };
        if (kind === "incompatible")
          return { ...entry, compatibilityError: detail };
        return entry;
      };
      // An unreachable runner says so through its connection, not its report.
      if (kind === "runner_unavailable") return;
      snapshots.update<StoredEngine[]>(runnerId, "engines", (entries) =>
        entries.map(correct)
      );
      snapshots.update<StoredEngine[]>(runnerId, "engine-status", (entries) =>
        entries.map(correct)
      );
    },
  };
}
