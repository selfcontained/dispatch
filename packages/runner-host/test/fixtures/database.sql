-- Runner-host integration schema fixture. Application migration coverage stays in server.
-- Enrolled remote runners. The service authority holds the CA that issues the
-- runner listener certificate and every enrolled runner's client certificate.
-- One-time pairing codes are stored only as SHA-256 hashes.
CREATE TABLE runner_authority (
  id smallint PRIMARY KEY CHECK (id = 1),
  ca_cert text NOT NULL,
  ca_key text NOT NULL,
  server_cert text NOT NULL,
  server_key text NOT NULL,
  server_hosts jsonb NOT NULL DEFAULT '[]'::jsonb,
  port integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE runner_registrations (
  id text PRIMARY KEY,
  name text NOT NULL,
  endpoint_host text NOT NULL,
  code_hash text UNIQUE,
  code_expires_at timestamptz,
  cert_fingerprint text UNIQUE,
  cert_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  enrolled_at timestamptz,
  last_seen_at timestamptz,
  revoked_at timestamptz
);

-- Only one active registration may use a name.
CREATE UNIQUE INDEX runner_registrations_active_name
  ON runner_registrations (name) WHERE revoked_at IS NULL;

-- Runner-initiated enrollment ("dispatch-runner connect"). The runner
-- generates its keypair and submits only the public key before any human
-- approval; the one-time code is shown to the operator by the runner and
-- typed into the authenticated Dispatch API, never sent by the runner. The
-- client certificate issued on approval is bound to this stored public key,
-- so a code observed in transit cannot redeem a different key.
CREATE TABLE runner_connect_requests (
  id text PRIMARY KEY,
  public_key_pem text NOT NULL,
  code_hash text NOT NULL,
  code_expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  denied_at timestamptz,
  registration_id text REFERENCES runner_registrations (id),
  -- Not a secret on its own (the private key never leaves the runner); kept
  -- so a repeated poll (retry, slow network) returns the same certificate
  -- idempotently. Reachable only through the request id, a bearer-strength
  -- token the runner alone holds.
  issued_cert text
);

CREATE INDEX runner_connect_requests_expires_idx
  ON runner_connect_requests (code_expires_at);

ALTER TABLE runner_registrations
  ADD COLUMN health jsonb,
  ADD COLUMN health_received_at timestamptz;

ALTER TABLE runner_registrations
  ADD COLUMN cleared_at timestamptz,
  ADD CONSTRAINT runner_registrations_clear_requires_revocation
    CHECK (cleared_at IS NULL OR revoked_at IS NOT NULL);

ALTER TABLE runner_registrations ADD COLUMN settings jsonb NOT NULL DEFAULT '{}';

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

-- One identity namespace for every runner; transport-only enrollment data is optional.
ALTER TABLE runner_registrations
  ADD COLUMN built_in boolean NOT NULL DEFAULT false,
  ALTER COLUMN endpoint_host DROP NOT NULL;
ALTER TABLE runner_registrations
  ADD CONSTRAINT runner_registration_endpoint_required
    CHECK (built_in OR endpoint_host IS NOT NULL),
  ADD CONSTRAINT runner_builtin_has_no_enrollment
    CHECK (NOT built_in OR (endpoint_host IS NULL AND code_hash IS NULL AND
      code_expires_at IS NULL AND cert_fingerprint IS NULL AND cert_expires_at IS NULL AND enrolled_at IS NULL));
CREATE UNIQUE INDEX runner_registrations_one_built_in
  ON runner_registrations (built_in) WHERE built_in;

CREATE FUNCTION preserve_runner_built_in() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.built_in IS DISTINCT FROM OLD.built_in THEN
    RAISE EXCEPTION 'Runner built_in identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER runner_built_in_immutable BEFORE UPDATE ON runner_registrations
  FOR EACH ROW EXECUTE FUNCTION preserve_runner_built_in();

CREATE TABLE runner_selection (
  id smallint PRIMARY KEY CHECK (id = 1),
  default_runner_id text REFERENCES runner_registrations(id) ON DELETE SET NULL
);


CREATE TABLE agents (
 id text PRIMARY KEY, name text, cwd text, status text,
 runner_id text DEFAULT 'runner-fixture-built-in', host_journal_id text, host_seq integer NOT NULL DEFAULT 0,
 host_pending_event jsonb,
 worktree_path text, worktree_branch text, base_branch text, workspace_path text,
 launch_cwd text, git_context jsonb, deleted_at timestamptz,
 runner_cleanup_pending boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), archive_phase text, archive_cleanup_mode text
);
INSERT INTO runner_registrations(id,name,built_in) VALUES('runner-fixture-built-in','Local',true);
INSERT INTO runner_selection(id,default_runner_id) VALUES(1,'runner-fixture-built-in');
