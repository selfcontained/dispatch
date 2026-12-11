#!/usr/bin/env bash
# Exercise the installer with temporary files, a fixture signer and a fake
# service manager. Run from the worktree root.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
# set -e never fires for a failed `! cmd`, nor for a failed [[ ]] on macOS
# bash 3.2, so every [[ ]] and negated check ends in `|| fail`.
fail() {
  printf 'Assertion failed at %s line %s\n' "$0" "${BASH_LINENO[0]}" >&2
  exit 1
}

cat > "$root/run" <<'HARNESS'
source bin/install-dispatch-runner.sh
root=$1
exec 3>&1
action=$2
tag=$3
arch=${4:-x64}
runtime="$root/runtime"
stage="$root/stage"
settings="$root/settings"
config="$settings/runner.json"
state="$root/state"
dedicated=0
requested_user=
source_url=
source_ca=
dev_sha256=
allow_dev=0
allow_downgrade=0
unit=dispatch-runner.service
unit_path="$root/$unit"
update_unit=dispatch-runner-update@.service
command_path="$root/bin/dispatch"
proc_root="$root/proc"
cgroup_root="$root/cgroups"
frozen=0
umask 077
mkdir -p "$runtime" "$stage" "$cgroup_root/service"
if [[ ! -e "$cgroup_root/service/cgroup.events" ]]; then
  printf 'populated 0\nfrozen 0\n' > "$cgroup_root/service/cgroup.events"
fi
install_cleanup_traps

curl() {
  local destination="${@: -1}" url= arg
  for arg; do case "$arg" in http://*|https://*) url=$arg ;; esac; done
  printf '%s\n' "$*" >> "$root/curl"
  case "$url" in
    https://github.com/selfcontained/dispatch/releases/download/*)
      cp "$root/releases/${url#https://github.com/selfcontained/dispatch/releases/download/}" "$destination"
      ;;
    http://controller.test:8080/api/v1/runner-artifacts/abc1234/* | https://controller.test:7443/api/v1/runner-artifacts/abc1234/*)
      # A served file must come over the source's own scheme, pinned for https.
      [[ "$*" == *"--proto =${url%%://*} --proto-redir =${url%%://*} "* ]] || return 1
      if [[ "$url" == https://* && -n "$source_ca" ]]; then
        [[ "$*" == *"--cacert $stage/ca.pem "* ]] && cmp -s "$stage/ca.pem" "$source_ca" || return 60
      fi
      [[ -f "$root/served/${url##*/}" ]] || return 22
      cp "$root/served/${url##*/}" "$destination"
      [[ " $* " != *" -w "* ]] || printf 200
      ;;
    *) return 6 ;;
  esac
}
gh() {
  [[ "$1 $2" == 'attestation verify' && "$*" == *'--repo selfcontained/dispatch'* &&
     "$*" == *'--signer-workflow selfcontained/dispatch/.github/workflows/release.yml'* ]] || return 1
  openssl dgst -sha256 -verify "$root/public.pem" -signature "$3.sigstore.json" "$3"
}
resolve_release_gh() { gh_bin=fixture; }
run_release_gh() { gh "$@"; }
system_gh_version() { printf '2.60.0\n'; }
stat() {
  if [[ "$(uname -s)" == Darwin && "$1" == -c && "$2" == '%d:%i' ]]; then
    command stat -f '%d:%i' "$3"
  else
    command stat "$@"
  fi
}
runner_probe_available() {
  [[ ! -e "$root/no-systemd-run" ]]
}
clear_unreadable_update_fence() {
  # The TypeScript fixture exercises parsing, trial guards and quarantine.
  [[ -s "$stage/dispatch" && -e "$root/allow-fence-quarantine" ]] || return 1
  mv -fT "$state/update/fence.json" "$state/update/fence.json.unreadable-fixture"
}
fixture_update_units_ready() {
  [[ -f "$root/dispatch-runner-update@.service" &&
     -f "$root/dispatch-runner-trial.service" &&
     -f "$root/dispatch-runner.service.d/50-dispatch-trial.conf" &&
     -d "$state/update" && "$runtime/update/activate-helper" -ef "$runtime/dispatch" ]]
}
systemctl() {
  local command="$1"
  printf '%s\n' "$*" >> "$root/systemctl"
  case "$command" in
    start)
      if [[ -e "$root/require-startup-units" ]] && grep -q release-new "$runtime/dispatch"; then
        fixture_update_units_ready && [[ -e "$root/loaded-update-units" ]] || return 1
        # Health drops a failure older than this record in its first sample.
        grep -Fq " $tag" "$runtime/installed-release" || return 1
        # The candidate checks embedded tools at startup, before health.
        tar -xOzf "$stage/dispatch-runner-linux-$arch.tar.gz" bin/install-dispatch-runner.sh | cmp -s - "$runtime/install-dispatch-runner.sh" || return 1
        tar -xOzf "$stage/dispatch-runner-linux-$arch.tar.gz" bin/dispatch-runner | cmp -s - "$runtime/runner-cli" || return 1
        : > "$root/candidate-saw-units"
      fi
      if [[ -e "$root/reject-new" ]] && grep -q release-new "$runtime/dispatch"; then
        return 1
      fi
      : > "$root/running"
      ;;
    enable)
      if [[ -e "$root/reject-enable" ]]; then printf 'fixture service start failed\n' >&2; return 1; fi
      [[ "$*" == 'enable --now dispatch-runner.service' ]] || return 1
      [[ -s "$settings/key.pem" && -s "$settings/cert.pem" && -s "$settings/ca.pem" ]] || return 1
      : > "$root/enabled"
      if [[ ! -e "$root/inactive-after-enable" ]]; then : > "$root/running"; fi
      ;;
    disable) rm -f "$root/enabled" ;;
    list-units|reset-failed) : ;;
    is-active) [[ -e "$root/running" ]];;
    is-enabled)
      if [[ -e "$root/enabled" ]]; then
        printf 'enabled\n'
      else
        printf 'disabled\n'
        return 1
      fi
      ;;
    stop)
      [[ ! -e "$root/frozen" ]] || return 1
      rm -f "$root/running" "$root/restarting"
      printf 'populated 0\nfrozen 0\n' > "$cgroup_root/service/cgroup.events"
      ;;
    show)
      local property="$3" value=
      case "$property" in
        KillMode)
          if [[ -e "$root/custom-kill" ]]; then value=control-group
          elif [[ ! -e "$root/missing-kill" ]]; then value=process
          fi
          ;;
        ExecStop|ExecStopPost) if [[ -e "$root/$property" ]]; then value='custom hook'; fi ;;
        SubState) if [[ -e "$root/restarting" ]]; then value=auto-restart; fi ;;
        ActiveState) if [[ -e "$root/restarting" ]]; then value=activating; else value=inactive; fi ;;
        MainPID)
          value=101
          if [[ -e "$root/restart-after-enable" ]]; then
            if [[ -e "$root/first-pid-read" ]]; then value=102
            else : > "$root/first-pid-read"; fi
          fi
          ;;
        ControlGroup) value=/service ;;
        *) return 1 ;;
      esac
      if [[ -n "$value" || -e "$root/show-empty" ]]; then
        if [[ "$4" == --value ]]; then printf '%s\n' "$value"
        else printf '%s=%s\n' "$property" "$value"
        fi
      fi
      ;;
    freeze)
      : > "$root/frozen"
      printf 'populated 1\nfrozen 1\n' > "$cgroup_root/service/cgroup.events"
      printf '%s\n' 101 > "$cgroup_root/service/cgroup.procs"
      if [[ -e "$root/interrupt-hup" ]]; then kill -HUP "$$"; fi
      if [[ -e "$root/close-stderr" ]]; then
        printf 'frozen-ready\n' >&3
        read -r _
        printf 'closed downstream\n' >&2
      fi
      if [[ -e "$root/engine-helper" ]]; then
        printf '%s\n' 102 >> "$cgroup_root/service/cgroup.procs"
        mkdir -p "$proc_root/101" "$proc_root/102"
        ln -sf "$runtime/dispatch" "$proc_root/101/exe"
        ln -sf "$runtime/dispatch" "$proc_root/102/exe"
        printf 'PPid:\t101\n' > "$proc_root/102/status"
        printf 'dispatch\0runner-engine-host\0' > "$proc_root/102/cmdline"
      fi
      if [[ -e "$root/busy" ]]; then
        mkdir -p "$cgroup_root/service/child"
        if [[ -e "$root/engine-helper" ]]; then
          printf '%s\n' 103 > "$cgroup_root/service/child/cgroup.procs"
          mkdir -p "$proc_root/103"
          printf 'PPid:\t101\n' > "$proc_root/103/status"
          printf 'dispatch\0agent-host\0' > "$proc_root/103/cmdline"
        else printf '%s\n' 102 > "$cgroup_root/service/child/cgroup.procs"; fi
      fi
      ;;
    thaw) rm -f "$root/frozen"; rm -rf "$cgroup_root/service/child" ;;
    --kill-whom=main) [[ "$2" == --version && ! -e "$root/legacy-systemctl" ]];;
    kill)
      local target=--kill-whom=main
      [[ ! -e "$root/legacy-systemctl" ]] || target=--kill-who=main
      [[ "$*" == "kill ${target%=main}=all --signal=SIGKILL dispatch-runner.service" || "$*" == "kill $target --signal=SIGKILL dispatch-runner.service" || "$*" == "kill $target --signal=SIGSTOP dispatch-runner.service" || "$*" == "kill $target --signal=SIGCONT dispatch-runner.service" ]]
      if [[ "$*" == *SIGSTOP* && -e "$root/interrupt-paused" ]]; then kill -HUP "$$"; fi
      ;;
    daemon-reload)
      [[ ! -e "$root/reject-reload" ]] || return 1
      if fixture_update_units_ready; then : > "$root/loaded-update-units"
      else rm -f "$root/loaded-update-units"
      fi
      ;;
    *) return 1 ;;
  esac
}
python3() {
  # Process identity checks run against real /proc in the Linux VM. Here the
  # fixture models an open, recoverable host to exercise the installer gates.
  [[ "$1" == -I && "$2" == "$stage/handoff.py" && "$3" == "$config" &&
     "$5" == 101 && -f "$root/idle-host" ]] &&
    cmp -s "$2" bin/runner-handoff-v1.py && grep -Fxq 102 "$4"
}
getent() {
  case "${@: -1}" in
    dispatch-runner)
      [[ -e "$root/account" ]] || return 2
      printf 'dispatch-runner:x:103:104::%s:/usr/sbin/nologin\n' "$state/home"
      ;;
    installer) printf 'installer:x:1000:1001::%s:/bin/bash\n' "$root/installer home" ;;
    alternate) printf 'alternate:x:2000:2001::%s:/bin/zsh\n' "$root/alternate home" ;;
    root) printf 'root:x:0:0::/root:/bin/bash\n' ;;
    *) return 2 ;;
  esac
}
useradd() { : > "$root/account"; }
userdel() { rm -f "$root/account"; }
install() {
  # Skip ownership changes in the unprivileged fixture.
  local args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac
  done
  command install "${args[@]}"
}
mv() {
  [[ "$1" == -fT && ! -d "$3" ]] || return 1
  command mv -f "$2" "$3"
}
sleep() { :; }
sync() { :; }
flock() { [[ "$*" == '-n 9' ]]; }
# Run the account lookup as this fixture user; record any package install.
setpriv() {
  while [[ "$1" == --* ]]; do shift; done
  "$@"
}
apt-get() { printf 'apt-get %s\n' "$*" >> "$root/package-installs"; }
apt() { printf 'apt %s\n' "$*" >> "$root/package-installs"; }

