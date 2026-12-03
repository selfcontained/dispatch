#!/usr/bin/env bash
# Creates the production runner update signing keys: runner-a (signs releases)
# and runner-b (offline standby). Run once, by the repository owner, on a
# trusted machine. See docs/runner-update-signing.md.
#
# Private key material never reaches this script's output, a command argument
# or the environment: openssl writes it to mode-0600 files and gh reads the
# active key from a file on stdin.
set -euo pipefail
set +x
umask 077

REPO=selfcontained/dispatch
OPENSSL="${OPENSSL:-openssl}"
DIR="$HOME/.local/state/dispatch/runner-update-production"
ACTIVE=runner-a
STANDBY=runner-b
SECRET=RUNNER_UPDATE_SIGNING_KEY
VARIABLE=RUNNER_UPDATE_SIGNING_KEY_ID

fail() { echo "error: $*" >&2; exit 1; }

[ "$#" -eq 0 ] || fail "this script takes no arguments"

# Everything that can refuse does so before a key exists.
for id in "$ACTIVE" "$STANDBY"; do
  for kind in private public; do
    [ ! -e "$DIR/$id.$kind.pem" ] || fail "$DIR/$id.$kind.pem already exists; refusing to replace a signing key"
  done
done
command -v "$OPENSSL" >/dev/null || fail "$OPENSSL not found"
command -v gh >/dev/null || fail "gh not found"
"$OPENSSL" genpkey -algorithm Ed25519 -out /dev/null 2>/dev/null ||
  fail "$OPENSSL cannot create Ed25519 keys; set OPENSSL to an OpenSSL 3 binary (for example \$(brew --prefix openssl@3)/bin/openssl)"
secrets="$(gh secret list --repo "$REPO" --json name --jq '.[].name')" ||
  fail "cannot list Actions secrets for $REPO; sign in to gh as a repository admin"
variables="$(gh variable list --repo "$REPO" --json name --jq '.[].name')" ||
  fail "cannot list Actions variables for $REPO"
if printf '%s\n' "$secrets" | grep -Fxq "$SECRET"; then
  fail "$REPO already has the $SECRET secret; refusing to replace a signing key"
fi
if printf '%s\n' "$variables" | grep -Fxq "$VARIABLE"; then
  fail "$REPO already has the $VARIABLE variable; refusing to change the signing key ID"
fi

mkdir -p "$DIR"
chmod 700 "$DIR"
# Both pairs are made in a private staging directory and moved into place
# together, so a failure here leaves no key behind.
staging="$(mktemp -d "$DIR/.staging.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
for id in "$ACTIVE" "$STANDBY"; do
  "$OPENSSL" genpkey -algorithm Ed25519 -out "$staging/$id.private.pem"
  chmod 600 "$staging/$id.private.pem"
  "$OPENSSL" pkey -in "$staging/$id.private.pem" -pubout -out "$staging/$id.public.pem"
done
for id in "$ACTIVE" "$STANDBY"; do
  for kind in private public; do
    mv -n "$staging/$id.$kind.pem" "$DIR/$id.$kind.pem"
    [ ! -e "$staging/$id.$kind.pem" ] || fail "$DIR/$id.$kind.pem appeared while the keys were being created"
  done
done

# Only the active key goes to GitHub. The standby never leaves this machine
# except to its offline copies.
if ! gh secret set "$SECRET" --repo "$REPO" < "$DIR/$ACTIVE.private.pem" ||
  ! gh variable set "$VARIABLE" --repo "$REPO" --body "$ACTIVE"; then
  cat >&2 <<MESSAGE
error: the keys were created but GitHub was not fully configured.
Do not run this script again; it will refuse. Finish by hand:
  gh secret set $SECRET --repo $REPO < $DIR/$ACTIVE.private.pem
  gh variable set $VARIABLE --repo $REPO --body $ACTIVE
MESSAGE
  exit 1
fi

cat <<MESSAGE
Created the runner update keys and configured $REPO to sign with $ACTIVE.

Private keys (never share, print or commit these):
  $DIR/$ACTIVE.private.pem
  $DIR/$STANDBY.private.pem

Public keys for productionRunnerUpdateKeys in
packages/runner-protocol/src/update-format.ts:

$ACTIVE (active slot), from $DIR/$ACTIVE.public.pem
$(cat "$DIR/$ACTIVE.public.pem")

$STANDBY (standby slot), from $DIR/$STANDBY.public.pem
$(cat "$DIR/$STANDBY.public.pem")

Next: commit both public keys, then follow "After provisioning" in
docs/runner-update-signing.md.
MESSAGE
