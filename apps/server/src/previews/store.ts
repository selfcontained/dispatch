/**
 * Durable state for managed previews: the logical `previews` rows and the
 * `preview_port_quarantine` ledger of every proxy port ever bound.
 */
import type { Pool } from "pg";
import { previewOpenUrl, type PreviewMetadata } from "@dispatch/shared";
import { newPreviewId } from "./targets.js";

export type PreviewLease = { pid: number; startTime: string };

export type PreviewRecord = {
  id: string;
  agentId: string;
  runnerId: string;
  runnerLabel: string | null;
  host: string;
  port: number;
  path: string;
  title: string;
  status: "open" | "closed";
  lease: PreviewLease | null;
  postRequestId: string | null;
  postedBlockId: string | null;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
};

type Row = {
  id: string;
  agent_id: string;
  runner_id: string;
  runner_label: string | null;
  target_host: string;
  target_port: number;
  target_path: string;
  title: string;
  status: "open" | "closed";
  listener_pid: number | null;
  listener_started_at: string | null;
  post_request_id: string | null;
  posted_block_id: string | null;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
};

const LABEL = `(SELECT name FROM runner_registrations r WHERE r.id = previews.runner_id) AS runner_label`;
const COLUMNS = `previews.*, ${LABEL}`;

function toRecord(row: Row): PreviewRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    runnerId: row.runner_id,
    runnerLabel: row.runner_label ?? null,
    host: row.target_host,
    port: row.target_port,
    path: row.target_path,
    title: row.title,
    status: row.status,
    lease:
      row.listener_pid !== null && row.listener_started_at !== null
        ? { pid: row.listener_pid, startTime: row.listener_started_at }
        : null,
    postRequestId: row.post_request_id,
    postedBlockId: row.posted_block_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

export function previewMetadata(record: PreviewRecord): PreviewMetadata {
  return {
    id: record.id,
    agentId: record.agentId,
    runnerId: record.runnerId,
    runnerLabel: record.runnerLabel,
    title: record.title,
    port: record.port,
    path: record.path,
    status: record.status,
    openUrl: previewOpenUrl(record.id),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    closedAt: record.closedAt ? record.closedAt.toISOString() : null,
  };
}

/** What a stream card stores about a preview when it is posted. */
export function previewSnapshot(record: PreviewRecord) {
  const openUrl = previewOpenUrl(record.id);
  return {
    type: "preview" as const,
    previewId: record.id,
    title: record.title,
    port: record.port,
    path: record.path,
    runnerLabel: record.runnerLabel,
    openUrl,
    url: openUrl,
    status: record.status,
  };
}

/** The lease pinning seam the proxy needs (an in-memory one serves tests). */
export interface PreviewLeaseStore {
  get(id: string): Promise<PreviewRecord | null>;
  /**
   * Pin `lease` as the preview's listener when none is pinned yet. Returns
   * the lease now pinned (this one or a concurrent winner's), or null when
   * the preview is closed or gone.
   */
  pinLease(id: string, lease: PreviewLease): Promise<PreviewLease | null>;
}

/** The persisted proxy-port ledger. */
export interface PortQuarantineStore {
  /**
   * Record `port` as actively serving `previewId`, unless it is active for
   * another listener or still inside its cooldown. True when claimed.
   */
  claimPort(port: number, previewId: string): Promise<boolean>;
  /** The port stopped serving: quarantine it from now. */
  releasePort(port: number): Promise<void>;
  /** Drop quarantine rows older than the cooldown. */
  prune(): Promise<void>;
  /** Startup: every row still `active` was left by a crash. */
  reconcileOrphans(): Promise<number>;
}

export const PORT_QUARANTINE_MS = 24 * 60 * 60 * 1000;

export class PreviewStore implements PreviewLeaseStore, PortQuarantineStore {
  constructor(
    private readonly pool: Pool,
    private readonly cooldownMs = PORT_QUARANTINE_MS
  ) {}