case "$action" in
  freeze-test)
    exec 2> >(exec 9>&-; tee --output-error=warn "$runtime/last-maintenance.log" >&2)
    stop_runner_for_update
    ;;
  install) parse_install_options "${@:5}"; step "Installing Dispatch runner ${tag#v}"; step "Checking requirements…"; check_dependencies; stage_release; install_runner ;;
  apply)
    # The copied command's entry point: install, or update a managed runner.
    action=install
    parse_install_options "${@:5}"
    validate_source
    if [[ "$allow_dev" == 0 && -n "${SUDO_USER:-}" ]]; then
      resolve_release_gh
      [[ -n "$gh_bin" ]] || exit 1
    fi
    run_action
    ;;
  deps)
    (
      unset -f gh curl
      PATH="$root/rootbin"
      resolve_release_gh() { gh_bin="$root/installer home/tools/bin/gh"; }
      run_release_gh() { "$gh_bin" "$@"; }
      system_gh_version() { dispatch_gh_version_ok run_release_gh; }
      check_dependencies
      check_workload_tools installer 1000 1001 "$root/installer home" /bin/bash
    )
    ;;
  connect)
    # The public wrapper reports its own errors; do not append installer errors.
    failure_reported=1
    export root settings
    export -f systemctl flock sleep
    "$command_path" runner connect --service "$tag"
    ;;
  uninstall) keep_sessions=0; for option in "${@:5}"; do case "$option" in --keep-sessions) keep_sessions=1 ;; --verbose) verbose=1 ;; esac; done; run_action ;;
  *)
    parse_install_options "${@:5}"
    if [[ "$action" != recover && "$allow_dev" == 0 && -n "${SUDO_USER:-}" ]]; then
      resolve_release_gh
      [[ -n "$gh_bin" ]] || exit 1
    fi
    update_runner
    ;;
esac
HARNESS

openssl genrsa -out "$root/private.pem" 2048 2>/dev/null
openssl rsa -in "$root/private.pem" -pubout -out "$root/public.pem" 2>/dev/null
mkdir -p "$root/archive/dist/runner/dist/bun" "$root/archive/dist/bun" "$root/archive/bin"
cp bin/{dispatch-runner,dispatch-runner.service,dispatch-runner-update@.service,dispatch-runner-trial.service,50-dispatch-trial.conf,install-dispatch-runner.sh,runner-handoff-v1.py,pack-release} "$root/archive/bin/"
touch "$root/archive/README.md" "$root/archive/.env.example"
if "$root/archive/bin/pack-release" --runner-arch riscv64 > "$root/pack-error" 2>&1; then exit 1; fi
grep -Fq 'expects x64 or arm64' "$root/pack-error"
if "$root/archive/bin/pack-release" --runner-arch x64 > "$root/pack-error" 2>&1; then exit 1; fi
grep -Fq 'expected one Linux x64 runner and a build identity' "$root/pack-error"
for version in 1.0.0 1.0.1 1.0.2-staging.1; do
  release="$root/releases/v$version"
  mkdir -p "$release"
  for arch in x64 arm64; do
    printf 'server-only fixture\n' > "$root/archive/dist/bun/dispatch-$version-bun-linux-$arch"
    binary="$root/archive/dist/runner/dist/bun/dispatch-$version-bun-linux-$arch"
    mkdir -p "$binary.tools/bin"
    cp bin/install-dispatch-runner.sh bin/dispatch-runner "$binary.tools/bin/"
    chmod 0755 "$binary.tools/bin/"*
    printf '#!/usr/bin/env bash\nversion=%s\n' "$version" > "$binary"
    cat >> "$binary" <<'RUNNER'
if [[ "$*" == runner-update-compatibility ]]; then
  printf '{"version":"%s","revision":"%040d","handoff":{"reads":[1,2],"writes":2}}\n' "$version" 7
  exit 0
fi
[[ "$*" == 'connect --service https://dispatch.example' ]] || exit 1
printf 'fixture-key\n' > "$settings/key.pem"
printf 'fixture-cert\n' > "$settings/cert.pem"
printf 'fixture-ca\n' > "$settings/ca.pem"
printf 'Approved.\n'
RUNNER
    if [[ "$version" == 1.0.1 ]]; then
      printf '# release-new %s\n' "$arch" >> "$root/archive/dist/runner/dist/bun/dispatch-$version-bun-linux-$arch"
    fi
  done
  printf '{"version":"%s","revision":"abc1234"}\n' "$version" > "$root/archive/dist/bun/BUILD_IDENTITY.json"
  for arch in x64 arm64; do
    asset="$release/dispatch-runner-linux-$arch.tar.gz"
    "$root/archive/bin/pack-release" --runner-arch "$arch" --output "$asset" > /dev/null
    tar -xOzf "$asset" bin/install-dispatch-runner.sh > "$release/bootstrap"
    cmp bin/install-dispatch-runner.sh "$release/bootstrap"
    openssl dgst -sha256 -sign "$root/private.pem" -out "$asset.sigstore.json" "$asset"
    rm "$root/archive/dist/runner/dist/bun/dispatch-$version-bun-linux-$arch"
  done
done

run() { bash "$root/run" "${fixture_root:-$root}" "$@"; }
expect_status() {
  local expected="$1" status=0
  shift
  run "$@" > "$root/expected-stdout" 2> "$root/expected-stderr" || status=$?
  cat "$root/expected-stdout"
  cat "$root/expected-stderr" >&2
  if [[ -n "${INSTALLER_SAMPLES_FILE:-}" ]]; then
    {
      printf '\nFAILURE CASE: %s (exit %s)\n' "$*" "$status"
      cat "$root/expected-stdout" "$root/expected-stderr"
    } >> "$INSTALLER_SAMPLES_FILE"
  fi
  if [[ "$expected" != "$status" ]]; then
    printf 'Expected exit %s, got %s from %s\n' "$expected" "$status" "$*" >&2
    exit 1
  fi
}

