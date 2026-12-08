import { X509Certificate } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  RUNNER_INSTALL_PATH,
  RUNNER_LISTENER_INSTALL_PATH,
  RunnerRequestError,
} from "../runners/host.js";
import {
  RUNNER_ARCHES,
  runnerArchiveName,
  type RunnerArch,
  type RunnerArtifactSource,
} from "../server/runner-artifacts.js";
import { hostHint } from "./runners.js";
import { describeRunnerDownloadProblem } from "../server/runner-download-verifier.js";
import {
  GH_VERSION_CHECK_SH,
  MIN_GH_ATTESTATION_VERSION,
} from "../server/gh-version-check.js";

import { RUNNER_DOWNLOAD_RETRY_SH } from "../server/runner-download-retry.js";

const BOOTSTRAP = "install-dispatch-runner.sh";
const DEV_FLAG = "--allow-unverified-dev-build";
const ORIGIN =
  /^https?:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const SHA256 = /^[a-f0-9]{64}$/;
/** Release or prerelease semver, with only shell-safe tag characters. */
const VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
/** Base64 SHA-256 of a DER SubjectPublicKeyInfo, as curl's --pinnedpubkey takes it. */
const PIN = /^[A-Za-z0-9+/]{43}=$/;
const PEM =
  /^-----BEGIN CERTIFICATE-----\n(?:[A-Za-z0-9+/=]{1,76}\n)+-----END CERTIFICATE-----\n?$/;

/** Single-quote a value for a POSIX shell. */
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

function checkOrigin(origin: string) {
  if (!ORIGIN.test(origin)) throw new Error("Invalid runner artifact origin");
}

/**
 * The one-liner Settings copies. Over the runner listener, curl pins the
 * listener's public key, which authenticates the controller even with `-k`;
 * the script it fetches carries everything else. Without the listener, the
 * web origin serves the same script.
 */
export function runnerInstallCommand(input: { origin: string; pin?: string }) {
  const { origin, pin } = input;
  checkOrigin(origin);
  if (pin === undefined)
    return `curl -fsSL ${origin}${RUNNER_INSTALL_PATH} | sudo bash`;
  if (!origin.startsWith("https://"))
    throw new Error("A pinned key needs an https origin");
  if (!PIN.test(pin)) throw new Error("Invalid runner listener pin");
  return `curl -fsSk --pinnedpubkey 'sha256//${pin}' ${origin}${RUNNER_LISTENER_INSTALL_PATH} | sudo bash`;
}

export type RunnerInstallScript = {
  /** `https://host:port` of the runner listener, or the web origin. */
  origin: string;
  revision: string;
  version: string;
  /** The listener's runner CA; required with a listener origin. */
  caPem?: string;
  /** The one-liner that fetched this script, quoted in the dev refusal. */
  command: string;
  /** Present only for an unverified dev build: digests to check instead. */
  dev?: {
    bootstrapSha256: string;
    archiveSha256: Partial<Record<RunnerArch, string>>;
  };
};

/**
 * The script the one-liner pipes into `sudo bash`: it installs a clean runner
 * or updates a managed one from this controller's own build. Nothing it
 * downloads runs before it is verified: a release bootstrap by its Sigstore
 * provenance, a dev bootstrap by the digest embedded here and only after the
 * operator passed the dev flag. Over the listener, every further download
 * trusts only the runner CA this pinned response carries. The brace group
 * contains both the function and its call, with no bytes outside it.
 */
