import { isDeepStrictEqual } from "node:util";
import {
  array,
  engineLogin,
  githubAccount,
  runnerSignInEvent,
} from "@dispatch/runner-protocol/contract";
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
  | "github-login"
  | "engine-logins"
  | "engines"
  | "engine-status"
  | "model-catalogs"
  | "plugins"
  | "github"
  | "health"
  | "pull-requests";

type Entry = { value: unknown; at: Date };

export type RunnerSnapshotView = {
  githubLogin?: unknown;
  engineLogins?: unknown;
  engines?: unknown;
  engineStatus?: unknown;
  modelCatalogs?: unknown;
  plugins?: unknown;
  github?: unknown;
  /** When the newest of these was reported. */
  reportedAt?: string;
};

/** The snapshot key for an engine scope: Local's wire ID, else the runner's. */
export function snapshotRunnerId(scope: EngineScope): string {
  return scope.runnerId;
}

/** Device challenges are live connection state, never credentials stored at rest. */
function durableValue(kind: RunnerSnapshotKind, value: unknown): unknown {
  if (kind === "engine-logins" && array(engineLogin).check(value))
    return value.filter(
      (login) => !["starting", "waiting", "verifying"].includes(login.status)
    );
  if (
    kind === "github" &&
    githubAccount.check(value) &&
    value.status === "pending"
  )
    return undefined;
  if (
    kind === "github-login" &&
    runnerSignInEvent.check(value) &&
    value.type === "github_login_update" &&
    (value.phase === "starting" || value.phase === "waiting")
  )
    return undefined;
  return value;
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
      const value = durableValue(row.kind, row.value);
      if (value === undefined) continue;
      this.slot(row.runner_id).set(row.kind, {
        value,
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
    const previous = this.get(runnerId, kind);
    this.slot(runnerId).set(kind, { value, at });
    const previousJson = JSON.stringify(previous);
    const currentJson = JSON.stringify(value);
    // JSONB can reorder keys; equivalent replay must not notify the UI again.
    const unchanged =
      previousJson === currentJson ||
      (previousJson !== undefined &&
        currentJson !== undefined &&
        isDeepStrictEqual(JSON.parse(previousJson), JSON.parse(currentJson)));
    if (!unchanged)
      for (const listener of this.listeners) listener(runnerId, kind);
    const durable = durableValue(kind, value);
    if (durable === undefined) return;
    const key = `${runnerId}\0${kind}`;
    const json = JSON.stringify(durable);
    if (this.written.get(key) === json) return;
    this.written.set(key, json);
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

  /** A disconnected/replaced runner must replay any still-live challenges itself. */
  clearPendingSignIns(runnerId: string): void {
    const slot = this.entries.get(runnerId);
    if (!slot) return;
    for (const kind of ["engine-logins", "github-login", "github"] as const) {
      const entry = slot.get(kind);
      if (!entry) continue;
      const durable = durableValue(kind, entry.value);
      if (durable === undefined) {
        slot.delete(kind);
        for (const listener of this.listeners) listener(runnerId, kind);
      } else if (JSON.stringify(durable) !== JSON.stringify(entry.value))
        this.set(runnerId, kind, durable);
    }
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
      ...(slot.has("github-login") && { githubLogin: value("github-login") }),
      ...(slot.has("engine-logins") && {
        engineLogins: value("engine-logins"),
      }),
      ...(slot.has("engines") && { engines: value("engines") }),
      ...(slot.has("engine-status") && {
        engineStatus: value("engine-status"),
      }),
      ...(slot.has("model-catalogs") && {
        modelCatalogs: value("model-catalogs"),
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
