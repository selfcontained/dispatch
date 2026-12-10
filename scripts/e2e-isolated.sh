#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Detect available compose command
if docker compose version &>/dev/null; then
  COMPOSE="docker compose"
elif command -v docker-compose &>/dev/null; then
  COMPOSE="docker-compose"
else
  echo "Error: docker compose is not available. Install the Docker Compose plugin or docker-compose standalone." >&2
  exit 1
fi

# The API needs an explicit port. Probe immediately before launching it;
# PostgreSQL instead lets Docker allocate and bind its published port.
find_free_port() {
  node -e '
    const net = require("net");
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      console.log(srv.address().port);
      srv.close();
    });
  '
}

# Include timestamp for uniqueness across CI parallel containers
RUN_ID="e2e-$$-$(date +%s)"

export DISPATCH_DB_NAME="$RUN_ID"
export DISPATCH_DB_PORT=0
# Per-run database: never resurrect it on daemon start. Without this, a run
# that dies before `cleanup` leaves a container Docker keeps bringing back.
export DISPATCH_DB_RESTART="no"
# Core journeys exercise real hosts with the deterministic fake ACP engine.
# Do not inherit runtime selection from the enclosing agent session.
export DISPATCH_AGENT_RUNTIME="acp"
export DISPATCH_AGENT_STATE_ROOT="/tmp/dispatch-agents-${RUN_ID}"
# The adapters ship inside the binary; this stands a fake engine in for both
# so the runtime can be driven with no engine installed (test seam only).
export DISPATCH_ACP_ADAPTER_COMMAND="[\"$ROOT_DIR/e2e/fixtures/fake-acp-agent.mjs\"]"

# Launch admission and the settings UI probe the engine binaries separately
# from the ACP adapter. Never depend on a provider CLI installed on the runner.
export DISPATCH_CODEX_BIN="$ROOT_DIR/e2e/fixtures/fake-engine-cli.sh"
export DISPATCH_CLAUDE_BIN="$ROOT_DIR/e2e/fixtures/fake-engine-cli.sh"
export DISPATCH_ANTIGRAVITY_BIN="$ROOT_DIR/e2e/fixtures/fake-engine-cli.sh"
export DISPATCH_OPENCODE_BIN="$ROOT_DIR/e2e/fixtures/fake-engine-cli.sh"

# `pnpm install` does not fetch Playwright browser binaries, so a Playwright
# version bump in the lockfile leaves the newly pinned revision missing and
# every browser test fails at launch with "Executable doesn't exist at
# ~/Library/Caches/ms-playwright/...". CI installs chromium as its own step;
# do the same here so a local run cannot fail that way. Already-installed is a
# sub-second no-op that touches no network, and running it before the database
# and web build means a genuinely missing browser fails fast.
if [ "${E2E_SKIP_BROWSER_INSTALL:-0}" != "1" ]; then
  echo "==> Ensuring the pinned Playwright chromium build is installed"
  pnpm exec playwright install chromium
fi

export DISPATCH_FILES_ROOT="/tmp/dispatch-files-${RUN_ID}"
# Keep the release store out of the host's ~/.dispatch/ — a stale version
# there surfaces the update-available toast and intercepts clicks.
export DISPATCH_RELEASE_STORE_PATH="/tmp/dispatch-release-${RUN_ID}.json"
export DISPATCH_RELEASE_CANDIDATE_STORE_PATH="/tmp/dispatch-release-candidate-${RUN_ID}.json"
# Disable TLS so the e2e server runs plain HTTP
unset TLS_CERT TLS_KEY

PROJECT="dispatch-${RUN_ID}"

mkdir -p "$DISPATCH_FILES_ROOT"

# Git in fixtures and the API/agent subprocesses must never inherit host
# signing, hooks, templates or identity. Individual tests may override these.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_TEMPLATE_DIR="$DISPATCH_FILES_ROOT/git-templates"
mkdir -p "$GIT_TEMPLATE_DIR"
export GIT_AUTHOR_NAME="Dispatch Test" GIT_COMMITTER_NAME="Dispatch Test"
export GIT_AUTHOR_EMAIL="test@dispatch.invalid" GIT_COMMITTER_EMAIL="test@dispatch.invalid"
unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS

# The override stamps this run's owner on the container, volume and network,
# so a later run can tell a live run's stack from one whose run was killed.
COMPOSE_FILES=(-f "${ROOT_DIR}/docker-compose.yml" -f "${ROOT_DIR}/scripts/test-stack-owner.compose.yml")