export function runnerInstallScript(input: RunnerInstallScript) {
  const { origin, revision, version, caPem, command, dev } = input;
  checkOrigin(origin);
  if (!/^[a-f0-9]{7,40}$/.test(revision))
    throw new Error("Invalid runner revision");
  if (version !== version.trim() || !VERSION.test(version))
    throw new Error("Invalid runner version");
  if (
    dev &&
    !(
      SHA256.test(dev.bootstrapSha256) &&
      RUNNER_ARCHES.every(
        (arch) =>
          dev.archiveSha256[arch] === undefined ||
          SHA256.test(dev.archiveSha256[arch]!)
      )
    )
  )
    throw new Error("Invalid runner digest");
  const https = origin.startsWith("https://");
  if (caPem !== undefined && !(https && PEM.test(caPem)))
    throw new Error("Invalid runner CA");
  const scheme = https ? "https" : "http";
  const cacert = caPem ? ' --cacert "$dir/ca.pem"' : "";
  const build = `Dispatch ${version} (${revision})`;
  const fail = (message: string) =>
    `{ failed ${quote(message.replace(/^error: /, ""))}; }`;
  const connectUrl = caPem
    ? `${origin}/#sha256=${Buffer.from(new X509Certificate(caPem).fingerprint256.replace(/:/g, ""), "hex").toString("base64url")}`
    : undefined;
  const lines = [
    "{",
    `# Installs or updates a Dispatch runner from ${build}.`,
    `# Options: ${command.replace(/ \| sudo bash$/, " | sudo bash -s -- [--user USER | --dedicated-user] [--allow-downgrade] [--clear-unreadable-fence]")}`,
    "dispatch_runner_install() (",
    "  set -eu",
    "  step='Runner setup'",
    `  failed() { printf '%s failed: %s\\n' "$step" "$1" >&2; if [ -f "\${dir:-}/failed-command.log" ]; then cat "$dir/failed-command.log" >&2; fi; echo 'Next: copy the install command from Dispatch → Settings → Runners and try again.' >&2; exit 1; }`,
    `  echo ${quote(`Installing Dispatch runner ${version}`)}`,
    ...(connectUrl
      ? [`  export DISPATCH_RUNNER_CONNECT_URL=${quote(connectUrl)}`]
      : []),
    "  export DISPATCH_RUNNER_INSTALL_ANNOUNCED=1",
    "  verbose=0",
    '  for arg do [ "$arg" != --verbose ] || verbose=1; done',
    `  [ "$(id -u)" = 0 ] || ${fail(`error: Run this as root: ${command}`)}`,
    ...(dev
      ? [
          "  accepted=",
          `  for arg do [ "$arg" != ${DEV_FLAG} ] || accepted=1; done`,
          '  if [ -z "$accepted" ]; then',
          `    retry=${quote(`${command} -s -- ${DEV_FLAG}`)}`,
          "    for arg do",
          "      case $arg in",
          `        '' | *[!A-Za-z0-9_./:=@-]*) retry="$retry '$(printf '%s' "$arg" | sed "s/'/'\\\\\\\\''/g")'" ;;`,
          '        *) retry="$retry $arg" ;;',
          "      esac",
          "    done",
          `    echo ${quote(`error: This controller serves an unverified dev build of ${build}. To install it anyway, run:`)} >&2`,
          `    printf '  %s\\n' "$retry" >&2`,
          "    exit 1",
          "  fi",
        ]
      : []),
    `  [ "$(uname -s)" = Linux ] || ${fail("error: Dispatch runners require Linux.")}`,
    '  case "$(uname -m)" in',
    "    x86_64) arch=x64 ;;",
    "    aarch64|arm64) arch=arm64 ;;",
    `    *) ${fail("error: Dispatch runners require Linux on x64 or arm64.")} ;;`,
    "  esac",
    ...(dev
      ? [
          '  case "$arch" in',
          ...RUNNER_ARCHES.map(
            (arch) =>
              `    ${arch}) digest=${quote(dev.archiveSha256[arch] ?? "")} ;;`
          ),
          "  esac",
          `  [ -n "$digest" ] || ${fail("error: No dev runner payload is available for this architecture. Check the controller logs.")}`,
        ]
      : []),
    `  base=${quote(`${origin}/api/v1/runner-artifacts/${revision}`)}`,
    "  dir=$(mktemp -d)",
    "  trap 'rm -rf -- \"$dir\"' EXIT",
    ...(caPem
      ? [
          `  printf '%s\\n' ${caPem
            .trim()
            .split("\n")
            .map((line) => quote(line))
            .join(" ")} > "$dir/ca.pem"`,
        ]
      : []),
    `  dispatch_curl() { curl -qsSL --proto '=${scheme}' --proto-redir '=${scheme}'${cacert} --connect-timeout "$4" -D "$3" -w '%{http_code}' "$1" -o "$2" < /dev/null 2> "$dir/failed-command.log"; }`,
    RUNNER_DOWNLOAD_RETRY_SH,
    `  dispatch_preparation_failed() { printf 'Run again: %s\\n' "$DISPATCH_RUNNER_INSTALL_COMMAND" >&2; failed "$1"; }`,
    `  retry_command=${quote(command)}`,
    '  if [ "$#" -gt 0 ]; then',
    '    retry_command="$retry_command -s --"',
    "    for arg do",
    `      retry_command="$retry_command '$(printf '%s' "$arg" | sed "s/'/'\\\\\\\\''/g")'"`,
    "    done",
    "  fi",
    '  export DISPATCH_RUNNER_INSTALL_COMMAND="$retry_command"',
    '  fetch() { dispatch_fetch "$base/$1" "$dir/${2:-$1}" "$dir/response-headers"; }',
    `  reason() { sed -n 's/^{"error":"\\([^"\\\\]*\\)".*$/\\1/p' "$dir/${BOOTSTRAP}" 2>/dev/null; }`,
    "  step='Downloading installer'",
    "  echo 'Downloading installer…'",
    `  fetch "install-dispatch-runner-linux-$arch.sh" ${BOOTSTRAP} || { why=$(reason) || why=; if [ -n "$why" ]; then failed "$why"; fi; if [ "$http" = 404 ]; then ${fail(`error: Could not download the release installer for ${build}. The controller must publish attested native runner payloads.`)}; fi; ${fail(`error: Could not download the runner installer for ${build}. Check the controller logs and try again.`)}; }`,
    ...(dev
      ? [
          `  [ "$(sha256sum < "$dir/${BOOTSTRAP}" | cut -c1-64)" = '${dev.bootstrapSha256}' ] || ${fail(
            "error: The downloaded installer does not match this Dispatch build. Copy the command again."
          )}`,
          `  echo ${quote(`warning: Installing an unverified dev build of Dispatch.`)} >&2`,
        ]
      : [
          `  fetch "install-dispatch-runner-linux-$arch.sh.sigstore.json" ${BOOTSTRAP}.sigstore.json || ${fail("error: Could not download installer verification. Copy the install command again.")}`,
          "  step='Verifying installer'",
          "  echo 'Verifying installer…'",
          "  trusted_system_path() {",
          '    target=$(command /usr/bin/readlink -f -- "$1") || return 1',
          "    while :; do",
          "      metadata=$(command /usr/bin/stat -Lc '%u %a' -- \"$target\") || return 1",
          "      owner=${metadata%% *}; mode=${metadata#* }",
          '      [ "$owner" = 0 ] || return 1',
          "      case $mode in ''|*[!0-7]*) return 1 ;; esac",
          '      [ "$((0$mode & 0022))" = 0 ] || return 1',
          '      [ "$target" != / ] || break',
          "      target=${target%/*}; target=${target:-/}",
          "    done",
          "  }",
          "  for candidate in /usr/bin /bin /usr/bin/env /usr/bin/readlink /usr/bin/stat /usr/bin/sed /usr/bin/sort /bin/sh; do",
          "    trusted_system_path \"$candidate\" || { failed 'Missing system-wide gh. Install GitHub CLI from cli.github.com using your Linux package manager.'; }",
          "  done",
          "  gh_bin=",
          "  for candidate in /usr/bin/gh /usr/local/bin/gh /bin/gh; do",
          '    if [ -f "$candidate" ] && [ -x "$candidate" ] && trusted_system_path "$candidate"; then',
          '      gh_bin=$(command /usr/bin/readlink -f -- "$candidate")',
          "      break",
          "    fi",
          "  done",
          "  [ -n \"$gh_bin\" ] || { failed 'Missing system-wide gh. Install GitHub CLI from cli.github.com using your Linux package manager.'; }",
          '  run_gh() { command /usr/bin/env -i HOME=/root PATH=/usr/bin:/bin GH_CONFIG_DIR=/root/.config/gh "$gh_bin" "$@"; }',
          // The shared version rule, the same one the controller runs.
          GH_VERSION_CHECK_SH,
          `  if ! found=$(command /usr/bin/env -i PATH=/usr/bin:/bin HOME=/root /bin/sh -c ${quote(GH_VERSION_CHECK_SH + '\ndispatch_gh_version_ok "$@"')} dispatch-system-version "$gh_bin"); then`,
          `    if [ -n "$found" ]; then failed "GitHub CLI $found on this machine is too old to verify this Dispatch release. Update it to ${MIN_GH_ATTESTATION_VERSION} or newer."; else failed ${quote(`Install GitHub CLI ${MIN_GH_ATTESTATION_VERSION} or newer to verify this Dispatch release.`)}; fi`,
          "    exit 1",
          "  fi",
          `  run_gh attestation verify "$dir/${BOOTSTRAP}" --hostname github.com --bundle "$dir/${BOOTSTRAP}.sigstore.json" --repo selfcontained/dispatch --signer-workflow selfcontained/dispatch/.github/workflows/release.yml < /dev/null > "$dir/verify.log" 2>&1 || { cp "$dir/verify.log" "$dir/failed-command.log"; failed 'Installer verification failed.'; }`,
          '  if [ "$verbose" = 1 ]; then cat "$dir/verify.log" >&2; fi',
          "  echo 'Verified: official Dispatch release'",
        ]),
    `  bash "$dir/${BOOTSTRAP}" install --tag v${version} --source "$base"${cacert}${
      dev ? ' --sha256 "$digest"' : ""
    } "$@" < /dev/null`,
    ")",
    'dispatch_runner_install "$@"',
    "}",
  ];
  return lines.join("\n");
}

