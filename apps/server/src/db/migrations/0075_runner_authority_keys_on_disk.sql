-- The runner authority's private keys move to 0600 files in the install's
-- state directory (tls/runner). On its next start the controller copies any
-- key still held here to its file, verifies the copy, then clears the column;
-- new installs never write a key here.
ALTER TABLE runner_authority
  ALTER COLUMN ca_key DROP NOT NULL,
  ALTER COLUMN server_key DROP NOT NULL;