for fixture in invalid default explicit; do
  fixture_root="$root/$fixture"
  mkdir -p "$fixture_root"
  ln -s "$root/releases" "$fixture_root/releases"
  ln -s "$root/public.pem" "$fixture_root/public.pem"
  case "$fixture" in
    invalid)
      SUDO_USER= expect_status 1 install v1.0.0
      SUDO_USER=root expect_status 1 install v1.0.0
      SUDO_USER=installer expect_status 1 install v1.0.0 x64 --user unknown
      SUDO_USER=installer expect_status 1 install v1.0.0 x64 --user alternate --dedicated-user
      [[ ! -e "$fixture_root/settings/runner.json" && ! -e "$fixture_root/account" ]] || fail
      ;;
    default)
      mkdir "$fixture_root/installer home"
      SUDO_USER=installer run install v1.0.0
      SUDO_USER=installer run install v1.0.0 x64 --user alternate 2> "$fixture_root/reinstall"
      grep -Fq 'Keeping the configured workload account.' "$fixture_root/reinstall"
      grep -Fq '"uid": 1000' "$fixture_root/settings/runner.json"
      grep -Fq "\"home\": \"$fixture_root/installer home\"" "$fixture_root/settings/runner.json"
      ;;
    explicit)
      mkdir "$fixture_root/alternate home"
      SUDO_USER=installer run install v1.0.0 x64 --user alternate
      grep -Fq '"uid": 2000' "$fixture_root/settings/runner.json"
      grep -Fq "\"home\": \"$fixture_root/alternate home\"" "$fixture_root/settings/runner.json"
      ;;
  esac
  if [[ "$fixture" != invalid ]]; then
    [[ -n "$(find "$fixture_root/state" -maxdepth 0 -perm 0755 -print)" ]] || fail
    [[ -n "$(find "$fixture_root/state/runner" -maxdepth 0 -perm 0751 -print)" ]] || fail
    chmod 0711 "$fixture_root/state"
    run update v1.0.1
    [[ -n "$(find "$fixture_root/state" -maxdepth 0 -perm 0755 -print)" ]] || fail
  fi
  [[ ! -e "$fixture_root/state/home" && ! -e "$fixture_root/account" ]] || fail
  [[ -z "$(find "$fixture_root" -path '* home/*' -print)" ]] || fail
done
unset fixture_root

# Release tags: the exact form the controller copies, a SemVer prerelease
# included, and nothing a shell could interpret. Ordering follows SemVer.
(
  source bin/install-dispatch-runner.sh
  for tag in v1.7.40 v1.7.40-staging.22 v0.0.0-0 v1.2.3-01a v2.0.0-rc.1 v1.7.28-dev; do
    valid_release_tag "$tag" || fail
  done
  for tag in 1.7.40 v1.7 v01.7.40 v1.7.40- v1.7.40-staging..22 v1.7.40-staging.01 \
    v1.7.40+build 'v1.7.40-a;id' 'v1.7.40-a b' 'v1.7.40-$(id)' 'v1.7.40-`id`' \
    "v1.7.40-a'" $'v1.7.40-a\nx' ''; do
    if valid_release_tag "$tag"; then fail; fi
  done
  while read -r left right expected; do
    [[ "$(release_order "$left" "$right")" == "$expected" ]] || fail
  done <<'ORDER'
v1.7.40-staging.22 v1.7.40-staging.23 -1
v1.7.40-staging.9 v1.7.40-staging.10 -1
v1.7.40-staging.23 v1.7.40 -1
v1.7.40 v1.7.40-staging.23 1
v1.7.40 v1.7.40 0
v1.7.39 v1.7.40-rc.1 -1
v1.8.0-alpha v1.8.0-alpha.1 -1
v1.8.0-alpha.1 v1.8.0-alpha.beta -1
v1.8.0-beta.11 v1.8.0-rc.1 -1
v10.0.0 v9.99.99 1
v1.8.164 v2.0.0-beta.1 -1
v2.0.0-beta.1 v2.0.0-beta.2 -1
v2.0.0-beta.9 v2.0.0-beta.10 -1
v2.0.0-beta.10 v2.0.0 -1
v2.0.0 v2.0.1 -1
ORDER
)

# A prerelease installs and updates like a release, is recorded, and still
# refuses a lower release without --allow-downgrade.
fixture_root="$root/prerelease"
mkdir -p "$fixture_root/installer home"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
SUDO_USER=installer run install v1.0.1
run update v1.0.2-staging.1
grep -Fq ' v1.0.2-staging.1' "$fixture_root/runtime/installed-release" || fail
grep -Fq 'version=1.0.2-staging.1' "$fixture_root/runtime/dispatch" || fail
expect_status 1 update v1.0.1
grep -Fq 'version=1.0.2-staging.1' "$fixture_root/runtime/dispatch" || fail
expect_status 1 install 'v1.0.2-staging.1;id'
unset fixture_root

# Dependencies: tools already present are reported and left alone; a missing
# one is named and nothing is installed. sudo's PATH may lack the invoking
# user's own gh, so it is found through their login profile.
deps="$root/deps"
mkdir -p "$deps/rootbin" "$deps/installer home/tools/bin"
for tool in curl tar ps find grep tail env sed sort; do
  ln -s "$(command -v "$tool")" "$deps/rootbin/$tool"
done
# A login profile that prints first must not hide the version line.
printf '#!/bin/sh\n[ "$1" = --version ] && echo "Welcome to the build host" && echo "gh version 2.60.0 (2024-10-24)"\n' > "$deps/rootbin/gh"
cp "$deps/rootbin/gh" "$deps/installer home/tools/bin/gh"
ln -s "$(command -v git)" "$deps/installer home/tools/bin/git"
chmod 0755 "$deps/rootbin/gh" "$deps/installer home/tools/bin/gh"
printf 'PATH="$HOME/tools/bin:/usr/bin:/bin"\n' > "$deps/installer home/.bash_profile"
fixture_root=$deps
SUDO_USER=installer run deps "" > "$deps/out"
! grep -q 'Found ' "$deps/out" || fail
[[ ! -e "$deps/package-installs" ]] || fail

rm "$deps/rootbin/tar" "$deps/rootbin/gh"
SUDO_USER=installer expect_status 1 deps "" > "$deps/out" 2> "$deps/err"
grep -Fxq "Missing tar. Install it with your Linux package manager." "$deps/out"
! grep -q "Found " "$deps/out" || fail
grep -Fxq "Checking requirements failed: Install tar. The installer does not install or upgrade packages" "$deps/err"
[[ ! -e "$deps/package-installs" ]] || fail

ln -s "$(command -v tar)" "$deps/rootbin/tar"
printf '#!/bin/sh\nexit 1\n' > "$deps/installer home/tools/bin/gh"
SUDO_USER=installer expect_status 1 deps "" > /dev/null 2> "$deps/err"
grep -Fq "cannot verify release attestations" "$deps/err"
# gh 2.51-2.56 has `attestation verify` but not --hostname.
printf '#!/bin/sh\necho "gh version 2.56.0 (2024-09-09)"\n' > "$deps/installer home/tools/bin/gh"
SUDO_USER=installer expect_status 1 deps "" > /dev/null 2> "$deps/err"
grep -Fq "GitHub CLI 2.56.0 at $deps/installer home/tools/bin/gh cannot verify release attestations (needs gh 2.57.0 or newer)" "$deps/err"
[[ ! -e "$deps/package-installs" ]] || fail
unset fixture_root

fixture_root="$root/missing-probe"
mkdir -p "$fixture_root"
cp -R "$root/releases" "$root/public.pem" "$fixture_root/"
touch "$fixture_root/no-systemd-run"
expect_status 1 install v1.0.0 x64 --dedicated-user > /dev/null 2> "$root/no-systemd-run.err"
grep -Fq 'Install systemd with /usr/bin/systemd-run for runner updates' "$root/no-systemd-run.err" || fail
[[ ! -e "$fixture_root/runtime/dispatch" && ! -e "$fixture_root/account" ]] || fail
unset fixture_root

