import {
  compiledRunnerDevKey,
  verifyRunnerUpdateEnvelope,
} from "./update-trust.js";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { constants, createWriteStream, lstatSync, type Stats } from "node:fs";
import { lstat, mkdtemp, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  productionRunnerUpdateKeys,
  RUNNER_UPDATE_DEV_KEY_ID,
} from "@dispatch/runner-protocol/update-format";
import {
  runnerExecutableMember,
  runnerManifestName,
  RUNNER_ARCHES,
  RUNNER_UPDATE_MANIFEST_LIMIT,
  type RunnerArch,
} from "@dispatch/runner-protocol/update-format";
import {
  cachedTarballPath,
  downloadReleaseCompanion,
} from "../release-tarball-cache.js";
import { packageVersionTag } from "../release-store.js";
import { resolveConfiguredPath } from "../shared/lib/resolve-tilde.js";
import { runCommand } from "../shared/lib/run-command.js";
import { hashRegular } from "../update-recovery/files.js";
import {
  extractTarMember,
  verifyReleaseTarballDigest,
  verifyRunnerArchive,
  verifyRunnerReleaseAttestation,
} from "./release-artifact.js";
import { fetchReleaseMetadata, getGitHubRepo } from "./release-helpers.js";

import { readRunnerDevPublicKey } from "./runner-dev-key.js";
import {
  createRunnerDownloadVerifier,
  RunnerDownloadsUnverifiable,
  type RunnerDownloadProblem,
  type RunnerDownloadVerifier,
} from "./runner-download-verifier.js";

const BOOTSTRAP = "install-dispatch-runner.sh";
const BOOTSTRAP_BUNDLE = "install-dispatch-runner.sh.sigstore.json";
const RELEASE_REPO = "selfcontained/dispatch";
export { RUNNER_ARCHES };
export type { RunnerArch };
export const runnerArchiveName = (arch: RunnerArch) =>
  `dispatch-runner-linux-${arch}.tar.gz` as const;
export const runnerDescriptorName = (arch: RunnerArch) =>
  `descriptor-linux-${arch}.json` as const;
const archiveBundleName = (arch: RunnerArch) =>
  `${runnerArchiveName(arch)}.sigstore.json` as const;
export class RunnerPayloadUnavailable extends Error {}
const RUNNER_ARTIFACT_FILES = [
  BOOTSTRAP,
  BOOTSTRAP_BUNDLE,
  ...RUNNER_ARCHES.flatMap((arch) => [
    runnerArchiveName(arch),
    archiveBundleName(arch),
  ]),
] as const;
type RunnerArtifactName = (typeof RUNNER_ARTIFACT_FILES)[number];

function runnerBootstrapName(arch: RunnerArch) {
  return `install-dispatch-runner-linux-${arch}.sh` as const;
}

function publicArtifactName(name: RunnerArtifactName, arch: RunnerArch) {
  if (name === BOOTSTRAP) return runnerBootstrapName(arch);
  if (name === BOOTSTRAP_BUNDLE)
    return `${runnerBootstrapName(arch)}.sigstore.json` as const;
  return name;
}

const routes = new Map<
  string,
  { arch: RunnerArch; asset?: RunnerArtifactName }
>();
for (const arch of RUNNER_ARCHES) {
  routes.set(runnerDescriptorName(arch), { arch });
  for (const asset of [
    BOOTSTRAP,
    BOOTSTRAP_BUNDLE,
    runnerArchiveName(arch),
    archiveBundleName(arch),
  ] as const)
    routes.set(publicArtifactName(asset, arch), { arch, asset });
}

export function resolveRunnerArtifact(name: string) {
  return routes.get(name);
}

type ArtifactFile<Name extends string = RunnerArtifactName> = {
  name: Name;
  path: string;
  stat: Stats;
  sha256: string;
};

type ArtifactSet = {
  source: "release" | "dev";
  files: ArtifactFile[];
};