  async get(id: string): Promise<PreviewRecord | null> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM previews WHERE id = $1`,
      [id]
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async getMany(ids: readonly string[]): Promise<PreviewRecord[]> {
    if (!ids.length) return [];
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM previews WHERE id = ANY($1::text[])`,
      [ids]
    );
    return rows.map(toRecord);
  }

  async listOpen(filter: { agentId?: string; runnerId?: string } = {}) {
    const clauses = ["status = 'open'"];
    const params: unknown[] = [];
    if (filter.agentId) {
      params.push(filter.agentId);
      clauses.push(`agent_id = $${params.length}`);
    }
    if (filter.runnerId) {
      params.push(filter.runnerId);
      clauses.push(`runner_id = $${params.length}`);
    }
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM previews WHERE ${clauses.join(" AND ")} ORDER BY created_at`,
      params
    );
    return rows.map(toRecord);
  }

  /**
   * Open (or refresh) the agent's preview of one target in one statement:
   * the partial unique index makes concurrent opens of the same target land
   * on one row. Returns whether a new id was minted. Reopening clears the
   * pinned listener: the agent is vouching for whatever serves the port now
   * (a restarted dev server), and the next dial re-checks and pins it.
   */
  async upsertOpen(input: {
    agentId: string;
    runnerId: string;
    host: string;
    port: number;
    path: string;
    title: string;
  }): Promise<{ record: PreviewRecord; created: boolean }> {
    const { rows } = await this.pool.query<Row & { inserted: boolean }>(
      `INSERT INTO previews
         (id, agent_id, runner_id, target_host, target_port, target_path, title)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (agent_id, runner_id, target_host, target_port)
         WHERE status = 'open'
       DO UPDATE SET target_path = EXCLUDED.target_path,
                     title = EXCLUDED.title,
                     listener_pid = NULL,
                     listener_started_at = NULL,
                     updated_at = NOW()
       RETURNING ${COLUMNS}, (xmax = 0) AS inserted`,
      [
        newPreviewId(),
        input.agentId,
        input.runnerId,
        input.host,
        input.port,
        input.path,
        input.title,
      ]
    );
    const row = rows[0]!;
    return { record: toRecord(row), created: row.inserted };
  }

  /** Update title/path of an open preview in place. */
  async updateOpen(
    id: string,
    patch: { title: string; path: string }
  ): Promise<PreviewRecord | null> {
    const { rows } = await this.pool.query<Row>(
      `UPDATE previews SET title = $2, target_path = $3, updated_at = NOW()
        WHERE id = $1 AND status = 'open'
        RETURNING ${COLUMNS}`,
      [id, patch.title, patch.path]
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async pinLease(
    id: string,
    lease: PreviewLease
  ): Promise<PreviewLease | null> {
    const pinned = await this.pool.query<Row>(
      `UPDATE previews
          SET listener_pid = $2, listener_started_at = $3, updated_at = NOW()
        WHERE id = $1 AND status = 'open' AND listener_pid IS NULL
        RETURNING ${COLUMNS}`,
      [id, lease.pid, lease.startTime]
    );
    if (pinned.rows[0]) return toRecord(pinned.rows[0]).lease;
    const current = await this.get(id);
    return current?.status === "open" ? current.lease : null;
  }

  /**
   * Claim the auto-post for `requestId`. False when that request already
   * posted a card that still exists, or another call holds a fresh claim on
   * it (posting right now). A claim left by a crashed call goes stale after
   * `staleMs` and can be retaken.
   */
  async claimPost(
    id: string,
    requestId: string,
    staleMs = 60_000
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE previews
          SET post_request_id = $2, posted_block_id = NULL, post_claimed_at = NOW()
        WHERE id = $1 AND status = 'open'
          AND (
            post_request_id IS DISTINCT FROM $2
            OR (posted_block_id IS NULL
                AND (post_claimed_at IS NULL
                     OR post_claimed_at < NOW() - make_interval(secs => $3::double precision / 1000)))
            OR (posted_block_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.id::text = previews.posted_block_id))
          )`,
      [id, requestId, staleMs]
    );
    return (rowCount ?? 0) > 0;
  }

  /** Drop an in-flight claim whose post failed, so a retry can post. */
  async releasePostClaim(id: string, requestId: string): Promise<void> {
    await this.pool.query(
      `UPDATE previews SET post_request_id = NULL, post_claimed_at = NULL
        WHERE id = $1 AND post_request_id = $2 AND posted_block_id IS NULL`,
      [id, requestId]
    );
  }

  async markPosted(
    id: string,
    requestId: string,
    blockId: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE previews SET posted_block_id = $3
        WHERE id = $1 AND post_request_id = $2`,
      [id, requestId, blockId]
    );
  }

  async blockExists(blockId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      "SELECT 1 FROM blocks WHERE id = $1::uuid",
      [blockId]
    );
    return (rowCount ?? 0) > 0;
  }

  /** Close every open preview matching the filter; returns those closed. */
  async close(filter: {
    id?: string;
    agentIds?: readonly string[];
    runnerId?: string;
    /** Close previews whose agent row is gone or archiving. */
    orphaned?: boolean;
    /** Close previews on revoked or unknown runners. */
    revokedRunners?: boolean;
  }): Promise<PreviewRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.id) {
      params.push(filter.id);
      clauses.push(`id = $${params.length}`);
    }
    if (filter.agentIds) {
      if (!filter.agentIds.length) return [];
      params.push(filter.agentIds);
      clauses.push(`agent_id = ANY($${params.length}::text[])`);
    }
    if (filter.runnerId) {
      params.push(filter.runnerId);
      clauses.push(`runner_id = $${params.length}`);
    }
    if (filter.orphaned)
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = previews.agent_id AND a.status <> 'archiving')`
      );
    if (filter.revokedRunners)
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM runner_registrations r WHERE r.id = previews.runner_id AND r.revoked_at IS NULL)`
      );
    if (!clauses.length) throw new Error("close() needs a filter");
    const { rows } = await this.pool.query<Row>(
      `UPDATE previews
          SET status = 'closed', closed_at = NOW(), updated_at = NOW()
        WHERE status = 'open' AND (${clauses.join(" OR ")})
        RETURNING ${COLUMNS}`,
      params
    );
    return rows.map(toRecord);
  }

  /**
   * Rewrite the display snapshot of every stored card for this preview.
   * Returns the blocks touched so their entries can be republished.
   */
  async refreshSnapshots(
    record: PreviewRecord
  ): Promise<Array<{ id: string; streamId: string }>> {
    const snapshot = previewSnapshot(record);
    const { rows } = await this.pool.query<{ id: string; stream_id: string }>(
      `UPDATE blocks b
          SET attachments = (
                SELECT jsonb_agg(
                         CASE WHEN a->>'type' = 'preview' AND a->>'previewId' = $1
                                   -- Closed is terminal: a stale open snapshot
                                   -- racing a close must not reopen the card.
                                   AND a->>'status' IS DISTINCT FROM 'closed'
                              THEN a || $2::jsonb ELSE a END
                         ORDER BY ord)
                  FROM jsonb_array_elements(b.attachments) WITH ORDINALITY AS t(a, ord)),
              updated_at = NOW()
        WHERE b.attachments @> jsonb_build_array(jsonb_build_object('previewId', $1::text))
          AND NOT b.attachments @> jsonb_build_array(
                jsonb_build_object('previewId', $1::text, 'status', 'closed'))
          -- Only cards whose snapshot changes: a repeat open with nothing new
          -- rewrites and republishes nothing.
          AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(b.attachments) AS c(a)
                 WHERE a->>'type' = 'preview' AND a->>'previewId' = $1
                   AND a->>'status' IS DISTINCT FROM 'closed'
                   AND NOT a @> $2::jsonb)
        RETURNING b.id, b.stream_id`,
      [record.id, JSON.stringify(snapshot)]
    );
    return rows.map((row) => ({ id: row.id, streamId: row.stream_id }));
  }

  /**
   * The agent's most recent posted card for a still-open preview it owns,
   * filtered before the bound so closed or legacy cards never hide it.
   */
  async currentPosted(agentId: string): Promise<PreviewRecord | null> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS}
         FROM blocks b
         CROSS JOIN LATERAL jsonb_array_elements(b.attachments) WITH ORDINALITY AS t(a, ord)
         JOIN previews ON previews.id = t.a->>'previewId'
        WHERE b.author_kind = 'agent' AND b.author_agent_id = $1
          AND b.attachments @> '[{"type":"preview"}]'::jsonb
          AND t.a->>'type' = 'preview'
          AND previews.agent_id = $1 AND previews.status = 'open'
        ORDER BY b.created_at DESC, b.id DESC, t.ord DESC
        LIMIT 1`,
      [agentId]
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  // ── Port quarantine ───────────────────────────────────────────────

  async claimPort(port: number, previewId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO preview_port_quarantine (port, preview_id, status, bound_at, released_at)
       VALUES ($1, $2, 'active', NOW(), NULL)
       ON CONFLICT (port) DO UPDATE
         SET preview_id = EXCLUDED.preview_id, status = 'active',
             bound_at = NOW(), released_at = NULL
         WHERE preview_port_quarantine.status = 'quarantined'
           AND preview_port_quarantine.released_at < NOW() - make_interval(secs => $3::double precision / 1000)`,
      [port, previewId, this.cooldownMs]
    );
    return (rowCount ?? 0) > 0;
  }

  async releasePort(port: number): Promise<void> {
    await this.pool.query(
      `UPDATE preview_port_quarantine
          SET status = 'quarantined', released_at = NOW()
        WHERE port = $1 AND status = 'active'`,
      [port]
    );
  }

  async prune(): Promise<void> {
    await this.pool.query(
      `DELETE FROM preview_port_quarantine
        WHERE status = 'quarantined'
          AND released_at < NOW() - make_interval(secs => $1::double precision / 1000)`,
      [this.cooldownMs]
    );
  }

  /** Forget closed previews long past (their cards read as closed links). */
  async pruneClosed(olderThanMs = 30 * 24 * 60 * 60 * 1000): Promise<void> {
    await this.pool.query(
      `DELETE FROM previews
        WHERE status = 'closed'
          AND closed_at < NOW() - make_interval(secs => $1::double precision / 1000)`,
      [olderThanMs]
    );
  }

  async reconcileOrphans(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `UPDATE preview_port_quarantine
          SET status = 'quarantined', released_at = NOW()
        WHERE status = 'active'`
    );
    return rowCount ?? 0;
  }

  /** For tests and diagnostics. */
  async quarantine(): Promise<
    Array<{ port: number; previewId: string; status: string }>
  > {
    const { rows } = await this.pool.query<{
      port: number;
      preview_id: string;
      status: string;
    }>(
      "SELECT port, preview_id, status FROM preview_port_quarantine ORDER BY port"
    );
    return rows.map((row) => ({
      port: row.port,
      previewId: row.preview_id,
      status: row.status,
    }));
  }
}
