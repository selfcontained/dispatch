-- Dispatch-managed live previews: a logical preview of a loopback dev server
-- on an agent's runner. Opening one never binds a proxy port; the browser
-- proxy listener is allocated lazily and its ports are quarantined below.
CREATE TABLE previews (
  id text PRIMARY KEY,
  -- No foreign key: a preview outlives its agent as a closed record, so
  -- cards and links that name it keep resolving to "closed".
  agent_id text NOT NULL,
  runner_id text NOT NULL,
  -- Canonical numeric loopback literal (never a DNS name).
  target_host text NOT NULL,
  target_port integer NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
  target_path text NOT NULL DEFAULT '/',
  title text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  -- The listener lease pinned on first dial; later dials must match it.
  listener_pid integer,
  listener_started_at text,
  -- Auto-post deduplication: the request that posted the card and its block.
  post_request_id text,
  posted_block_id text,
  -- When post_request_id was claimed; a stale in-flight claim can be retaken.
  post_claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  closed_at timestamptz,
  CHECK ((listener_pid IS NULL) = (listener_started_at IS NULL)),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

-- One open preview per agent target; closing and reopening mints a new id.
CREATE UNIQUE INDEX previews_open_target_idx
  ON previews (agent_id, runner_id, target_host, target_port)
  WHERE status = 'open';

CREATE INDEX previews_agent_idx ON previews (agent_id, created_at);

CREATE INDEX previews_open_runner_idx ON previews (runner_id)
  WHERE status = 'open';

-- Every proxy port bound for a preview, recorded before it serves. Released
-- (and crash-orphaned) ports stay quarantined for a bounded cooldown so a
-- recycled port never inherits another preview's browser storage soon after.
CREATE TABLE preview_port_quarantine (
  port integer PRIMARY KEY CHECK (port BETWEEN 1 AND 65535),
  preview_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'quarantined')),
  bound_at timestamptz NOT NULL DEFAULT NOW(),
  released_at timestamptz,
  CHECK ((status = 'quarantined') = (released_at IS NOT NULL))
);

CREATE INDEX preview_port_quarantine_released_idx
  ON preview_port_quarantine (released_at)
  WHERE status = 'quarantined';