run install v1.0.0 x64 --dedicated-user
run install v1.0.0 x64 --dedicated-user
[[ -e "$root/account" && -d "$root/state/home" ]] || fail
grep -Fq '"uid": 103' "$root/settings/runner.json"
[[ "$(readlink "$root/bin/dispatch")" == "$root/runtime/runner-cli" ]] || fail
[[ ! -e "$root/running" && ! -e "$root/settings/key.pem" ]] || fail
! grep -Eq '^(start|enable) ' "$root/systemctl" || fail
[[ "$(find "$root/settings/runner.json" -perm 0600 -print)" == "$root/settings/runner.json" ]] || fail
node -e 'if ("workspaces" in JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))) process.exit(1)' "$root/settings/runner.json"
# The fixed trial helper shares the verified executable inode and lives
# behind the private directory. Both units are removed as a pair.
cmp bin/dispatch-runner-trial.service "$root/dispatch-runner-trial.service" || fail
cmp bin/50-dispatch-trial.conf "$root/dispatch-runner.service.d/50-dispatch-trial.conf" || fail
[[ "$root/runtime/update/activate-helper" -ef "$root/runtime/dispatch" ]] || fail
[[ -n "$(find "$root/runtime/update/activate-helper" -perm 0755 -print)" ]] || fail
[[ $(find "$root/dispatch-runner-trial.service" "$root/dispatch-runner.service.d/50-dispatch-trial.conf" -perm 0644 -print | wc -l) -eq 2 ]] || fail
# The fixed staging unit and its private directories come with the release.
cmp 'bin/dispatch-runner-update@.service' "$root/dispatch-runner-update@.service"
[[ -n "$(find "$root/dispatch-runner-update@.service" -perm 0644 -print)" ]] || fail
[[ $(find "$root/runtime/update" "$root/state/update" -maxdepth 0 -type d -perm 0700 -print | wc -l) -eq 2 ]] || fail
grep -Fxq 'ExecStart=/usr/bin/flock --nonblock --conflict-exit-code 75 /var/lib/dispatch-runner/update/stage.lock /opt/dispatch-runner/dispatch runner-update-stage %i' \
  "$root/dispatch-runner-update@.service"
grep -Fxq 'ReadWritePaths=/opt/dispatch-runner/update /var/lib/dispatch-runner/update' "$root/dispatch-runner-update@.service" || fail
[[ "$(grep '^CapabilityBoundingSet=' "$root/dispatch-runner-update@.service")" == 'CapabilityBoundingSet=' ]] || fail
node - "$root/settings/runner.json" "$root/runtime/dispatch" <<'JS'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
assert.equal(config.bins.antigravityBin, config.home + "/.local/bin/agy");
assert.deepEqual(config.engines.antigravity.install, {
  executable: "/bin/bash",
  args: ["-o", "pipefail", "-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"]
});
const packages = { codex: "@openai/codex", claude: "@anthropic-ai/claude-code", opencode: "opencode-ai" };
for (const [engine, pkg] of Object.entries(packages)) {
  const prefix = config.home + "/.local";
  assert.equal(config.bins[engine + "Bin"], prefix + "/bin/" + engine);
  for (const action of ["install", "update"]) {
    assert.deepEqual(config.engines[engine][action], {
      executable: process.argv[3],
      args: ["add", "--global", "--trust", pkg + "@latest"],
      env: {BUN_BE_BUN: "1", BUN_INSTALL: prefix}
    });
  }
}
JS
cp "$root/runtime/dispatch" "$root/original"
# A verified upgrade migrates the exact managed prototype unit.
sed 's/^KillMode=process$/KillMode=control-group/' "$root/dispatch-runner.service" > "$root/legacy-unit"
cp "$root/legacy-unit" "$root/dispatch-runner.service"

chmod 0711 "$root/state"
printf '[Service]\nExecStart=/bin/sh -c %%i\n' > "$root/dispatch-runner-update@.service"
chmod 0755 "$root/runtime/update"
printf '{"phase":"activating"}
' > "$root/state/update/fence.json"
fetches_before_fence=$(wc -l < "$root/curl")
expect_status 1 update v1.0.1
expect_status 1 uninstall unused
[[ $(wc -l < "$root/curl") -eq "$fetches_before_fence" ]] || fail
cmp "$root/original" "$root/runtime/dispatch" || fail
expect_status 1 update v1.0.1 x64 --clear-unreadable-fence
[[ -e "$root/state/update/fence.json" ]] || fail
printf '{' > "$root/state/update/fence.json"
touch "$root/allow-fence-quarantine"
run update v1.0.1 x64 --clear-unreadable-fence
[[ "$(<"$root/state/update/fence.json.unreadable-fixture")" == '{' ]] || fail
[[ ! -e "$root/state/update/fence.json" ]] || fail
rm "$root/allow-fence-quarantine"
# A same-release repair still restarts the supervisor so it rereads the fence.
# A dangling fence path must also be refused by an ordinary manual update.
fixture_root="$root/fence-repair"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user
run connect https://dispatch.example
ln -s nonexistent-fence-target "$fixture_root/state/update/fence.json"
fetches_before_fence=$(wc -l < "$fixture_root/curl")
expect_status 1 update v1.0.0
[[ $(wc -l < "$fixture_root/curl") -eq "$fetches_before_fence" ]] || fail
rm "$fixture_root/state/update/fence.json"
printf '{' > "$fixture_root/state/update/fence.json"
touch "$fixture_root/allow-fence-quarantine"
starts_before_repair=$(grep -c '^start ' "$fixture_root/systemctl" || :)
run update v1.0.0 x64 --clear-unreadable-fence
[[ $(grep -c '^start ' "$fixture_root/systemctl") -gt "$starts_before_repair" ]] || fail
# The copied command always runs install. It reaches the same recovery.
printf '{' > "$fixture_root/state/update/fence.json"
starts_before_repair=$(grep -c '^start ' "$fixture_root/systemctl" || :)
run apply v1.0.0 x64 --clear-unreadable-fence
[[ ! -e "$fixture_root/state/update/fence.json" ]] || fail
[[ $(grep -c '^start ' "$fixture_root/systemctl") -gt "$starts_before_repair" ]] || fail
# The repair keeps the last distinct build, and its record, as the target.
run update v1.0.1
cp "$fixture_root/state/update/previous-verified.json" "$fixture_root/retained.json"
cp "$fixture_root/runtime/previous-verified" "$fixture_root/retained"
retained_inode=$(ls -i "$fixture_root/runtime/previous-verified")
printf '{' > "$fixture_root/state/update/fence.json"
run update v1.0.1 x64 --clear-unreadable-fence
[[ "$(ls -i "$fixture_root/runtime/previous-verified")" == "$retained_inode" ]] || fail
cmp "$fixture_root/retained" "$fixture_root/runtime/previous-verified" || fail
cmp "$fixture_root/retained.json" "$fixture_root/state/update/previous-verified.json" || fail
[[ ! -e "$fixture_root/runtime/previous" ]] || fail
! cmp -s "$fixture_root/runtime/previous-verified" "$fixture_root/runtime/dispatch" || fail
# A refusal leaves the fence where the supervisor read it: a refused downgrade,
# an unknown installed version and a busy runner all come before it is set
# aside, so none can leave a supervisor fenced by a file that is gone.
printf '{' > "$fixture_root/state/update/fence.json"
expect_status 1 update v1.0.0 x64 --clear-unreadable-fence
[[ "$(<"$fixture_root/state/update/fence.json")" == '{' ]] || fail
cp "$fixture_root/runtime/installed-release" "$fixture_root/release-record"
printf '0:0 v1.0.1\n' > "$fixture_root/runtime/installed-release"
expect_status 1 update v1.0.0 x64 --clear-unreadable-fence
[[ "$(<"$fixture_root/state/update/fence.json")" == '{' ]] || fail
cp "$fixture_root/release-record" "$fixture_root/runtime/installed-release"
touch "$fixture_root/busy" "$fixture_root/running"
expect_status 75 update v1.0.1 x64 --clear-unreadable-fence
[[ "$(<"$fixture_root/state/update/fence.json")" == '{' && ! -e "$fixture_root/frozen" ]] || fail
rm "$fixture_root/busy"
# A fence the helper will not set aside refuses before the supervisor stops.
rm "$fixture_root/allow-fence-quarantine"
signals_before_refusal=$(grep -c '^kill ' "$fixture_root/systemctl" || :)
expect_status 1 update v1.0.1 x64 --clear-unreadable-fence
[[ -e "$fixture_root/running" && ! -e "$fixture_root/frozen" && ! -e "$fixture_root/runtime/previous" ]] || fail
[[ $(grep -c '^kill ' "$fixture_root/systemctl" || :) -eq "$signals_before_refusal" ]] || fail
touch "$fixture_root/allow-fence-quarantine"
run update v1.0.1 x64 --clear-unreadable-fence
[[ ! -e "$fixture_root/state/update/fence.json" ]] || fail
fixture_root="$root/fence-unmanaged"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
expect_status 1 apply v1.0.0 x64 --dedicated-user --clear-unreadable-fence 2> "$fixture_root/err"
grep -Fq -- '--clear-unreadable-fence requires an installed runner' "$fixture_root/err" || fail
[[ ! -e "$fixture_root/runtime/dispatch" && ! -e "$fixture_root/curl" ]] || fail
unset fixture_root