/** A script that only reports why this controller cannot install a runner. */
function unavailableScript(message: string) {
  return `#!/bin/sh\necho ${quote(`error: ${message}`)} >&2\nexit 1\n`;
}

type InstallerRunners = {
  /** Prepare the listener for this host; its origin and public-key pin. */
  artifactEndpoint(hostHint?: string): Promise<{ origin: string; pin: string }>;
  listenerOrigin?(host: string | undefined): string;
  /** The live listener's CA and pin, without preparing anything. */
  listenerInstall(): { caPem: string; pin: string } | undefined;
};

function webOrigin(request: FastifyRequest) {
  return `${request.protocol}://${request.headers.host ?? ""}`;
}

export function registerRunnerInstaller(
  app: FastifyInstance,
  deps: {
    runners: InstallerRunners;
    artifacts: Pick<
      RunnerArtifactSource,
      "enabled" | "kind" | "get" | "preparationFailed" | "blocked"
    >;
    build: { revision: string | null; version: string };
    runnerPort?: boolean;
  }
) {
  const { runners, artifacts, build } = deps;

  if (!deps.runnerPort)
    app.get("/api/v1/runners/installer", async (request) => {
      const { revision, version } = build;
      const unavailable = { revision, version, source: null, command: null };
      if (!revision || !artifacts.enabled) return unavailable;
      // The stored check of this machine's gh, or a recent failed
      // verification; never a probe of its own.
      const blocked = artifacts.blocked();
      if (blocked) return { ...unavailable, blocked };
      if (artifacts.preparationFailed()) return unavailable;
      // The runner listener by default: its pinned key authenticates the
      // script. Without one, the web origin serves the same script.
      let endpoint: { origin: string; pin?: string };
      try {
        endpoint = await runners.artifactEndpoint(
          hostHint(request.headers.host)
        );
      } catch (error) {
        if (!(error instanceof RunnerRequestError) || error.status !== 409)
          throw error;
        endpoint = { origin: webOrigin(request) };
      }
      try {
        if (artifacts.preparationFailed()) return unavailable;
        return {
          revision,
          version,
          source: artifacts.kind,
          command: runnerInstallCommand(endpoint),
        };
      } catch {
        return unavailable;
      }
    });

  // Public like the artifacts it fetches. It is generated per request, so it
  // always names this controller's running revision.
  app.get(
    deps.runnerPort ? "/install" : RUNNER_INSTALL_PATH,
    { config: { publicRunnerArtifact: true } },
    async (request, reply) => {
      reply
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .type("text/x-shellscript; charset=utf-8");
      const { revision, version } = build;
      if (!revision || !artifacts.enabled)
        return unavailableScript(
          "This Dispatch build does not serve a runner installer."
        );
      const blocked = artifacts.blocked();
      if (blocked)
        return unavailableScript(describeRunnerDownloadProblem(blocked));

      let origin: string;
      let listener: { caPem: string; pin: string } | undefined;
      if (deps.runnerPort) {
        listener = runners.listenerInstall();
        if (!listener)
          return unavailableScript("The runner listener is not ready.");
        origin = runners.listenerOrigin!(request.headers.host);
      } else {
        origin = webOrigin(request);
      }
      let dev: RunnerInstallScript["dev"];
      if (artifacts.kind === "dev") {
        try {
          const bootstrap = (await artifacts.get()).files.find(
            (file) => file.name === BOOTSTRAP
          );
          if (!bootstrap)
            throw new Error("The dev runner bootstrap is missing");
          const archiveSha256: Partial<Record<RunnerArch, string>> = {};
          await Promise.all(
            RUNNER_ARCHES.map(async (arch) => {
              try {
                const { files } = await artifacts.get(arch);
                const archive = files.find(
                  (file) => file.name === runnerArchiveName(arch)
                );
                if (archive) archiveSha256[arch] = archive.sha256;
              } catch (err) {
                request.log.error(
                  { err, arch },
                  "Could not prepare runner dev payload"
                );
              }
            })
          );
          dev = { bootstrapSha256: bootstrap.sha256, archiveSha256 };
        } catch (err) {
          request.log.error({ err }, "Could not prepare runner dev artifacts");
          return unavailableScript(
            "The runner installer could not be prepared. Check the controller logs."
          );
        }
      }
      try {
        return runnerInstallScript({
          origin,
          revision,
          version,
          caPem: listener?.caPem,
          command: runnerInstallCommand({ origin, pin: listener?.pin }),
          dev,
        });
      } catch (err) {
        request.log.warn({ err }, "Could not compose the runner installer");
        return reply
          .code(400)
          .send(
            unavailableScript(
              "This request cannot be served a runner installer."
            )
          );
      }
    }
  );
}
