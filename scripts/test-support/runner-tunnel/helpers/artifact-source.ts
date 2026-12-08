import { createHash } from "node:crypto";
import { chmod, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRunnerArtifactSource } from "../../../../apps/server/src/server/runner-artifacts.js";
import type { RunnerUpdateManifest } from "../../../../packages/runner-protocol/src/update-format.js";

/** Verified-source fixture beneath the real route/file-opening layer. */
export async function artifactSource(
  directory: string,
  build: { revision: string; version: string; compiled: boolean }
) {
  const bytes = Buffer.from("runner proof payload\n");
  const file = join(directory, "artifact");
  await writeFile(file, bytes, { mode: 0o600 });
  await chmod(file, 0o600);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const payload = { path: file, stat: await stat(file), sha256 };
  const manifest: RunnerUpdateManifest = {
    version: build.version,
    os: "linux",
    arch: "x64",
    sha256,
  };
  const archive = {
    ...payload,
    name: "dispatch-runner-linux-x64.tar.gz" as const,
  };
  const source = createRunnerArtifactSource(build);
  return {
    sha256,
    source: {
      ...source,
      enabled: true,
      kind: "release" as const,
      get: async () => ({
        source: "release" as const,
        files: [
          { ...payload, name: "install-dispatch-runner.sh" as const },
          archive,
        ],
      }),
      getUpdate: async () => ({
        manifest,
        archive,
        envelope: {
          path: file,
          stat: payload.stat,
          bytes: Buffer.from(JSON.stringify(manifest)),
        },
        executable: { ...payload, name: "dispatch-runner" as const },
      }),
    },
  };
}