cmp "$root/original" "$root/runtime/previous-verified" || fail
[[ "$root/runtime/update/activate-helper" -ef "$root/runtime/dispatch" ]] || fail
# An update restores the release's unit and the directory modes.
cmp 'bin/dispatch-runner-update@.service' "$root/dispatch-runner-update@.service"
[[ -n "$(find "$root/runtime/update" -maxdepth 0 -perm 0700 -print)" ]] || fail
[[ -n "$(find "$root/state" -maxdepth 0 -perm 0755 -print)" ]] || fail
[[ -n "$(find "$root/state/runner" -maxdepth 0 -perm 0751 -print)" ]] || fail
[[ -n "$(find "$root/state/home" -maxdepth 0 -perm 0700 -print)" ]] || fail
[[ -n "$(find "$root/settings" -maxdepth 0 -perm 0711 -print)" ]] || fail
grep -qx 'KillMode=process' "$root/dispatch-runner.service"
printf '# administrator setting\n' >> "$root/dispatch-runner.service"
run update v1.0.1
grep -qx '# administrator setting' "$root/dispatch-runner.service"
grep -q 'release-new x64' "$root/runtime/dispatch"
[[ ! -e "$root/running" && ! -e "$root/settings/key.pem" ]] || fail

# Verify the wrapper starts the service only after a successful connect.
cp "$root/original" "$root/runtime/dispatch"
expect_status 1 connect https://unapproved.example
[[ ! -e "$root/running" && ! -e "$root/enabled" ]] || fail
run connect https://dispatch.example
[[ $(grep -c '^enable --now ' "$root/systemctl") == 1 ]] || fail
[[ -e "$root/running" && -e "$root/enabled" ]] || fail
run install v1.0.0
[[ $(grep -c '^enable --now ' "$root/systemctl") == 1 ]] || fail
cp -R "$root/settings" "$root/original-settings"

# An operator downgrade is the only installer path that moves the floor, and
# only once it has succeeded.
fixture_root="$root/floor"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user
run connect https://dispatch.example
floor="$fixture_root/state/update/floor.json"
high_floor='{"version":"9.9.9","sha256":"fixture"}'
expect_floor() {
  local sha
  sha=$(sha256sum "$fixture_root/runtime/dispatch")
  [[ "$(<"$floor")" == "{\"version\":\"$1\",\"sha256\":\"${sha%% *}\"}" ]]
}
printf '%s' "$high_floor" > "$floor"
run update v1.0.0
[[ "$(<"$floor")" == "$high_floor" ]] || fail
run update v1.0.0 x64 --allow-downgrade > "$fixture_root/out"
expect_floor 1.0.0 || fail
[[ $(grep -Fxc 'Self-update minimum version reset.' "$fixture_root/out") -eq 1 ]] || fail
[[ -n "$(find "$floor" -perm 0600 -print)" ]] || fail
printf '%s' "$high_floor" > "$floor"
touch "$fixture_root/reject-new"
expect_status 1 update v1.0.1 x64 --allow-downgrade
[[ "$(<"$floor")" == "$high_floor" ]] || fail
rm "$fixture_root/reject-new"
run update v1.0.1
[[ "$(<"$floor")" == "$high_floor" ]] || fail
run apply v1.0.0 x64 --allow-downgrade
expect_floor 1.0.0 || fail
[[ -z "$(find "$fixture_root/state/update" -name '.floor.*' -print)" ]] || fail
# Uninstall clears update records even when retaining session artifacts.
printf '%s' "$high_floor" > "$floor"
run uninstall unused x64 --keep-sessions
[[ ! -e "$floor" ]] || fail
SUDO_USER=installer run install v1.0.0
run install v1.0.0 x64 --allow-downgrade
expect_floor 1.0.0 || fail
unset fixture_root

# A self-updated build is refused as the downgrade it is, with either record
# the trial helper has written.
fixture_root="$root/self-updated"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user
run update v1.0.1
read -r installed_key _ < "$fixture_root/runtime/installed-release"
cp "$fixture_root/runtime/dispatch" "$fixture_root/self-updated-bytes"
for key in "$installed_key" "${installed_key#*:}"; do
  printf '%s v1.0.1\n' "$key" > "$fixture_root/runtime/installed-release"
  expect_status 1 update v1.0.0 2> "$fixture_root/err"
  grep -Fq 'Refusing to downgrade Dispatch runner from v1.0.1 to v1.0.0. Use --allow-downgrade to proceed' "$fixture_root/err" || fail
  cmp "$fixture_root/self-updated-bytes" "$fixture_root/runtime/dispatch" || fail
done
unset fixture_root

# previous-verified.json carries the replaced binary's own identity, or is
# absent when that binary cannot report one.
fixture_root="$root/previous-identity"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user
printf 'unreadable\n' > "$fixture_root/runtime/installed-release"
replaced_sha=$(sha256sum "$fixture_root/runtime/dispatch")
run update v1.0.1 x64 --allow-downgrade
[[ "$(<"$fixture_root/state/update/previous-verified.json")" == \
   "{\"version\":\"1.0.0\",\"revision\":\"$(printf '%040d' 7)\",\"sha256\":\"${replaced_sha%% *}\"}" ]] || fail
printf '#!/usr/bin/env bash\nexit 1\n' > "$fixture_root/runtime/dispatch"
cp "$fixture_root/runtime/dispatch" "$fixture_root/unidentified"
run update v1.0.0 x64 --allow-downgrade > "$fixture_root/out"
[[ ! -e "$fixture_root/state/update/previous-verified.json" ]] || fail
! grep -Fq 'previous-verified.json' "$fixture_root/out" || fail
cmp "$fixture_root/unidentified" "$fixture_root/runtime/previous-verified" || fail
unset fixture_root

# Start a phase-2 layout. The new supervisor's first start must see both
# loaded update units and the helper. A failed start restores the old layout.
fixture_root="$root/phase-two"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user
rm -f "$fixture_root/dispatch-runner-update@.service" "$fixture_root/dispatch-runner-trial.service" \
  "$fixture_root/dispatch-runner.service.d/50-dispatch-trial.conf" "$fixture_root/runtime/update/activate-helper" \
  "$fixture_root/loaded-update-units"
rmdir "$fixture_root/dispatch-runner.service.d" "$fixture_root/runtime/update" "$fixture_root/state/update"
run connect https://dispatch.example
touch "$fixture_root/require-startup-units" "$fixture_root/reject-new"
expect_status 1 update v1.0.1
[[ -e "$fixture_root/candidate-saw-units" && -e "$fixture_root/running" ]] || fail
[[ ! -e "$fixture_root/loaded-update-units" && ! -e "$fixture_root/dispatch-runner-trial.service" &&
   ! -e "$fixture_root/dispatch-runner-update@.service" && ! -e "$fixture_root/dispatch-runner.service.d" &&
   ! -e "$fixture_root/runtime/update" && ! -e "$fixture_root/state/update" ]] || fail
rm "$fixture_root/reject-new" "$fixture_root/candidate-saw-units"
run update v1.0.1
[[ -e "$fixture_root/candidate-saw-units" && -e "$fixture_root/loaded-update-units" ]] || fail
unset fixture_root

# A deferred update leaves the on-host maintenance tools as they were.
printf '# stale updater\n' > "$root/runtime/install-dispatch-runner.sh"
printf '# stale cli\n' > "$root/runtime/runner-cli"
: > "$root/busy"
expect_status 75 update v1.0.1
cmp "$root/original" "$root/runtime/dispatch"
grep -Fxq '# stale updater' "$root/runtime/install-dispatch-runner.sh"
grep -Fxq '# stale cli' "$root/runtime/runner-cli"
[[ ! -e "$root/runtime/previous" ]] || fail
! grep -q '^kill ' "$root/systemctl" || fail
grep -q '^thaw ' "$root/systemctl"
# Even a recoverable host must survive the effective unit's stop policy.
touch "$root/idle-host" "$root/custom-kill"
expect_status 75 update v1.0.1
[[ ! -e "$root/runtime/previous" && ! -e "$root/frozen" ]] || fail
rm "$root/custom-kill"
for unsafe in missing-kill ExecStop ExecStopPost; do
  touch "$root/$unsafe"
  expect_status 75 update v1.0.1
  rm "$root/$unsafe"
done
touch "$root/show-empty"