cleanup() {
  local exit_code=$?
  echo "==> Tearing down isolated environment"
  if [ "$exit_code" -ne 0 ]; then
    echo "==> Run failed (exit ${exit_code}); capturing Postgres diagnostics before teardown" >&2
    $COMPOSE -p "$PROJECT" "${COMPOSE_FILES[@]}" logs --tail 100 >&2 2>&1 || true
  fi
  # Agent hosts outlive the server by design; stop the ones this run made.
  for pidfile in "$DISPATCH_AGENT_STATE_ROOT"/*/host.pid; do
    [ -f "$pidfile" ] || continue
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    [ -n "$pid" ] && kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  done
  rm -rf "$DISPATCH_AGENT_STATE_ROOT"
  local down_output
  if ! down_output="$($COMPOSE -p "$PROJECT" "${COMPOSE_FILES[@]}" down -v 2>&1)"; then
    echo "Warning: failed to tear down Postgres project ${PROJECT}:" >&2
    echo "$down_output" >&2
    echo "Clean it up manually with: $COMPOSE -p ${PROJECT} -f ${ROOT_DIR}/docker-compose.yml -f ${ROOT_DIR}/scripts/test-stack-owner.compose.yml down -v" >&2
    # A passing suite must not report success when it leaked a container;
    # a failing suite keeps its own exit code rather than being masked by
    # this secondary failure.
    if [ "$exit_code" -eq 0 ]; then
      echo "Marking this run as failed: the suite passed, but teardown did not." >&2
      exit_code=1
    fi
  fi
  rm -rf "$DISPATCH_FILES_ROOT" "${DISPATCH_FILES_ROOT}-secrets"
  rm -f "$DISPATCH_RELEASE_STORE_PATH" "$DISPATCH_RELEASE_CANDIDATE_STORE_PATH"
  [ "$exit_code" -eq 0 ] || exit "$exit_code"
}
trap cleanup EXIT

# Collects a PID and every current descendant into a flat list, walking
# depth-first. Playwright (via its own CLI launcher) forks worker
# processes; a launcher that dies on TERM without itself forwarding
# anything to a child it forked would otherwise leave that worker running,
# now re-parented and no longer discoverable through it. Collecting the
# whole tree up front — before anything in it has been signaled — and
# killing from that fixed list (rather than re-querying pgrep as things
# die) is what still finds it.
collect_tree() {
  local pid="${1:-}"
  [ -n "$pid" ] || return 0
  local children
  children=$(pgrep -P "$pid" 2>/dev/null) || true
  local child
  for child in $children; do
    collect_tree "$child"
  done
  echo "$pid"
}

# Never signals a process group: a backgrounded job in a non-interactive
# script can share this script's own pgid (job control is off here), so a
# group-wide kill could just as easily hit this wrapper or an unrelated
# sibling process as the owned tree. PIDs only.
kill_pids() {
  local sig="$1"
  shift
  local pid
  for pid in "$@"; do
    kill -"$sig" "$pid" 2>/dev/null || true
  done
}

any_alive() {
  local pid
  for pid in "$@"; do
    kill -0 "$pid" 2>/dev/null && return 0
  done
  return 1
}

# Forwards a caught signal to the running Playwright process *and its owned
# descendants*, waits (bounded) for the whole tree to actually exit, and
# escalates to SIGKILL for anything still alive — e.g. a worker that
# ignored the forwarded signal — before this script itself does. Without
# this, bash only runs the EXIT trap above once a *foreground* command
# returns on its own — a signal sent to this script's own PID while
# Playwright is still running would sit pending until it finishes by
# itself, leaving it (and anything it forked) to keep running
# un-interrupted in the meantime. Backgrounding the test run below and
# `wait`-ing on it (rather than running it as a plain foreground command)
# is what makes this script's own wait interruptible in the first place.
TEST_PID=""
forward_and_wait() {
  local sig="$1"
  local code="$2"
  echo "" >&2
  echo "Interrupted (SIG${sig}); forwarding to the running test process..." >&2
  if [ -n "$TEST_PID" ] && kill -0 "$TEST_PID" 2>/dev/null; then
    local tree
    tree="$(collect_tree "$TEST_PID")"
    # shellcheck disable=SC2086
    kill_pids "$sig" $tree
    local i=0
    # shellcheck disable=SC2086
    while [ $i -lt 10 ] && any_alive $tree; do
      sleep 0.5
      i=$((i + 1))
    done
    # shellcheck disable=SC2086
    any_alive $tree && kill_pids 9 $tree
    wait "$TEST_PID" 2>/dev/null || true
  fi
  exit "$code"
}
trap 'forward_and_wait INT 130' INT
trap 'forward_and_wait TERM 143' TERM

# A run killed with SIGKILL (CI cancellation via scripts/run-owned.mjs, agent
# teardown) never reaches `cleanup`, so its stack outlives it. Remove stacks
# whose owning run is provably gone, then record this run as the owner.
if ! DISPATCH_TEST_STACK_OWNER="$(node "${ROOT_DIR}/scripts/test-stack-sweep.mjs" start \
  --owner-pid "$$" --compose-command "$COMPOSE" \
  --compose-file "${ROOT_DIR}/docker-compose.yml" \
  --compose-file "${ROOT_DIR}/scripts/test-stack-owner.compose.yml")"; then
  echo "Warning: could not label this run's test stack; a later run will judge it by its name" >&2
  DISPATCH_TEST_STACK_OWNER=""
fi
export DISPATCH_TEST_STACK_OWNER

echo "==> Starting isolated Postgres (project: ${PROJECT}, Docker-assigned port)"
$COMPOSE -p "$PROJECT" "${COMPOSE_FILES[@]}" up -d --wait
DB_BINDING="$($COMPOSE -p "$PROJECT" "${COMPOSE_FILES[@]}" port postgres 5432)"
DB_PORT="${DB_BINDING##*:}"
if [[ ! "$DB_PORT" =~ ^[1-9][0-9]*$ ]]; then
  echo "No published PostgreSQL port: $DB_BINDING" >&2
  exit 1
fi
export DATABASE_URL="postgres://dispatch:dispatch@127.0.0.1:${DB_PORT}/dispatch_${RUN_ID}"

if [ "${E2E_SKIP_WEB_BUILD:-}" = "1" ]; then
  test -f "$ROOT_DIR/apps/web/dist/index.html" || { echo "Missing web build; run pnpm run build:web first" >&2; exit 1; }
else
  echo "==> Building web bundle"
  pnpm run build:web
fi

API_PORT="$(find_free_port)"
export E2E_PORT="$API_PORT"
echo "==> Running Playwright tests (API port: ${API_PORT})"
E2E_SKIP_WEB_BUILD=1 pnpm exec playwright test "$@" &
TEST_PID=$!
set +e
wait "$TEST_PID"
TEST_EXIT=$?
set -e
trap - INT TERM
exit "$TEST_EXIT"
