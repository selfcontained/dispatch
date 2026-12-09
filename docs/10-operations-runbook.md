# Operations Runbook

This runbook is for running Dispatch reliably across agent/session boundaries and host restarts.

`<state>` below is the install's state directory (`DISPATCH_STATE_DIR`): `~/.local/share/dispatch` for an installer-managed server, `~/.dispatch-mac` for the Mac app. Service names are the 1.x ones the installer writes (`dispatch-server` on Linux, `dev.dispatch.server` on macOS, via `DISPATCH_SERVICE_NAME`). A Dispatch 0.x install keeps `~/.dispatch`, `dispatch.service` and `com.dispatch.server`; 1.x never touches them.

## Architecture Overview

Dispatch runs as a user service — a systemd user unit (`dispatch-server`) on Linux, a launchd LaunchAgent (`dev.dispatch.server`) for a standalone macOS server — that:

- Starts automatically at login
- Restarts automatically if the process crashes
- Runs as the current user with full environment access
- Cannot be accidentally stopped by agents working in the repo

The server lives in an **artifact install** at `<state>/server/`, independent from any working copy. Regular installs have no checkout, build toolchain, or runtime git dependency.

The server runs as a **compiled Bun binary** at its fixed runtime path (normally `<state>/server/dispatch`). The host needs `bun` and `pnpm` only when building from source — not just to run the service.

**Postgres** runs via Homebrew (`brew services start postgresql@17`, port 5432). Docker is available for isolated dev databases via `dispatch-dev`.

**Server port**: 6767, or the next free port the installer found (set via `DISPATCH_PORT` in `<state>/server/.env`).

**Per-install state** lives outside the repo checkout in `<state>/`:

- `release.json` — the currently deployed tag and `deployedAt` timestamp
- `release-candidate.json` — a just-activated release, promoted into `release.json` once it boots healthy
- `cache/release-<tag>.tar.gz` — cached pre-built release artifacts (override dir with `DISPATCH_RELEASE_CACHE_DIR`)
- `server.log` — native Mac app stdout/stderr (under `~/.dispatch-mac` by default)
- `logs/dispatch.log` — macOS installer launchd stdout/stderr (see Diagnostics)
- `agents/<agentId>/` — per-agent host state: launch file, socket, pid, journal, log (see Diagnostics)

## Service Management

Linux (systemd user unit):

```bash
systemctl --user status dispatch-server
systemctl --user restart dispatch-server     # what the update flow runs
systemctl --user stop dispatch-server
journalctl --user -u dispatch-server -f
curl http://127.0.0.1:<port>/api/v1/health    # port is DISPATCH_PORT in <state>/server/.env
```

Standalone macOS server (LaunchAgent):

```bash
launchctl print "gui/$(id -u)/dev.dispatch.server"
tail -f <state>/logs/dispatch.log
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.dispatch.server.plist
launchctl bootout    "gui/$(id -u)/dev.dispatch.server"
launchctl kickstart -k "gui/$(id -u)/dev.dispatch.server"   # what the update flow runs
```

The Mac app manages its own server from the menu bar.

## Database

Production uses Homebrew Postgres (native, no Docker overhead):

```bash
brew services start postgresql@17   # start (auto-starts at boot)
brew services stop postgresql@17    # stop
pg_isready                          # check status
```

For development, `dispatch-dev up` creates an isolated Docker Postgres container on a free port — no manual setup needed.

## Release Pipeline

Releases are triggered from the Dispatch UI in **Settings → Releases** (release admin only — `gh repo view --json viewerPermission` must be `ADMIN`). The server handles the job internally via `POST /api/v1/release`:

1. Verifies the GitHub CLI (`gh`) is available
2. Resolves the upstream repo from the production checkout's `origin` remote
3. Triggers the `.github/workflows/release.yml` workflow via `gh workflow run`
4. Streams `gh run watch` for the spawned run id; phase moves through `preflight` → `triggering` → `watching`
5. On workflow success: pulls the latest tag from the repo and reports `done`
6. On workflow failure: sets phase to `failed` with the run URL in the error string

