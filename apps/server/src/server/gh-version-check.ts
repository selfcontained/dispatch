/**
 * The oldest GitHub CLI that can verify a Dispatch release download: its
 * `gh attestation verify` takes `--signer-workflow` (2.51.0) and `--hostname`
 * (2.57.0). Verifying a public repository's bundle needs no sign-in.
 */
export const MIN_GH_ATTESTATION_VERSION = "2.57.0";

/**
 * The one rule for "is this gh new enough", as a POSIX sh function. The
 * controller runs it, the generated install script embeds it, and
 * `bin/install-dispatch-runner.sh` and `bin/install-dispatch.sh` carry it
 * byte for byte between the marker lines (a test keeps them identical).
 *
 * `dispatch_gh_version_ok CMD...` runs `CMD... --version`, prints the version
 * it found (empty if none) and succeeds only when it is at least the minimum.
 * The version line is found anywhere in the output: under sudo, gh runs
 * through a login shell whose profile may print first. Both seds read to the
 * end, so nothing upstream dies of SIGPIPE under `pipefail`.
 */
export const GH_VERSION_CHECK_SH = `# >>> dispatch gh version check (generated from apps/server/src/server/gh-version-check.ts)
dispatch_gh_min_version=${MIN_GH_ATTESTATION_VERSION}
dispatch_gh_version_ok() {
  dispatch_gh_found=$("$@" --version 2> /dev/null | sed -n 's/^gh version \\([0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p' | sed -n 1p) || dispatch_gh_found=
  printf '%s\\n' "$dispatch_gh_found"
  [ -n "$dispatch_gh_found" ] || return 1
  printf '%s\\n%s\\n' "$dispatch_gh_min_version" "$dispatch_gh_found" | sort -t. -k1,1n -k2,2n -k3,3n -C
}
# Select only trusted system candidates. The caller supplies a clean version
# probe and handles the diagnostic; untrusted binaries are never executed.
dispatch_select_release_gh() {
  dispatch_gh_rejected=
  dispatch_gh_newest=
  dispatch_gh_newest_version=
  for dispatch_gh_candidate do
    [ -f "$dispatch_gh_candidate" ] && [ -x "$dispatch_gh_candidate" ] || continue
    trusted_system_path "$dispatch_gh_candidate" || { dispatch_gh_rejected=1; continue; }
    gh_bin=$(command /usr/bin/readlink -f -- "$dispatch_gh_candidate") || continue
    if dispatch_gh_version=$(system_gh_version); then
      return 0
    fi
    if [ -z "$dispatch_gh_newest" ] || { [ -n "$dispatch_gh_version" ] && printf '%s\\n%s\\n' "$dispatch_gh_newest_version" "$dispatch_gh_version" | command /usr/bin/sort -t. -k1,1n -k2,2n -k3,3n -C; }; then
      dispatch_gh_newest=$gh_bin
      dispatch_gh_newest_version=$dispatch_gh_version
    fi
  done
  gh_bin=
  dispatch_gh_selection_error="Missing system-wide gh. Install GitHub CLI from cli.github.com using your Linux package manager."
  if [ -n "$dispatch_gh_newest" ]; then
    dispatch_gh_selection_error="Newest trusted GitHub CLI at $dispatch_gh_newest is \${dispatch_gh_newest_version:-unknown}; requires $dispatch_gh_min_version or newer."
    if [ -n "$dispatch_gh_rejected" ] || [ -f "\${HOME:-/root}/.local/bin/gh" ]; then
    printf '%s\\n' 'A newer user-writable gh must be copied to a root-controlled system location; user-writable copies are not used for release verification.' >&2
    fi
  fi
  return 1
}
# <<< dispatch gh version check`;

/** The helper block inside a script, for the test that keeps copies identical. */
export function embeddedGhVersionCheck(script: string): string | null {
  const start = script.indexOf("# >>> dispatch gh version check");
  const endMarker = "# <<< dispatch gh version check";
  const end = script.indexOf(endMarker, start);
  return start < 0 || end < 0
    ? null
    : script.slice(start, end + endMarker.length);
}