printf '# prior staging unit\n' >> "$root/dispatch-runner-update@.service"
cp "$root/dispatch-runner-update@.service" "$root/prior-staging-unit"
ln -sf "$root/runtime/runner-cli" "$root/bin/dispatch-runner"
: > "$root/reject-new"
expect_status 1 update v1.0.1 arm64
cmp "$root/prior-staging-unit" "$root/dispatch-runner-update@.service"
cmp "$root/original" "$root/runtime/dispatch"
[[ ! -e "$root/runtime/previous" && -e "$root/running" ]] || fail
grep -Fxq '# stale updater' "$root/runtime/install-dispatch-runner.sh" || fail
grep -Fxq '# stale cli' "$root/runtime/runner-cli" || fail
[[ "$(readlink "$root/bin/dispatch-runner")" == "$root/runtime/runner-cli" ]] || fail
rm "$root/reject-new"

grep -Fq "New runner failed to start" "$root/runtime/last-maintenance.log"
[[ -n "$(find "$root/runtime/last-maintenance.log" -perm 0600 -print)" ]] || fail
grep -Fq '"step":"start","exitCode":1' "$root/runtime/last-maintenance-failure.json"
: > "$root/legacy-systemctl"
run update v1.0.1 arm64
grep -Fxq 'kill --kill-who=main --signal=SIGKILL dispatch-runner.service' "$root/systemctl"
[[ ! -e "$root/runtime/last-maintenance-failure.json" ]] || fail
grep -q 'release-new arm64' "$root/runtime/dispatch"
[[ ! -e "$root/runtime/previous" ]] || fail
# A successful update refreshes them from the verified archive.
cmp bin/install-dispatch-runner.sh "$root/runtime/install-dispatch-runner.sh"
cmp bin/dispatch-runner "$root/runtime/runner-cli"
[[ -x "$root/runtime/install-dispatch-runner.sh" && -x "$root/runtime/runner-cli" ]] || fail
diff -r "$root/original-settings" "$root/settings"

# A recovery record survives an interrupted swap.
cp "$root/original" "$root/runtime/previous"
expect_status 75 recover ""
cp bin/runner-handoff-v1.py "$root/runtime/previous-handoff.py"
run recover ""
cmp "$root/original" "$root/runtime/dispatch"
diff -r "$root/original-settings" "$root/settings"

# A controller serves its own build. The same command installs a clean host
# and later updates it in place; the release is verified as from GitHub.
hosted="$root/hosted"
mkdir -p "$hosted/served" "$hosted/installer home/.local/bin"
printf 'PATH="$HOME/.local/bin:$PATH"\n' > "$hosted/installer home/.bash_profile"
cat > "$hosted/installer home/.local/bin/gh" <<'GH'
#!/bin/sh
set -eu
[ "${USER:-}" = installer ] && [ -f "$HOME/../public.pem" ] || {
  echo "Fixture gh did not inherit the invoking account" >&2
  exit 1
}
stage=$(dirname "$3")
echo "$USER" >> "$HOME/../gh-users"
[ -n "$(find "$stage" -maxdepth 0 -perm 0711 -print)" ]
[ -n "$(find "$3" -perm 0644 -print)" ]
[ -n "$(find "$7" -perm 0644 -print)" ]
openssl dgst -sha256 -verify "$HOME/../public.pem" -signature "$7" "$3"
GH
chmod 0755 "$hosted/installer home/.local/bin/gh"
ln -s "$root/public.pem" "$hosted/public.pem"
printf 'fixture-ca\n' > "$hosted/ca.pem"
serve() {
  rm -f "$hosted/served/"*
  cp "$root/releases/$1/dispatch-runner-linux-"*.tar.gz "$hosted/served/"
  if [[ "${2:-}" != dev ]]; then
    cp "$root/releases/$1/dispatch-runner-linux-"*.sigstore.json "$hosted/served/"
  fi
}
https_source=https://controller.test:7443/api/v1/runner-artifacts/abc1234
http_source=http://controller.test:8080/api/v1/runner-artifacts/abc1234
fixture_root=$hosted
serve v1.0.0
SUDO_USER=installer run apply v1.0.0 x64 --source "$https_source" --cacert "$hosted/ca.pem"
grep -q 'release-new' "$hosted/runtime/dispatch" && exit 1
grep -Fq '"uid": 1000' "$hosted/settings/runner.json"
! grep -q github.com "$hosted/curl" || fail
grep -Fq "$https_source/dispatch-runner-linux-x64.tar.gz.sigstore.json" "$hosted/curl"
[[ ! -e "$hosted/gh-users" ]] || fail
if grep -Fq dispatch-runner-linux-arm64 "$hosted/curl"; then exit 1; fi
# An old controller with only an aggregate must fail without requesting it.
mv "$hosted/served/dispatch-runner-linux-x64.tar.gz" "$hosted/served/dispatch-server.tar.gz"
SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --source "$http_source" 2> "$hosted/err"
grep -Fq 'Releases without native runner payloads are unsupported' "$hosted/err"
if grep -Fq dispatch-server.tar.gz "$hosted/curl"; then exit 1; fi
# An enrolled runner keeps its credentials and account across the update.
printf 'enrolled\n' > "$hosted/settings/cert.pem"
serve v1.0.1
SUDO_USER=installer run apply v1.0.1 x64 --source "$https_source" --cacert "$hosted/ca.pem" --user alternate 2> "$hosted/err"
grep -Fq 'Keeping the configured workload account.' "$hosted/err"
grep -q 'release-new x64' "$hosted/runtime/dispatch"
grep -Fq '"uid": 1000' "$hosted/settings/runner.json"
grep -Fxq enrolled "$hosted/settings/cert.pem"
[[ ! -e "$hosted/runtime/previous" ]] || fail
cp "$hosted/runtime/dispatch" "$hosted/current"
# The same build still brings stale maintenance tools up to date.
printf '# stale updater\n' > "$hosted/runtime/install-dispatch-runner.sh"
printf '# stale cli\n' > "$hosted/runtime/runner-cli"
SUDO_USER=installer run apply v1.0.1 x64 --source "$http_source" > "$hosted/out"
grep -Fxq 'Runner already has the requested release.' "$hosted/out"
cmp bin/install-dispatch-runner.sh "$hosted/runtime/install-dispatch-runner.sh"
cmp bin/dispatch-runner "$hosted/runtime/runner-cli"
# Bytes the controller serves still need the release signature.
printf 'tampered\n' >> "$hosted/served/dispatch-runner-linux-x64.tar.gz"
SUDO_USER=installer expect_status 1 apply v1.0.1 x64 --source "$http_source"
cmp "$hosted/current" "$hosted/runtime/dispatch"
# Refuse a downgrade through both entry points, before fetching or stopping.
serve v1.0.0
for action in update apply; do
  SUDO_USER=installer expect_status 1 "$action" v1.0.0 x64 --source "$http_source" 2> "$hosted/err"
  grep -Fq 'Refusing to downgrade Dispatch runner from v1.0.1 to v1.0.0' "$hosted/err"
  cmp "$hosted/current" "$hosted/runtime/dispatch"
done
# A different build at the same version is allowed.
serve v1.0.1
SUDO_USER=installer run apply v1.0.1 arm64 --source "$http_source"
grep -q 'release-new arm64' "$hosted/runtime/dispatch"
cp "$hosted/runtime/dispatch" "$hosted/current"
# A runner installed before version records predates the guard, so it updates
# without the flag and gains a record.
rm "$hosted/runtime/installed-release"
SUDO_USER=installer run apply v1.0.1 x64 --source "$http_source" > "$hosted/out"
grep -Fxq 'Installed runner version is unknown. Replacing it with v1.0.1.' "$hosted/out"
grep -q 'release-new x64' "$hosted/runtime/dispatch"
grep -Fq ' v1.0.1' "$hosted/runtime/installed-release"
cp "$hosted/runtime/dispatch" "$hosted/current"
# A record that cannot be read still needs the flag, until a byte-identical
# verified release identifies the runner.
printf 'unreadable\n' > "$hosted/runtime/installed-release"
SUDO_USER=installer expect_status 1 apply v1.0.1 arm64 --source "$http_source" 2> "$hosted/err"
grep -Fq 'Cannot determine the installed Dispatch runner version' "$hosted/err"
cmp "$hosted/current" "$hosted/runtime/dispatch"
SUDO_USER=installer run apply v1.0.1 x64 --source "$http_source" > "$hosted/out"
grep -Fxq 'Runner already has the requested release.' "$hosted/out"
grep -Fq ' v1.0.1' "$hosted/runtime/installed-release"
# A dev build has no signature. It is refused unless the operator accepts it,
# and then only bytes that match the copied digest are used.
serve v1.0.0 dev
SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --source "$http_source" --allow-downgrade
cmp "$hosted/current" "$hosted/runtime/dispatch"
SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --source "$http_source" --sha256 "$(printf '0%.0s' {1..64})"
digest=$(sha256sum "$hosted/served/dispatch-runner-linux-x64.tar.gz")
digest=${digest%% *}
SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --allow-unverified-dev-build --sha256 "$digest"
SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --source "$http_source" --allow-unverified-dev-build \
  --allow-downgrade --sha256 "$(printf '0%.0s' {1..64})" 2> "$hosted/err"