The actual deploy of that new tag is a separate operator step (the UI offers an "Update to vX.Y.Z" button on the Releases section, which calls `POST /api/v1/release/update`).

```bash
# Trigger a patch release from the API
curl -X POST http://127.0.0.1:6767/api/v1/release \
  -H 'Content-Type: application/json' \
  -d '{"versionType":"patch"}'
```

Release from `main` only, through Settings → Releases or GitHub Actions →
Release → Run workflow. Equivalently:

```bash
gh workflow run release.yml --repo selfcontained/dispatch --ref main -f version=patch
```

Every release publishes to Preview. Promotion to Stable is a separate action
after the published build updates successfully on the designated hosts.

The **release workflow** (`.github/workflows/release.yml`) runs on that dispatch or on a pushed `vX.Y.Z` tag (which must point at `main` and match `package.json`):

- **Prepare** (dispatch only): bumps the version in every workspace manifest, the browser-extension manifest and the lockfile; generates `release-notes/current.md`; commits to `main` and tags it.
- **Verify**: type check, web lint, and unit tests against an ephemeral Postgres (the full `pnpm run ci` runs on the PRs that feed `main`).
- **Build**: Bun binaries for every platform/arch packed into `dispatch-server.tar.gz`, plus the signed, notarized Mac app (`dispatch-macos-<build>-arm64.zip`).
- **Smoke test**: boots the packed binary on Linux and macOS runners against an ephemeral Postgres.
- **Publish**: one GitHub **prerelease** for the tag with both assets, then the Mac build enters the macOS appcast on the Sparkle `preview` channel.

**Promoting** a release to stable (`.github/workflows/promote-release.yml`, or Settings → Releases → Promote, which dispatches it) removes the appcast entry's channel tag and marks the GitHub release non-prerelease and latest. Nothing is rebuilt. Linux installs and the standalone updater follow the GitHub prerelease flag; see [macOS releases](macos-releases.md) for the app side.

## Updates and recovery

Dispatch 1.x requires a fresh install and a new database. Updating an existing
1.x installation is supported; migrating a 0.x database is not.

The installer records `DISPATCH_SERVICE_NAME` in the private configuration.
Standalone macOS service updates refuse missing or blank service names before
downloading or replacing the executable; repair the installation configuration
instead of guessing a service name. Normal startup does not require this setting.

Use **Settings → Updates** to follow the install's Stable or Preview channel.
For a standalone server, an operator can request a specific compatible tag:

```bash
curl -X POST http://127.0.0.1:6767/api/v1/release/update \
  -H 'Content-Type: application/json' \
  -d '{"tag":"v1.2.3"}'
```

Linux protected updates require an enrolled, dedicated local database and the
independent recovery startup gate. The updater verifies the published artifact
and target recovery capability, fences new work, and defers while work is busy.
It verifies a database/state recovery point before activation. The independent
helper trials the new process, confirms readiness, and commits only after
successful probation. A failed trial restores the verified prior executable,
database and state; unresolved recovery remains fenced with evidence retained.
Existing services without enrollment, external databases and unsupported state
paths require an explicit operator procedure; they are not silently treated as
protected installations.

The native Mac app owns its updates through Sparkle. It uses an independent
signed recovery helper and a verified snapshot of the app and private managed
database/state, retaining the intended running/stopped state. External database
configurations fail closed rather than claiming automatic recovery.