function unchanged(before: Stats, after: Stats) {
  return (
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

async function regularFile(file: string): Promise<Stats | null> {
  const stat = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (stat && (!stat.isFile() || stat.size === 0))
    throw new Error(`Expected a nonempty, regular runner artifact: ${file}`);
  return stat;
}

export async function openRunnerArtifact(
  file: Pick<ArtifactFile, "path" | "stat">
) {
  const handle = await open(
    file.path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    if (!unchanged(file.stat, await handle.stat()))
      throw new Error("Runner artifact changed after verification");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

const PREPARATION_RETRY_MS = 60_000;
type PreparationFailure = { error: unknown; retryAt: number; inputs?: string };

/** Both HTTP listeners share the same configured source, regardless of startup order. */
export function createRunnerArtifactSourceProvider(
  ...args: Parameters<typeof createRunnerArtifactSource>
) {
  let source: RunnerArtifactSource | undefined;
  return () => (source ??= createRunnerArtifactSource(...args));
}

export function createRunnerArtifactSource(
  build: { revision: string; version: string; compiled: boolean },
  now: () => number = Date.now,
  verifier: RunnerDownloadVerifier = createRunnerDownloadVerifier()
) {
  const { revision, version, compiled } = build;
  const devDir = process.env.DISPATCH_RUNNER_ARTIFACT_DEV_DIR?.trim();
  const trustedRoot =
    !compiled || compiledRunnerDevKey()
      ? process.env.DISPATCH_RUNNER_ARTIFACT_TRUST_ROOT?.trim()
      : undefined;
  const tag = packageVersionTag(version);
  const source = devDir ? "dev" : "release";
  const directory = devDir
    ? resolveConfiguredPath(devDir)
    : path.join(path.dirname(cachedTarballPath(tag ?? "")), `runner-${tag}`);
  const states = new Map<
    RunnerArch | undefined,
    {
      loaded?: Promise<ArtifactSet>;
      inputs?: string;
      failure?: PreparationFailure;
    }
  >();
  const updateStates = new Map<
    RunnerArch,
    {
      loaded?: Promise<RunnerUpdateArtifactSet>;
      evicting?: Promise<void>;
      inputs?: string;
      failure?: PreparationFailure;
    }
  >();
  const filePath = (
    name: RunnerArtifactName | ReturnType<typeof runnerManifestName>
  ) => path.join(directory, name);

  /**
   * A dev directory is republished in place, so what was found in it, a
   * failure too, lasts only as long as those files. A release's never change.
   */
  function devInputs(arch?: RunnerArch) {
    if (source !== "dev") return undefined;
    const names = arch
      ? [BOOTSTRAP, runnerArchiveName(arch), runnerManifestName(arch)]
      : [BOOTSTRAP];
    return names
      .map((name) => {
        try {
          const stat = lstatSync(path.join(directory, name));
          return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        } catch {
          return "missing";
        }
      })
      .join();
  }

  function stillFailed(
    failure: PreparationFailure | undefined,
    arch?: RunnerArch
  ) {
    return (
      failure !== undefined &&
      now() < failure.retryAt &&
      failure.inputs === devInputs(arch)
    );
  }

  /** Drop what was loaded from files that have since been republished. */
  function followInputs(
    state: { loaded?: unknown; inputs?: string },
    arch?: RunnerArch
  ) {
    const inputs = devInputs(arch);
    if (state.inputs !== inputs) state.loaded = undefined;
    state.inputs = inputs;
  }

  async function check<T>(
    names: (RunnerArtifactName | ReturnType<typeof runnerManifestName>)[],
    verify: () => Promise<T>
  ) {
    try {
      return await verify();
    } catch (error) {
      if (
        source === "release" &&
        (await lstat(directory).catch(() => undefined))?.isDirectory()
      ) {
        await Promise.allSettled(
          names.map((name) =>
            rm(filePath(name), { force: true, recursive: true })
          )
        );
      }
      throw error;
    }
  }

  async function load(arch?: RunnerArch): Promise<ArtifactSet> {
    const name = arch ? runnerArchiveName(arch) : BOOTSTRAP;
    const bundle = arch ? archiveBundleName(arch) : BOOTSTRAP_BUNDLE;
    const names: RunnerArtifactName[] =
      source === "release" ? [name, bundle] : [name];
    let expected: string | undefined;
    if (source === "release") {
      if (!tag) throw new Error("The running build has no release tag");
      if ((await getGitHubRepo()) !== RELEASE_REPO)
        throw new Error("Runner releases are signed by selfcontained/dispatch");
      await requireVerifiable();
      const stat = await lstat(directory).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        }
      );
      if (stat && !stat.isDirectory()) {
        await rm(directory, { force: true });
        throw new Error(
          "Expected a regular runner release companion directory"
        );
      }
      const missing: RunnerArtifactName[] = [];
      for (const asset of names) {
        if (!(await check([asset], () => regularFile(filePath(asset)))))
          missing.push(asset);
      }
      if (missing.length) {
        const release = await fetchReleaseMetadata(tag, true);
        const assets = release?.tag === tag ? release.assets : undefined;
        if (
          !names.every((asset) => assets?.some((entry) => entry.name === asset))
        )
          throw new RunnerPayloadUnavailable(
            `Dispatch release ${tag} does not publish an attested ${arch ? `Linux ${arch} runner payload` : "runner installer"}. Upgrade the controller to a release with native runner payloads.`
          );
        const digest = assets?.find((entry) => entry.name === name)?.digest;
        if (arch && !/^sha256:[a-f0-9]{64}$/.test(digest ?? ""))
          throw new Error(`Release ${tag} has no published digest for ${name}`);
        expected = digest?.slice(7);
        const downloads = await Promise.allSettled(
          missing.map((asset) =>
            downloadReleaseCompanion({
              tag,
              repo: RELEASE_REPO,
              name: asset,
              destination: filePath(asset),
            })
          )
        );
        for (const download of downloads)
          if (download.status === "rejected") throw download.reason;
      }
    }

    const files = await Promise.all(
      names.map((asset) =>
        check([asset], async () => {
          const file = filePath(asset);
          const stat = await regularFile(file);
          if (!stat) throw new Error(`Missing runner artifact: ${asset}`);
          return {
            name: asset,
            path: file,
            stat,
            sha256: await hashRegular(file),
          };
        })
      )
    );
    const [artifact] = files;
    if (source === "release") {
      if (arch && expected)
        await check([name], async () =>
          verifyReleaseTarballDigest(artifact!.sha256, expected)
        );
      await check(names, async () => {
        try {
          await verifyRunnerReleaseAttestation({
            file: filePath(name),
            bundle: filePath(bundle),
            repo: RELEASE_REPO,
            trustedRoot: trustedRoot
              ? resolveConfiguredPath(trustedRoot)
              : undefined,
            runCommand,
          });
        } catch (error) {
          // A gh removed or downgraded since the last check says so here;
          // with a capable gh this is a failed verification, never "update gh".
          const recheck = await verifier.check();
          if (recheck && !recheck.verifiable)
            throw new RunnerDownloadsUnverifiable(recheck);
          throw new RunnerDownloadsUnverifiable(
            { reason: "verification_failed" },
            { cause: error }
          );
        }
      });
    }
    if (arch) {
      const bootstrap = await get();
      await check([name], () =>
        verifyRunnerArchive({
          archive: filePath(name),
          version,
          revision,
          platform: `linux/${arch}`,
          runCommand,
          bootstrapSha256: bootstrap.files[0]!.sha256,
        })
      );
      files.push(...bootstrap.files);
    }
    return { source, files };
  }

  /**
   * Refuse before downloading what this machine could not verify. A stored
   * "missing" or "too old" is rechecked first, so a fixed gh counts at once.
   */
  async function requireVerifiable() {
    const state = await verifier.forAttempt();
    if (state && !state.verifiable)
      throw new RunnerDownloadsUnverifiable(state);
  }

  /** Release downloads that this machine's `gh` cannot verify, if so. */
  function unverifiable() {
    const state = source === "release" ? verifier.current() : undefined;
    return state && !state.verifiable ? state : undefined;
  }

  /** In release mode, every other preparation failure is a failed verification. */
  function asDownloadFailure(error: unknown) {
    if (
      source !== "release" ||
      error instanceof RunnerPayloadUnavailable ||
      error instanceof RunnerDownloadsUnverifiable
    )
      return error;
    return new RunnerDownloadsUnverifiable(
      { reason: "verification_failed" },
      { cause: error }
    );
  }

  /**
   * What stops the install command now: this machine's gh, from the stored
   * check, or any payload that recently failed verification.
   */
  function blocked(): RunnerDownloadProblem | undefined {
    const gh = unverifiable();
    if (gh) return gh;
    for (const [arch, state] of states) {
      const failure = state.failure;
      if (
        stillFailed(failure, arch) &&
        failure!.error instanceof RunnerDownloadsUnverifiable
      )
        return failure!.error.problem;
    }
  }

  // Non-verification preparation failures only gate the shared bootstrap.
  // Held verification failures for every architecture are covered by blocked().
  function preparationFailed() {
    return stillFailed(states.get(undefined)?.failure);
  }

  async function get(arch?: RunnerArch) {
    let state = states.get(arch);
    if (!state) {
      state = {};
      states.set(arch, state);
    }
    if (stillFailed(state.failure, arch)) throw state.failure!.error;
    followInputs(state, arch);
    const pending = (state.loaded ??= load(arch));
    try {
      const artifacts = await pending;
      for (const file of artifacts.files) {
        await check([file.name], async () => {
          const stat = await regularFile(file.path);
          if (!stat || !unchanged(file.stat, stat))
            throw new Error("Runner artifact changed after verification");
        });
      }
      return artifacts;
    } catch (caught) {
      const error = asDownloadFailure(caught);
      if (state.loaded === pending) {
        // A missing or old gh is rechecked on the next attempt instead.
        if (
          !(
            error instanceof RunnerDownloadsUnverifiable &&
            error.problem.reason !== "verification_failed"
          )
        )
          state.failure = {
            error,
            retryAt: now() + PREPARATION_RETRY_MS,
            inputs: state.inputs,
          };
        state.loaded = undefined;
      }
      throw error;
    }
  }

  const updateEnabled =
    source === "dev"
      ? !compiled || Boolean(compiledRunnerDevKey())
      : Boolean(compiled && tag);

  async function loadUpdate(
    arch: RunnerArch,
    archive: ArtifactFile
  ): Promise<RunnerUpdateArtifactSet> {
    const name = runnerManifestName(arch);
    const envelopePath = path.join(directory, name);
    const { manifest, envelope } = await check([name], async () => {
      if (source === "release" && tag && !(await regularFile(envelopePath))) {
        const release = await fetchReleaseMetadata(tag, true);
        if (
          release?.tag !== tag ||
          !release.assets?.some((asset) => asset.name === name)
        )
          throw new RunnerPayloadUnavailable(
            `Dispatch release ${tag} does not publish ${name}`
          );
        await downloadReleaseCompanion({
          tag,
          repo: RELEASE_REPO,
          name,
          destination: envelopePath,
        });
      }
      const stat = await regularFile(envelopePath);
      if (!stat)
        throw new RunnerPayloadUnavailable(
          `Missing runner update asset: ${name}`
        );
      if (stat.size > RUNNER_UPDATE_MANIFEST_LIMIT)
        throw new Error("Runner update envelope exceeds the size limit");
      const handle = await openRunnerArtifact({
        path: envelopePath,
        stat,
      });
      let bytes: Buffer;
      try {
        bytes = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read({ buffer: bytes });
        if (bytesRead !== stat.size || !unchanged(stat, await handle.stat()))
          throw new Error("Runner update envelope changed while reading");
        bytes = bytes.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
      const keys =
        source === "release"
          ? productionRunnerUpdateKeys
          : new Map([
              [
                RUNNER_UPDATE_DEV_KEY_ID,
                compiledRunnerDevKey() ?? (await readRunnerDevPublicKey()),
              ],
            ]);
      const manifest = verifyRunnerUpdateEnvelope(
        JSON.parse(bytes.toString("utf8")),
        keys
      );
      if (manifest.version !== version || manifest.arch !== arch)
        throw new Error(
          "Runner update manifest is for a different version or platform"
        );
      return { manifest, envelope: { path: envelopePath, stat, bytes } };
    });

    const staging = await mkdtemp(path.join(directory, ".runner-update-"));
    try {
      const candidate = path.join(staging, "dispatch-runner");
      await extractTarMember(
        archive.path,
        runnerExecutableMember(version, arch),
        candidate
      );
      // Recheck the archive identity after extracting the member by pathname.
      await get(arch);
      if ((await hashRegular(candidate)) !== manifest.sha256)
        throw new Error(
          "Runner executable does not match its signed update digest"
        );
      const executablePath = path.join(
        directory,
        `runner-${revision}-${arch}-${manifest.sha256}`
      );
      const candidateStat = await lstat(candidate);
      await rename(candidate, executablePath);
      const executableStat = await regularFile(executablePath);
      if (
        !executableStat ||
        executableStat.dev !== candidateStat.dev ||
        executableStat.ino !== candidateStat.ino
      )
        throw new Error("Verified runner executable was replaced");
      return {
        manifest,
        archive,
        envelope,
        executable: {
          name: "dispatch-runner",
          path: executablePath,
          stat: executableStat,
          sha256: manifest.sha256,
        },
      };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function compressUpdate(executable: ArtifactFile<"dispatch-runner">) {
    const staging = await mkdtemp(path.join(directory, ".runner-gzip-"));
    try {
      const candidate = path.join(staging, "dispatch-runner.gz");
      const handle = await openRunnerArtifact(executable);
      try {
        await pipeline(
          handle.createReadStream(),
          createGzip(),
          createWriteStream(candidate, { flags: "wx", mode: 0o600 })
        );
      } finally {
        await handle.close();
      }
      const sha256 = await hashRegular(candidate);
      const stat = await lstat(candidate);
      const destination = executable.path + ".gz";
      await rename(candidate, destination);
      // A rename can change ctime. Record the published identity.
      const published = await regularFile(destination);
      if (
        !published ||
        published.dev !== stat.dev ||
        published.ino !== stat.ino
      )
        throw new Error("Compressed runner executable was replaced");
      return { path: destination, stat: published, sha256 };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function getCompressedUpdate(artifacts: RunnerUpdateArtifactSet) {
    const pending = (artifacts.compressed ??= compressUpdate(
      artifacts.executable
    ));
    try {
      const compressed = await pending;
      const stat = await regularFile(compressed.path);
      if (!stat || !unchanged(stat, compressed.stat))
        throw new Error(
          "Compressed runner executable changed after verification"
        );
      return compressed;
    } catch (error) {
      if (artifacts.compressed === pending) artifacts.compressed = undefined;
      throw error;
    }
  }

  async function getUpdate(arch: RunnerArch) {
    if (!updateEnabled)
      throw new RunnerPayloadUnavailable(
        "Runner updates are disabled for this build."
      );
    let state = updateStates.get(arch);
    if (!state) {
      state = {};
      updateStates.set(arch, state);
    }
    await state.evicting;
    if (stillFailed(state.failure, arch)) throw state.failure!.error;
    followInputs(state, arch);
    // Revalidate the underlying archive even when an update is already loaded.
    const pending = (state.loaded ??= get(arch).then(({ files }) =>
      loadUpdate(arch, files[0]!)
    ));
    let artifacts: RunnerUpdateArtifactSet | undefined;
    try {
      artifacts = await pending;
      const { files } = await get(arch);
      if (artifacts.archive !== files[0])
        throw new Error("Runner archive changed after update verification");
      for (const file of [artifacts.envelope, artifacts.executable]) {
        const stat = await regularFile(file.path);
        if (!stat || !unchanged(file.stat, stat))
          throw new Error("Runner update artifact changed after verification");
      }
      return artifacts;
    } catch (error) {
      if (state.loaded === pending) {
        state.loaded = undefined;
        state.failure = {
          error,
          retryAt: now() + PREPARATION_RETRY_MS,
          inputs: state.inputs,
        };
        const stale = artifacts;
        if (stale) {
          state.evicting = (async () => {
            await stale.compressed?.catch(() => {});
            await Promise.allSettled(
              [stale.executable.path, stale.executable.path + ".gz"].map(
                (file) => rm(file, { force: true })
              )
            );
          })();
          await state.evicting;
          state.evicting = undefined;
        }
      }
      throw error;
    }
  }

  return {
    enabled: Boolean(devDir || (compiled && tag)),
    kind: source,
    updateEnabled,
    updateUnavailable: (arch: RunnerArch) =>
      (source === "release" && productionRunnerUpdateKeys.size === 0) ||
      unverifiable() !== undefined ||
      stillFailed(updateStates.get(arch)?.failure, arch),
    /** Set while this machine's `gh` cannot verify release downloads. */
    unverifiable,
    blocked,
    downloadsUnverifiable: () => unverifiable() !== undefined,
    async recheckDownloads() {
      if (unverifiable()) await verifier.check();
    },
    /** gh capability only; held payload failures are reported by blocked(). */
    downloadCheck: () =>
      source === "release" && compiled && tag ? verifier.current() : undefined,
    /** Check `gh` now and on a timer, so screens can read the answer. */
    startDownloadChecks() {
      if (source === "release" && Boolean(compiled && tag)) verifier.start();
    },
    stopDownloadChecks: () => verifier.stop(),
    preparationFailed,
    get,
    getUpdate,
    getCompressedUpdate,
    /** The verified build with its compressed copy, ready for any runner. */
    async prepareUpdate(arch: RunnerArch) {
      const artifacts = await getUpdate(arch);
      await getCompressedUpdate(artifacts);
      return artifacts;
    },
  };
}

type RunnerUpdateArtifactSet = {
  archive: ArtifactFile;
  manifest: ReturnType<typeof verifyRunnerUpdateEnvelope>;
  envelope: { path: string; stat: Stats; bytes: Buffer };
  executable: ArtifactFile<"dispatch-runner">;
  compressed?: Promise<Omit<ArtifactFile<string>, "name">>;
};

export type RunnerArtifactSource = ReturnType<
  typeof createRunnerArtifactSource
>;

export function describeRunnerArtifacts(
  revision: string,
  version: string,
  artifacts: ArtifactSet,
  arch: RunnerArch
) {
  return {
    revision,
    version,
    platforms: [`linux/${arch}`],
    source: artifacts.source,
    verified: artifacts.source === "release",
    files: Object.fromEntries(
      artifacts.files.map(({ name, stat, sha256 }) => [
        publicArtifactName(name, arch),
        { size: stat.size, sha256 },
      ])
    ),
  };
}