grep -Fq 'does not match the copied digest' "$hosted/err"
cmp "$hosted/current" "$hosted/runtime/dispatch"
SUDO_USER=installer run apply v1.0.0 x64 --source "$http_source" --allow-unverified-dev-build --allow-downgrade --sha256 "$digest" 2> "$hosted/err"
grep -Fq 'WARNING: This is an unverified dev build of Dispatch' "$hosted/err"
! grep -q 'release-new' "$hosted/runtime/dispatch" || fail
for bad in ftp://controller.test/api/v1/runner-artifacts/abc1234 "$http_source/../x" https://controller.test/other; do
  SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --source "$bad"
done
SUDO_USER=installer expect_status 1 apply v1.0.0 x64 --source "$http_source" --cacert "$hosted/ca.pem"
unset fixture_root

printf 'tampered\n' >> "$root/releases/v1.0.1/dispatch-runner-linux-x64.tar.gz"
expect_status 1 update v1.0.1
cmp "$root/original" "$root/runtime/dispatch"
expect_status 75 uninstall unused
rm -f "$root/busy" "$root/idle-host"
run uninstall unused
[[ ! -e "$root/runtime/dispatch" && ! -e "$root/runtime/update/activate-helper" ]] || fail
[[ ! -e "$root/dispatch-runner-trial.service" && ! -e "$root/dispatch-runner.service.d/50-dispatch-trial.conf" ]] || fail
[[ ! -e "$root/settings" && ! -e "$root/state" && ! -e "$root/runtime" ]] || fail
SUDO_USER=installer run install v1.0.0
[[ -s "$root/settings/runner.json" ]] || fail
[[ "$root/runtime/update/activate-helper" -ef "$root/runtime/dispatch" ]] || fail

# New uninstall cases use only fixture processes and directories.
for mode in idle busy keep; do
  fixture_root="$root/uninstall-$mode"
  mkdir -p "$fixture_root"
  ln -s "$root/releases" "$fixture_root/releases"
  ln -s "$root/public.pem" "$fixture_root/public.pem"
  run install v1.0.0 x64 --dedicated-user > "$fixture_root/install-out"
  grep -Fxq 'Downloading runner…' "$fixture_root/install-out" || fail
  grep -Fxq 'Verifying download…' "$fixture_root/install-out" || fail
  grep -Fxq 'Installing service…' "$fixture_root/install-out" || fail
  grep -Fxq 'Runner installed.' "$fixture_root/install-out" || fail
  ! grep -Eq 'Verified OK|Found |\.stage\.' "$fixture_root/install-out" || fail
  touch "$fixture_root/engine-helper" "$fixture_root/running"
  mkdir -p "$fixture_root/dispatch-runner-update@fixture.service.d"
  touch "$fixture_root/dispatch-runner-update@fixture.service.d/override.conf"
  mkdir -p "$fixture_root/state/sessions" "$fixture_root/state/repositories"
  printf 'artifact' > "$fixture_root/state/sessions/kept"
  if [[ "$mode" == busy ]]; then
    touch "$fixture_root/busy"
    expect_status 75 uninstall unused > "$fixture_root/out" 2> "$fixture_root/err"
    grep -Fq 'This runner has 1 open agent session(s). Archive or stop them in Dispatch, then run this again.' "$fixture_root/err" || fail
    [[ -e "$fixture_root/runtime/dispatch" && -e "$fixture_root/running" && ! -e "$fixture_root/frozen" ]] || fail
    continue
  fi
  if [[ "$mode" == keep ]]; then run uninstall unused x64 --keep-sessions > "$fixture_root/out"
  else run uninstall unused > "$fixture_root/out"; fi
  grep -Fxq 'Runner uninstalled.' "$fixture_root/out" || fail
  if [[ -n "${INSTALLER_SAMPLES_FILE:-}" ]]; then
    { printf '\nSUCCESS: install\n'; cat "$fixture_root/install-out"; printf '\nSUCCESS: uninstall %s\n' "$mode"; cat "$fixture_root/out"; } >> "$INSTALLER_SAMPLES_FILE"
  fi
  [[ ! -e "$fixture_root/runtime" && ! -e "$fixture_root/settings" && ! -e "$fixture_root/bin/dispatch" && ! -e "$fixture_root/dispatch-runner.service.d" && ! -e "$fixture_root/dispatch-runner-update@fixture.service.d" ]] || fail
  if [[ "$mode" == keep ]]; then
    [[ -f "$fixture_root/state/sessions/kept" && ! -e "$fixture_root/state/update" && -e "$fixture_root/account" ]] || fail
  else [[ ! -e "$fixture_root/state" && ! -e "$fixture_root/account" ]] || fail; fi
done
unset fixture_root

# Updating a managed installation migrates the command, including same-build repair.
fixture_root="$root/command-migration"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user > /dev/null
mv "$fixture_root/bin/dispatch" "$fixture_root/bin/dispatch-runner"
run update v1.0.0 > /dev/null
[[ -L "$fixture_root/bin/dispatch" && ! -L "$fixture_root/bin/dispatch-runner" ]] || fail
run update v1.0.0 x64 --verbose > "$fixture_root/out" 2> "$fixture_root/err"
grep -Fq 'Verified OK' "$fixture_root/err" || fail
unset fixture_root

fixture_root="$root/uninstall-retry"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user > /dev/null
touch "$fixture_root/reject-reload"
expect_status 1 uninstall unused > "$fixture_root/out" 2> "$fixture_root/err"
[[ -f "$fixture_root/settings/runner.json" && -x "$fixture_root/runtime/install-dispatch-runner.sh" ]] || fail
rm "$fixture_root/reject-reload"
run uninstall unused > /dev/null
[[ ! -e "$fixture_root/settings" && ! -e "$fixture_root/runtime" ]] || fail
unset fixture_root

# Approval precedes service startup; success is the final line only after
# systemd confirms the service is active. Start failures never print Connected.
fixture_root="$root/connect-output"
mkdir -p "$fixture_root"
ln -s "$root/releases" "$fixture_root/releases"
ln -s "$root/public.pem" "$fixture_root/public.pem"
run install v1.0.0 x64 --dedicated-user > /dev/null
for failure in reject-enable inactive-after-enable restart-after-enable; do
  touch "$fixture_root/$failure"
  expect_status 1 connect https://dispatch.example > "$fixture_root/out" 2> "$fixture_root/err"
  [[ "$(<"$fixture_root/out")" == $'Approved.\nStarting runner…' ]] || fail
  ! grep -Fq 'Connected.' "$fixture_root/out" "$fixture_root/err" || fail
  grep -Fxq 'Starting runner failed: The runner service did not start.' "$fixture_root/err" || fail
  [[ "$(tail -n 1 "$fixture_root/err")" == 'Next: sudo dispatch runner status' ]] || fail
  rm "$fixture_root/$failure"
  rm -f "$fixture_root/running" "$fixture_root/first-pid-read"
done
run connect https://dispatch.example > "$fixture_root/out"
[[ "$(<"$fixture_root/out")" == $'Approved.\nStarting runner…\nConnected. This runner is online in Dispatch.' ]] || fail
unset fixture_root

printf 'Runner installer fixtures passed.\n'