See [the recovery implementation](update-backup-recovery-spec.md#recovery-implementation)
and [native Mac recovery](macos-native-recovery.md) for supported prerequisites,
recovery evidence and troubleshooting. Preserve recovery journals and snapshots
when recovery is incomplete. Do not manually replace an executable or install an
old tag against a database whose schema has changed; that is not a coordinated
rollback.

A GitHub release promotion is separate from an installation's recovery commit:
promotion makes the same tested assets available to Stable, whereas the helper
commits a particular host's healthy update transaction.

### Upgrading from 1.8.x

The protected update migrates the database during fenced probation. A failed trial restores the previous runtime, database and inventoried state. On the first ordinary start, Dispatch checks unresolved project folders. Projects with the same Git repository fold into the oldest project. A notice names both projects and folders and lists the records moved. Dismiss it when you have read it. **Settings → Updates → Current version → Project merge history** keeps the report.

Treat the crossing as one-way. Running 1.8.x against the migrated database can break writes. There is no rollback button. Instead, the verified backup taken immediately before the update is **kept for 30 days after the update commits**, with a `RESTORE.md` inside it that has this installation's paths filled in. Restoring it **loses all work accepted since the upgrade**. Every other update still discards its backup on commit.

**Where it is.** Settings → Updates → Current version → **Pre-v2 backup** shows the folder, its size, when it was taken, when it expires and what it does not contain, on every install kind. The same data is at `GET /api/v1/app/pre-v2-recovery`. A **Missing** or **Not verified** badge comes with the reason.

| Install       | Folder                                              | Contents                                                                                                                                     | Not included                                                                                             |
| ------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Linux service | `<state-dir>.recovery/pre-v2/<transaction-id>/`     | `point/` (numbered backup files + `manifest.json`), `RESTORE.md`, `files.tsv`, `dirs.tsv`, `SHA256SUMS`, `complete`                          | `<state-dir>/cache`, `<state-dir>/files-secrets`, repositories and worktrees outside the state directory |
| Mac app       | `~/.dispatch-mac-recovery/pre-v2/<transaction-id>/` | `point/previous.app`, `point/state/` (the stopped data folder, including `postgres/`), `point/manifest.json`, `RESTORE.md`, `retention.json` | `~/.dispatch-mac/files` (agent media), repositories and worktrees outside the data folder                |

**How it is kept.** On Linux the installed 1.8.x helper commits the update and immediately prunes its own copy, and v2 cannot change that helper. So, while the v2 trial is still unready, every backup file is hard-linked into the `pre-v2` folder on the same filesystem (instant; no second copy). Probation does not report ready until the links exist, so the helper cannot commit a crossing without them; if they cannot be made, the helper rolls the trial back. The files are then hash-verified with no time limit; `complete` holds the manifest SHA-256 once every file matched. A later maintenance run finishes the check if the trial process was stopped first, and a mismatch is reported, never deleted. On macOS the menu app moves the committed snapshot from `<id>/` to `pre-v2/<id>/point` with one rename when it handles the update handoff. The 1.x menu only prunes UUID-named entries, so reinstalling 1.8.x during a restore cannot delete it. Rolled-back and aborted crossings are discarded like any other update. After expiry the backup is deleted; on macOS the small `retention.json` record stays so Settings can say it expired.

#### Restore a Linux service to 1.8.x

Hand the agent the folder; its `RESTORE.md` has every command below with the real paths, slot numbers and expected hashes. Run as the service user, stop on any error, and get explicit approval for losing post-upgrade work first.

1. **Stop.** `systemctl --user stop <service>`; check `case "$(systemctl --user is-active <service>)" in inactive|failed) ;; *) exit 1 ;; esac`. Agent hosts outlive the service (`KillMode=process`): `pgrep -u "$(id -u)" -fa -- <runtime> || test "$?" -eq 1` lists every host (`… agent-host --state …`), its login shell (`… runner-agent-host …`) and the built-in runner (`… local-runner`). Stop them with `pkill -TERM -u "$(id -u)" -f -- <runtime> || test "$?" -eq 1`, wait ten seconds and re-check. Use KILL for survivors, wait two seconds, then require no remaining matches with an explicit failure branch, as in `RESTORE.md`. Stop other database clients.
2. **Verify.** In the folder: `sha256sum -c SHA256SUMS` (all `OK`), and `complete` equals `sha256sum point/manifest.json`. `<state-dir>.recovery/transactions/<transaction-id>` shows `"phase":"committed"` and both versions.
3. **Database.** Note `serverMajor`/`toolMajor` from the metadata slot and use client tools of that major. Put the connection in libpq environment variables (`PGHOST`, `PGPORT`, `PGUSER` from `installation.json`'s `policy`, `PGPASSWORD` decoded from the env file's `DATABASE_URL`), never in command arguments, so the password stays out of the process list. With `psql -d postgres`, rename the migrated database (`ALTER DATABASE "<db>" RENAME TO "<db>_v2_<stamp>"`), create `<db>` again `WITH TEMPLATE template0` and `REVOKE CONNECT … FROM PUBLIC`. Then run `pg_restore --format=custom --exit-on-error --single-transaction --dbname=<db> point/<dump-slot>`. The backup holds release channel `v2` (choosing it is what offered the crossing; no earlier choice is recorded), so set it back: `UPDATE settings SET value = 'stable', updated_at = now() WHERE key = 'release_channel' AND value = 'v2'`. Then `unset PGPASSWORD`. Keeping the original name means `.env` needs no edit. Check `policy.database` in `<state-dir>.recovery/installation.json`: a later update that rolled back can have switched it to another database. Only then set it back to `<db>`, keeping the file's compact JSON, and keep or drop that other database deliberately.
4. **State.** Build `<state-dir>.pre-v2-<stamp>`: create every directory in `dirs.tsv` as 0700, `install -m <mode>` every `state` row of `files.tsv` whose source lies under `<state-dir>` to its relative path, then apply the `dirs.tsv` modes deepest first. Move the current tree to `<state-dir>.v2-<stamp>` and the new tree into place.
5. **Runtime.** `install` the `runtime` slot at the enrolled executable path with its recorded mode; its SHA-256 must equal the transaction's `previous.sha256`. Apart from `policy.database` (step 3), leave `<state-dir>.recovery` and the systemd unit untouched.
6. **Files uploaded after the update.** The restored database has no rows for them, so 1.8.x cannot list or serve them even if copied into `<state-dir>/files`. List them with `if [ -d "<state-dir>.v2-<stamp>/files" ]; then find "<state-dir>.v2-<stamp>/files" -type f -newer point/manifest.json; fi`; copy out what the owner wants and upload again what an agent needs.
7. **Start and check.** `systemctl --user start <service>`. Logs: `journalctl --user -u <service>`, or on stock Ubuntu (user not in `adm`/`systemd-journal`) `sudo journalctl _SYSTEMD_USER_UNIT=<service>.service _UID=<uid>`. Every open tab still runs the cached v2 app (404s from v2-only APIs, yet the right version number): Settings → Updates → **Reload**, or a cache-bypassing reload, in each. Then Settings → Updates shows 1.8.x, channel Stable and no update offered; spot-check projects, agents and files. Do not apply the 2.x update again until the reason is fixed. Remove `<state-dir>.v2-<stamp>` and `<db>_v2_<stamp>` once the owner accepts the result.
8. **Remote runners.** On each Linux runner, stop the service and its surviving hosts:

   ```sh
   sudo systemctl disable --now dispatch-runner.service
   test "$(systemctl is-enabled dispatch-runner.service)" = disabled
   case "$(systemctl is-active dispatch-runner.service)" in inactive|failed) ;; *) exit 1 ;; esac
   RUNNER_HOSTS='[/]opt/dispatch-runner/dispatch agent-host --state /var/lib/dispatch-runner/runner/hosts/'
   sudo pgrep -fa -- "$RUNNER_HOSTS" || test "$?" -eq 1
   if sudo pgrep -f -- "$RUNNER_HOSTS" > /dev/null; then
     sudo pkill -TERM -f -- "$RUNNER_HOSTS" || test "$?" -eq 1
     sleep 10
     if sudo pgrep -fa -- "$RUNNER_HOSTS"; then
       sudo pkill -KILL -f -- "$RUNNER_HOSTS" || test "$?" -eq 1
       sleep 2
     else
       test "$?" -eq 1
     fi
   else
     test "$?" -eq 1
   fi
   if sudo pgrep -fa -- "$RUNNER_HOSTS"; then
     false
   else
     test "$?" -eq 1
   fi
   ```

   Reboot only if the hosts cannot be stopped. Keep the runner worktrees. Once the controller runs v2 again, run its connect command from Settings → Runners, approve it, then `sudo systemctl enable --now dispatch-runner.service`.

#### Restore the Mac app to 1.8.x

Hand the agent the folder; its `RESTORE.md` has these commands with the real paths.

1. **Stop.** Menu → **Stop Server**, turn off **Install Updates Automatically**, then **Quit Dispatch**. Run `launchctl bootout "gui/$(id -u)/dev.bradharris.dispatch.mac.server"`, then re-check `launchctl print "gui/$(id -u)/dev.bradharris.dispatch.mac.server"` every 2 seconds for up to 60 seconds, as in `RESTORE.md`. Silence polling output, then run one visible print after the loop; it must report that the service could not be found. If it prints a job or anything else, stop without moving any data. Verify `pgrep -fl "Dispatch Service|Dispatch Worker|<app>/Contents/Helpers/Postgres|<data>/postgres"` and `pgrep -fl "<app>/Contents/Helpers/dispatch"` print nothing. Stop any listed PIDs with `kill -TERM <PID>`, then repeat the checks; use `kill -KILL <PID>` if needed. Verify `<data>/postgres/postmaster.pid` does not exist. Complete every check before moving the data folder.
2. **Verify.** `codesign --verify --deep --strict point/previous.app`; `defaults read <folder>/point/previous.app/Contents/Info CFBundleShortVersionString` prints 1.8.x; `point/state/postgres/PG_VERSION` exists; `point/manifest.json` has `"phase":"committed"`.
3. **Move the current install aside.** `mv <data> <data>.v2-<stamp>` and `mv <app> <app>.v2-<stamp>` (the suffix stops it being an app).
4. **Put the backup in place.** `ditto point/previous.app <app>`, `ditto point/state <data>`, `chmod 700 <data>`. `ditto` leaves the backup intact; use `mv` only if disk space is short.
5. **Agent media.** `mv <data>.v2-<stamp>/files <data>/files` — the backup never contains `files`, so this carries all media, including uploads after the update.
6. **Start and check.** `open <app>`, **Start Server** if needed, Settings → Updates shows 1.8.x, keep automatic updates off until the reason is fixed, spot-check data. Remove the `.v2-<stamp>` copies once the owner accepts the result.

Never run both databases with the same instance identity at once.

## Rotate the runner update signing key

Runners trust every key in `productionRunnerUpdateKeys` (compiled into the binary) and accept a signature from any one. Releases sign with one key. Key custody and loss/leak cases: [runner-update-signing.md](runner-update-signing.md).

Moving signing from key A to a new key C. A stays trusted until step 5.

1. Create C with `scripts/provision-runner-update-keys.sh --standby <new-id>`, then commit its public key in `productionRunnerUpdateKeys` next to A. Check: `node --experimental-strip-types scripts/check-runner-update-keys.mjs --keys-only` and `scripts/verify-runner-update-key.mjs <C.private.pem> <new-id>` pass.
2. Release N, still signed with A. Every runner trusts A, so it accepts N and now also trusts C. Check: the release's publish job verifies the signature against the committed keys.
3. Wait until every runner reports version N or later. A runner still below N does not trust C yet.
4. Switch the Actions secret and `RUNNER_UPDATE_SIGNING_KEY_ID` to C together, then release N+1. Check: a runner on N updates to N+1 and reports it.
5. Only after every runner is on N+1 or later, remove A's public key in a later release. Skip this step if any runner cannot be accounted for.

A runner that never took N rejects N+1 (`verify_failed`), pauses automatic updates and keeps running its installed version. The release signer emits one signature and nothing serves a bridge release automatically, so that runner needs the installer re-run on it (it verifies the release by attestation, not by these keys). Never reset `floor.json` or bypass verification.

The Mac app has one Sparkle key (`SUPublicEDKey`), with no second key: losing `MACOS_SPARKLE_PRIVATE_KEY` means installed apps never see another update.

## CI Pipeline

Every PR to `main` triggers `.github/workflows/ci.yml`:

- Sets up `pnpm`, `bun`, `node`, and an ephemeral Postgres 17 container
- Installs Playwright Chromium
- Runs `pnpm run ci`, which is `format && check && lint:web && build && test && test:e2e`
- Builds Bun binaries (`pnpm run build:bun`) and smoke-tests the host-platform binary

PRs must pass CI before merge.

## Configuration

Server configuration lives in `<state>/server/.env`. Key variables:

| Variable                    | Default                                                | Description                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISPATCH_HOST`             | `127.0.0.1`                                            | Interface to bind the API server to. Set `0.0.0.0` only when the machine must accept remote connections.                                                                                          |
| `DISPATCH_PORT`             | `6767`                                                 | HTTP port the server listens on                                                                                                                                                                   |
| `DATABASE_URL`              | `postgres://dispatch:dispatch@127.0.0.1:5432/dispatch` | Postgres connection string                                                                                                                                                                        |
| `DISPATCH_STATE_DIR`        | `$HOME/.dispatch`                                      | Root for one install's state: release/update stores, diagnostics, logs, and the defaults for `DISPATCH_FILES_ROOT` and `DISPATCH_AGENT_STATE_ROOT`. Point a second instance at its own directory. |
| `DISPATCH_FILES_ROOT`       | `$HOME/.dispatch/files`                                | File upload storage path. A leading `~` is expanded, but prefer an absolute path.                                                                                                                 |
| `DISPATCH_AGENT_RUNTIME`    | `acp`                                                  | Agent runtime mode (`acp`, or `inert` for dev/test with no engines)                                                                                                                               |
| `DISPATCH_AGENT_STATE_ROOT` | `$HOME/.dispatch/agents`                               | Per-agent host state directories                                                                                                                                                                  |
| `DISPATCH_COPY_DISPLAY`     | —                                                      | Virtual X display for clipboard image paste on Linux (e.g. `:99`)                                                                                                                                 |
| `TLS_CERT`                  | —                                                      | Path to TLS certificate file (enables HTTPS when both cert and key are set)                                                                                                                       |
| `TLS_KEY`                   | —                                                      | Path to TLS private key file                                                                                                                                                                      |

Changes to `.env` require a service restart to take effect.

## Engines

Dispatch drives Claude Code and Codex. The ACP adapter for each ships inside
the Dispatch binary and runs as a mode of it (`dispatch claude-acp`,
`dispatch codex-acp`), so there is nothing to install or configure for them.

What the machine needs is the engine CLI itself, which the person installs
and signs into:

```bash
npm i -g @anthropic-ai/claude-code   # then: claude   (sign in)
npm i -g @openai/codex               # then: codex    (sign in)
```

Dispatch finds each CLI on `PATH`, and failing that in the usual install
locations (`~/.local/bin`, `~/.bun/bin`, `~/.volta/bin`, `/opt/homebrew/bin`,
`/usr/local/bin`), which is what a launchd or systemd service needs since its
`PATH` is minimal. `DISPATCH_CLAUDE_BIN` and `DISPATCH_CODEX_BIN` override the
lookup with an absolute path.

What is installed, and where it was found:

```bash
curl -s http://127.0.0.1:6767/api/v1/system/engines | jq
```

An engine whose CLI is missing is marked "not installed" in the create-agent
picker, and launching an agent of that type fails with the command to install
it rather than a spawn error.

## Diagnostics

### Server output and retention

The native Mac app opens `<state>/server.log` with `O_APPEND`, duplicates that
handle onto stdout/stderr, and sets `DISPATCH_STATE_DIR` (normally
`~/.dispatch-mac`) and `DISPATCH_UPDATE_OWNER=macos-app` for the server.
The recorder selects that path only for the app-owned runtime. The artifact
installer's macOS launchd plist instead directs both streams to
`<state>/logs/dispatch.log`; other runtimes retain that legacy file path if it
exists. No file is created just to collect console output.

The existing diagnostics recorder checks once before database connection retries
at startup, including probation starts, then through normal agent reconciliation
(30-second ticks, throttled to once every five minutes). Probation and callers
that disable reconciliation get the startup check only. An unavailable database,
a stalled reconciler, a suspended machine or a stopped server delays subsequent
checks. At a check, a log of at least 10 MiB is copied as its **last 10 MiB** to
`.1` and truncated in place. Three numbered backups are retained, each at most
10 MiB; oversized historical backups are trimmed and excess numbered backups
removed even if the active file is small. Rotated backups older than 14 days are
removed; diagnostic JSON retention remains seven days. The retained tail can
start partway through a line. These are polling thresholds, not a hard active
file disk quota: output can exceed 10 MiB between checks. A startup with a huge
historical file reads only its bounded tail rather than copying the whole file.

Copytruncate keeps the active inode and open append descriptors usable across
rotation. Writes between the tail snapshot and truncation can be lost; this is
best-effort diagnostic retention, not an audit trail. Both the native launcher
and [Apple's published launchd implementation](https://github.com/apple-oss-distributions/launchd/blob/main/src/core.c)
use append-mode stdout/stderr descriptors. The launchd evidence is source-level,
not live validation of every macOS version. Copytruncate is **unsupported for
non-append writers**: a manual `>` redirection keeps its old offset after a
truncate and can create sparse holes. Use `>>` when redirecting into a managed
log path, or let an external collector own an unrelated output file. Arbitrary
manual stdout/stderr paths are not discovered or rotated.

On Linux, `bin/install-dispatch.sh` does not redirect stdout/stderr in its
systemd user unit. The normal systemd defaults send stdout to the journal and
stderr inherits it. Journald owns retention, not this file recorder. Dispatch
installs no per-service journal quota. Journal storage and limits depend on the
host's systemd version, build and administrator settings (see
[systemd's output defaults](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#StandardOutput=)
and [journald retention settings](https://www.freedesktop.org/software/systemd/man/latest/journald.conf.html)).
Inspect `journalctl --user -u dispatch-server.service` and the host configuration; do
not interpret journal-wide size defaults as a hard limit for Dispatch alone.
This routing is verified from the generated unit, not a live Linux service.

### HTTP request logging

At the default info level, successful HTTP requests produce no incoming/completed
pairs. Startup messages and explicit application warnings/errors remain. Returned
4xx responses log a warning and 5xx responses log an error; thrown request errors,
timeouts and aborted requests are also logged. Request records include the
request ID, method, registered route template and status (plus elapsed time for
completed responses). Unknown routes omit the path. New request records exclude
raw URLs, parameter/query values, headers, bodies and thrown error text, which
can contain credentials. Thrown failures retain allowlisted built-in error types
and Fastify/system error codes, plus the first available location within the
server source tree (relative path and line/column). Compiled Bun virtual frames
retain only a `bundled-server` label and line/column. Other stack text and unknown
error names/codes are omitted. Application code can still emit its own diagnostic
errors; this policy does not sanitize every explicit application log message.

For temporary troubleshooting, set `DISPATCH_HTTP_DEBUG=1` in a manual or
installer-managed server's environment and restart it. This enables safe
received/completed pairs at debug level and other application debug messages;
remove the variable and restart to return to info. The native app deliberately
scrubs inherited `DISPATCH_*` environment variables, so a shell export does not
enable this setting in the app-owned server. Rotation preserves the native
`server.log` pathname and inode for existing log readers. If an older incident is needed, inspect the bounded `.1`–`.3`
backups separately.

Health check:

```bash
curl -s http://127.0.0.1:6767/api/v1/health | jq
```

Git context troubleshooting:

`gitContext` is populated synchronously at agent creation, setup-complete, and every restart, then pushed to clients via SSE. There is no periodic refresh loop or diagnostics endpoint — to inspect what the server has stored, query the agents table directly:

```bash
psql "$DATABASE_URL" -c "SELECT id, name, git_context, git_context_stale, git_context_updated_at FROM agents WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20;"
```

What to look for:

- `git_context_stale = true`: the most recent probe errored (worktree missing, repo permissions, etc.); the prior `git_context` value is preserved for display
- `git_context IS NULL` for a worktree-backed agent: a probe error happened before any successful probe, or the agent predates inline-populate and has not been restarted since the upgrade
- `git_context_updated_at` far older than `updated_at`: the agent has not gone through a lifecycle event that re-probes — restart the agent to refresh

### Agents Stopped Unexpectedly

If agents were `running` and then reconcile changed them to `stopped`, or an agent went to `error` with "The agent exited", start here.

Each agent's host keeps its own state under `<state>/agents/<agentId>/`:

- `host.log` — stderr of the host and of the engine adapter; the first place to look
- `journal.jsonl` — every ACP event the host saw, with a sequence number
- `host.pid`, `host.sock` — present while the host is alive
- `session.json` — the ACP session id the host opened or resumed

Recommended workflow:

1. Confirm what Dispatch observed.

```bash
tail -n 200 <state>/logs/dispatch.log
```

Look for `Restored running agents` (with `attached` and `lost` lists) after a restart, `agent host is gone`, and `The agent exited`.

2. Read the host log for the affected agent.

```bash
tail -n 50 <state>/agents/<agentId>/host.log
```

An engine that could not start says so here (a missing adapter, a login that expired: run `claude /login` as the service user). A crash mid-turn shows the adapter's last stderr lines.

3. Check whether the host is still alive.

```bash
kill -0 "$(cat <state>/agents/<agentId>/host.pid)" && echo alive
```

A host that is alive while the agent reads `stopped` means the server could not reach its socket; a Dispatch restart reattaches. A dead host with a live agent row is what reconcile corrects on its next tick.

4. Pull macOS unified logs around the incident window if the host itself was killed.

```bash
log show --style compact --start "<start>" --end "<end>" --predicate '(process == "launchd") || (eventMessage CONTAINS[c] "dev.dispatch.server") || (eventMessage CONTAINS[c] "SIGKILL") || (eventMessage CONTAINS[c] "logout")'
```

Hosts run in their own process group, so a Dispatch restart never takes them down; a user logout or a same-user automation that kills process trees will.

## Bin Scripts

| Script                    | Description                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `bin/install-dispatch.sh` | First-time artifact install for macOS and Linux; writes the fixed runtime and service definition |
| `bin/dispatch-dev`        | Dev environment manager (isolated Docker Postgres + API server + Vite frontend)                  |
| `bin/install-dispatch.sh` | Fresh artifact-only installer for macOS and Linux                                                |
| `bin/pack-release`        | Packs `dispatch-server.tar.gz` from pre-built Bun binaries; used by the release workflow         |

## File Locations

| Path                                               | Description                                                            |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| `<state>/server/`                                  | Server checkout (deploy target)                                        |
| `<state>/server/.env`                              | Server environment config                                              |
| `<state>/server/dist/bun/`                         | Compiled Bun binaries the wrapper execs                                |
| `<state>/release.json`                             | Currently deployed tag + `deployedAt` timestamp                        |
| `<state>/release-candidate.json`                   | Just-activated release awaiting a healthy boot                         |
| `<state>/cache/release-<tag>.tar.gz`               | Cached pre-built release artifacts keyed by tag                        |
| `<state>/server.log`                               | Native Mac app output (10 MiB bounded tails, 3 backups, up to 14 days) |
| `<state>/logs/dispatch.log`                        | macOS installer output (same retention; Linux normally uses journald)  |
| `<state>/agents/<agentId>/`                        | Per-agent host state: launch file, socket, pid, journal, host log      |
| `~/Library/LaunchAgents/dev.dispatch.server.plist` | launchd service definition (points at the fixed runtime)               |
