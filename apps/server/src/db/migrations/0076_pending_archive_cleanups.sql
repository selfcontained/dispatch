CREATE TABLE pending_archive_cleanups (
  agent_id text PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  hook text NOT NULL DEFAULT 'archive',
  command jsonb,
  cwd text NOT NULL,
  runner_id text NOT NULL,
  checkout_phase text,
  status text NOT NULL CHECK (status IN ('pending', 'failed')),
  attempts integer NOT NULL DEFAULT 1,
  last_error text,
  next_retry_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX pending_archive_cleanups_due_idx
  ON pending_archive_cleanups (next_retry_at)
  WHERE status = 'pending' AND next_retry_at IS NOT NULL;