# The real resolver must ignore all workload code, even with a hostile env.
(
  source bin/install-dispatch-runner.sh
  hostile="$root/hostile"
  mkdir -p "$hostile/.local/bin" "$hostile/.dispatch"
  printf '#!/bin/sh\necho compromised > "%s"\n' "$hostile/used" > "$hostile/.local/bin/gh"
  chmod +x "$hostile/.local/bin/gh"
  printf 'gh() { echo compromised; }; export -f gh\n' > "$hostile/.bash_profile"
  printf 'echo compromised > "%s"\n' "$hostile/used" > "$hostile/.dispatch/env"
  export HOME="$hostile" SUDO_USER=installer account_base_path="$hostile/.local/bin"
  export PATH="$hostile/.local/bin:$PATH"
  gh() { : > "$hostile/used"; }
  export -f gh
  if (resolve_release_gh); then
    resolve_release_gh
    [[ "$gh_bin" == /usr/*/gh || "$gh_bin" == /usr/bin/gh ]] || fail
    run_release_gh --version >/dev/null 2>&1 || :
  fi
  [[ ! -e "$hostile/used" ]] || fail
)


# Interrupt at fixture-controlled freeze/pause points, without timing races.
for point in interrupt-hup interrupt-paused; do
  fixture_root="$root/$point"
  mkdir -p "$fixture_root"
  touch "$fixture_root/$point" "$fixture_root/running"
  expect_status 129 freeze-test v1.0.0
  [[ ! -e "$fixture_root/frozen" ]] || fail
  grep -Fxq 'thaw dispatch-runner.service' "$fixture_root/systemctl" || fail
  if [[ "$point" == interrupt-paused ]]; then
    grep -Fq -- '--signal=SIGCONT' "$fixture_root/systemctl" || fail
  fi
done
unset fixture_root
fixture_root="$root/closed-pipe"
mkdir -p "$fixture_root"
touch "$fixture_root/close-stderr" "$fixture_root/running"
python3 - "$root/run" "$fixture_root" <<'DRIVER'
import subprocess, sys
p = subprocess.Popen(["bash", sys.argv[1], sys.argv[2], "freeze-test", "v1.0.0"],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
assert p.stdout.readline() == b"frozen-ready\n"
p.stderr.close()
p.stdin.write(b"continue\n")
p.stdin.close()
assert p.wait(timeout=10) == 0
DRIVER
[[ ! -e "$fixture_root/frozen" ]] || fail
unset fixture_root

# An empty crash loop can stop even without a handoff helper or default hooks.
fixture_root="$root/empty-crash-loop"
mkdir -p "$fixture_root/cgroups/service"
printf 'populated 0\nfrozen 0\n' > "$fixture_root/cgroups/service/cgroup.events"
touch "$fixture_root/restarting" "$fixture_root/custom-kill" "$fixture_root/ExecStop"
run freeze-test v1.0.0
[[ ! -e "$fixture_root/restarting" ]] || fail
grep -Fxq 'stop dispatch-runner.service' "$fixture_root/systemctl" || fail
# A populated crash loop still refuses an unsafe stop.
printf 'populated 1\nfrozen 0\n' > "$fixture_root/cgroups/service/cgroup.events"
touch "$fixture_root/restarting"
expect_status 75 freeze-test v1.0.0
[[ -e "$fixture_root/restarting" ]] || fail
unset fixture_root

# Exercise the shared selection with explicit-mode fixtures, without root or
# executing rejected candidates. The trust callback models system ownership.
(
  source bin/install-dispatch-runner.sh
  selection="$(cd "$root" && pwd -P)/selection"
  mkdir -m 0755 "$selection"
  for name in old new hostile; do
    version=2.4.0
    [[ "$name" == old ]] || version=2.102.1
    printf '#!/bin/sh\necho "gh version %s"\n' "$version" > "$selection/$name"
    chmod 0755 "$selection/$name"
  done
  printf '#!/bin/sh\ntouch "%s"\n' "$selection/executed" > "$selection/hostile"
  chmod 0777 "$selection/hostile"
  trusted_system_path() { [[ "$1" != "$selection/hostile" ]]; }
  system_gh_version() { dispatch_gh_version_ok "$gh_bin"; }
  dispatch_select_release_gh "$selection/old" "$selection/new" || fail
  [[ "$gh_bin" == "$selection/new" ]] || fail
  dispatch_select_release_gh "$selection/new" "$selection/old" || fail
  [[ "$gh_bin" == "$selection/new" ]] || fail
  if dispatch_select_release_gh "$selection/old" "$selection/hostile" 2>"$selection/err"; then fail; fi
  [[ "$dispatch_gh_selection_error" == "Newest trusted GitHub CLI at $selection/old is 2.4.0; requires 2.57.0 or newer." ]] || fail
  grep -Fq 'user-writable copies are not used' "$selection/err" || fail
  [[ ! -e "$selection/executed" ]] || fail
  if dispatch_select_release_gh "$selection/old" 2>/dev/null; then fail; fi
  [[ "$dispatch_gh_selection_error" == *'2.4.0; requires 2.57.0'* ]] || fail
)

# Frozen-process handoff gates use processes, never session-directory counts.
(
  source bin/install-dispatch-runner.sh
  root="$root/handoff-selection"
  stage="$root/stage"; runtime="$root/runtime"; proc_root="$root/proc"
  config="$root/config"; action=update
  mkdir -p "$stage" "$runtime" "$proc_root/101" "$proc_root/102"
  chmod 0755 "$root" "$stage" "$runtime" "$proc_root" "$proc_root/101" "$proc_root/102"
  printf executable > "$runtime/dispatch"
  chmod 0755 "$runtime/dispatch"
  ln "$runtime/dispatch" "$proc_root/101/exe"
  ln "$runtime/dispatch" "$proc_root/102/exe"
  printf 'PPid:\t101\n' > "$proc_root/102/status"
  printf 'dispatch\0runner-engine-host\0' > "$proc_root/102/cmdline"
  printf '101\n102\n' > "$stage/pids"
  chmod 0644 "$stage/pids" "$proc_root/102/status" "$proc_root/102/cmdline"
  defer() { printf '%s\n' "$*" >&2; exit 75; }
  # No handoff helper: an idle engine and abandoned session directories suffice.
  mkdir -p "$root/sessions/archived-one" "$root/sessions/archived-two"
  check_session_handoff "$stage/pids" 101 || fail
  printf '101\n' > "$stage/pids"
  check_session_handoff "$stage/pids" 101 || fail
  printf '101\n102\n' > "$stage/pids"
  for hostile in parent executable; do
    printf 'PPid:\t999\n' > "$proc_root/102/status"
    if [[ "$hostile" == executable ]]; then
      printf 'PPid:\t101\n' > "$proc_root/102/status"
      rm "$proc_root/102/exe"
      printf foreign > "$proc_root/102/exe"
    fi
    if (check_session_handoff "$stage/pids" 101) 2>"$root/reason"; then fail; else [[ "$?" == 75 ]] || fail; fi
    grep -Fq 'a runner operation is still in progress' "$root/reason" || fail
  done
  rm "$proc_root/102/exe"
  ln "$runtime/dispatch" "$proc_root/102/exe"
  printf 'PPid:\t101\n' > "$proc_root/102/status"
  printf 'dispatch\0agent-host\0' > "$proc_root/102/cmdline"
  if (check_session_handoff "$stage/pids" 101) 2>"$root/reason"; then fail; else
    [[ "$?" == 75 ]] || fail
  fi
  grep -Fq '1 agent session is running; target release cannot reattach open sessions' "$root/reason" || fail
  printf helper > "$stage/handoff.py"; chmod 0644 "$stage/handoff.py"
  preserves_session_processes() { return 0; }
  python3() { printf 'Preserving 1 open runner session(s).\n'; }
  check_session_handoff "$stage/pids" 101 || fail
)

# Recovery from persisted snapshots restores tools after a killed updater;
# snapshots made by old installers leave installed tools untouched.
(
  source bin/install-dispatch-runner.sh
  runtime="$root/tools-recovery/runtime"; stage="$root/tools-recovery/stage"
  state="$root/tools-recovery/state"; unit=runner.service; update_unit=update.service
  unit_path="$root/tools-recovery/units/$unit"
  command_path="$root/tools-recovery/bin/dispatch"
  mkdir -p "$runtime" "$stage" "$state" "${unit_path%/*}" "${command_path%/*}"
  printf old-installer > "$runtime/install-dispatch-runner.sh"
  printf old-wrapper > "$runtime/runner-cli"
  chmod 0755 "$runtime/install-dispatch-runner.sh" "$runtime/runner-cli"
  ln -s "$runtime/runner-cli" "$command_path"
  ln -s "$runtime/runner-cli" "${command_path%/*}/dispatch-runner"
  sync() { :; }
  systemctl() { :; }
  snapshot_update_units
  printf new > "$runtime/install-dispatch-runner.sh"
  printf new > "$runtime/runner-cli"
  rm "${command_path%/*}/dispatch-runner"
  (restore_update_units)
  [[ "$(<"$runtime/install-dispatch-runner.sh")" == old-installer ]] || fail
  [[ "$(<"$runtime/runner-cli")" == old-wrapper ]] || fail
  [[ "$(readlink "${command_path%/*}/dispatch-runner")" == "$runtime/runner-cli" ]] || fail
  rm -rf "$runtime/previous-units/tools"
  printf retained > "$runtime/runner-cli"
  restore_update_units
  [[ "$(<"$runtime/runner-cli")" == retained ]] || fail
)
