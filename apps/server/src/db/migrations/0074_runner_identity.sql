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

DO $$
DECLARE
  built_in_id text := gen_random_uuid()::text;
  conflicting_id text;
BEGIN
  SELECT id INTO conflicting_id FROM runner_registrations
    WHERE name = 'Local' AND revoked_at IS NULL;
  IF FOUND THEN
    RAISE EXCEPTION 'Cannot register built-in runner Local: active enrolled runner % already uses that name', conflicting_id;
  END IF;
  INSERT INTO runner_registrations (id, name, built_in) VALUES (built_in_id, 'Local', true);
  INSERT INTO runner_selection (id, default_runner_id) VALUES (1, built_in_id);
  UPDATE agents SET runner_id = built_in_id WHERE runner_id = 'local';
  -- This literal default exists only for rollback to a main-release controller.
  EXECUTE format('ALTER TABLE agents ALTER COLUMN runner_id SET DEFAULT %L', built_in_id);
  UPDATE pending_agent_stops SET runner_id = built_in_id WHERE runner_id IS NULL OR runner_id = 'local';
  UPDATE runner_snapshots SET runner_id = built_in_id WHERE runner_id = 'local';
  -- A missing trigger location inherits its template; an explicit legacy target
  -- named the built-in runner, independently of the current default selection.
  UPDATE task_columns SET trigger = jsonb_set(trigger, '{location,runner}', to_jsonb(built_in_id))
    WHERE jsonb_typeof(trigger->'location') = 'object'
      AND (trigger->'location'->>'runner' IS NULL OR trigger->'location'->>'runner' = 'local');
  UPDATE templates SET location = CASE
    WHEN location IS NULL OR location = 'null'::jsonb THEN jsonb_build_object('runner', built_in_id, 'path', directory)
    ELSE jsonb_set(location, '{runner}', to_jsonb(built_in_id)) END
    WHERE location IS NULL OR location->>'runner' IS NULL OR location->>'runner' = 'local';
  UPDATE jobs SET location = CASE
    WHEN location IS NULL OR location = 'null'::jsonb THEN jsonb_build_object('runner', built_in_id, 'path', directory)
    ELSE jsonb_set(location, '{runner}', to_jsonb(built_in_id)) END
    WHERE location IS NULL OR location->>'runner' IS NULL OR location->>'runner' = 'local';
  UPDATE job_runs SET location = CASE
    WHEN location IS NULL OR location = 'null'::jsonb THEN jsonb_build_object('runner', built_in_id, 'path', config->>'directory')
    ELSE jsonb_set(location, '{runner}', to_jsonb(built_in_id)) END
    WHERE location IS NULL OR location->>'runner' IS NULL OR location->>'runner' = 'local';
END;
$$;

DROP INDEX templates_directory_name_key;
CREATE UNIQUE INDEX templates_directory_name_key ON templates ((location->>'runner'), directory, name);
DROP INDEX jobs_directory_name_key;
CREATE UNIQUE INDEX jobs_directory_name_key ON jobs ((location->>'runner'), directory, name);

-- Older main releases write only directory. Persist its historic meaning here,
-- so readers never need to interpret a missing location as a runner identity.
CREATE OR REPLACE FUNCTION invalidate_legacy_saved_location() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE built_in_id text;
BEGIN
  IF NEW.location IS NULL OR NEW.location = 'null'::jsonb OR (TG_OP = 'UPDATE' AND
     NEW.directory IS DISTINCT FROM OLD.directory AND
     NEW.location IS NOT DISTINCT FROM OLD.location) THEN
    SELECT id INTO STRICT built_in_id FROM runner_registrations WHERE built_in;
    NEW.location := jsonb_build_object('runner', built_in_id, 'path', NEW.directory);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER templates_legacy_location_insert BEFORE INSERT ON templates
  FOR EACH ROW EXECUTE FUNCTION invalidate_legacy_saved_location();
CREATE TRIGGER jobs_legacy_location_insert BEFORE INSERT ON jobs
  FOR EACH ROW EXECUTE FUNCTION invalidate_legacy_saved_location();
ALTER TABLE templates ALTER COLUMN location SET NOT NULL;
ALTER TABLE jobs ALTER COLUMN location SET NOT NULL;
ALTER TABLE pending_agent_stops ALTER COLUMN runner_id SET NOT NULL;

CREATE FUNCTION fill_legacy_job_run_location() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE built_in_id text;
BEGIN
  IF NEW.location IS NULL OR NEW.location = 'null'::jsonb THEN
    SELECT id INTO STRICT built_in_id FROM runner_registrations WHERE built_in;
    NEW.location := jsonb_build_object('runner', built_in_id, 'path', NEW.config->>'directory');
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER job_runs_legacy_location_insert BEFORE INSERT ON job_runs
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_job_run_location();
ALTER TABLE job_runs ALTER COLUMN location SET NOT NULL;

-- Preserve the pre-claim stop state across asynchronous archive execution.
ALTER TABLE agents ADD COLUMN archive_stop_hook_required boolean NOT NULL DEFAULT true;
