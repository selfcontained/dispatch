-- What each runner (Local included) last reported about its engines, plugins
-- and GitHub account: the UI's read source while it is offline or before it
-- answers again.
CREATE TABLE runner_snapshots (
  runner_id text NOT NULL,
  kind text NOT NULL,
  value jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (runner_id, kind)
);
