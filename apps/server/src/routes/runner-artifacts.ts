import { Readable } from "node:stream";
import {
  runnerPreparation,
  RunnerPreparing,
  type PreparationClock,
} from "../server/runner-preparation.js";
import { RUNNER_PREPARATION_RETRY_MESSAGE } from "../runners/host.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  resolveRunnerUpdatePath,
  RUNNER_UPDATE_PREFIX,
} from "@dispatch/runner-protocol/update-format";
import {
  createRunnerArtifactSource,
  describeRunnerArtifacts,
  openRunnerArtifact,
  resolveRunnerArtifact,
  RunnerPayloadUnavailable,
} from "../server/runner-artifacts.js";
import {
  createRunnerDownloadVerifier,
  RunnerDownloadsUnverifiable,
} from "../server/runner-download-verifier.js";

declare module "fastify" {
  interface FastifyContextConfig {
    publicRunnerArtifact?: boolean;
  }
}

const PREFIX = RUNNER_UPDATE_PREFIX;
const REVISION = /^[a-f0-9]{7,40}$/;

async function streamArtifact(
  reply: FastifyReply,
  artifact: Parameters<typeof openRunnerArtifact>[0] & { sha256: string },
  name: string,
  method: string
) {
  const handle = await openRunnerArtifact(artifact);
  reply
    .type(
      name.endsWith(".json")
        ? "application/json"
        : name.endsWith(".gz")
          ? "application/gzip"
          : "application/octet-stream"
    )
    .header("Content-Disposition", `attachment; filename="${name}"`)
    .header("Content-Length", artifact.stat.size)
    .header(
      "Repr-Digest",
      `sha-256=:${Buffer.from(artifact.sha256, "hex").toString("base64")}:`
    )
    .header("X-Content-Type-Options", "nosniff");
  if (method === "HEAD") {
    await handle.close();
    // Fastify's automatic HEAD hook preserves a stream's declared length.
    return reply.send(Readable.from([]));
  }
  // Fastify destroys this file stream on response close, which closes the
  // handle. There is no intermediate gzip stream to detach on abort.
  return reply.send(handle.createReadStream());
}

export function registerRunnerArtifacts(
  app: FastifyInstance,
  build: { revision: string | null; version: string; compiled: boolean },
  now?: () => number,
  sharedSource?: ReturnType<typeof createRunnerArtifactSource>,
  clock?: PreparationClock
) {
  const { revision, version } = build;
  const source =
    sharedSource ??
    createRunnerArtifactSource(
      {
        ...build,
        revision: revision ?? "",
      },
      now,
      createRunnerDownloadVerifier({ log: app.log })
    );
  if (!sharedSource)
    app.addHook("onClose", async () => source.stopDownloadChecks());
  const prepare = runnerPreparation(source, clock);
  app.get<{ Params: { revision: string; file: string } }>(
    `${PREFIX}/:revision/:file`,
    { config: { publicRunnerArtifact: true } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { revision: requested, file: name } = request.params;
      const artifactRoute = resolveRunnerArtifact(name);
      if (
        !REVISION.test(requested) ||
        !artifactRoute ||
        request.url.split("?")[0] !== `${PREFIX}/${requested}/${name}`
      )
        return reply.code(404).send({ error: "Invalid runner artifact path." });
      if (!revision || requested !== revision)
        return reply.code(404).send({
          error:
            "Runner artifacts are available only for this controller's running revision.",
        });
      if (!source.enabled)
        return reply.code(404).send({
          error: "Runner artifacts are disabled for this build.",
        });

      try {
        const { arch, asset } = artifactRoute;
        const artifacts = await prepare(
          `archive:${arch ?? "bootstrap"}`,
          () => source.get(arch),
          () =>
            request.log.warn(
              "Runner download is still preparing; returning retry response"
            )
        );
        if (!asset)
          return describeRunnerArtifacts(revision, version, artifacts, arch);
        const artifact = artifacts.files.find((file) => file.name === asset);
        if (!artifact)
          return reply
            .code(404)
            .send({ error: "Runner artifact is unavailable for this build." });
        return await streamArtifact(reply, artifact, name, request.method);
      } catch (err) {
        if (err instanceof RunnerPreparing) return err.respond(reply);
        if (err instanceof RunnerPayloadUnavailable)
          return reply.code(404).send({ error: err.message });
        if (err instanceof RunnerDownloadsUnverifiable) {
          if (err.problem.reason === "verification_failed")
            request.log.error(
              { err: err.cause ?? err },
              "Could not fetch or verify runner artifacts"
            );
          return reply.code(503).send({
            error: err.message,
            code: err.code,
            reason: err.problem.reason,
          });
        }
        request.log.error({ err }, "Could not prepare runner artifacts");
        return reply.code(503).header("Retry-After", "60").send({
          error: RUNNER_PREPARATION_RETRY_MESSAGE,
        });
      }
    }
  );
  const serveUpdate = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    const update = resolveRunnerUpdatePath(request.url);
    if (
      !update ||
      (update.revision !== undefined && update.revision !== revision) ||
      update.version !== version
    )
      return reply.code(404).send({
        error: "Invalid runner update path for this controller build.",
      });

    try {
      const { artifacts, compressed } = await prepare(
        `update:${update.arch}:${update.file}`,
        async () => {
          const artifacts = await source.getUpdate(update.arch);
          const compressed =
            update.file === "dispatch-runner.gz"
              ? await source.getCompressedUpdate(artifacts)
              : undefined;
          return { artifacts, compressed };
        },
        () =>
          request.log.warn(
            "Runner download is still preparing; returning retry response"
          )
      );
      const { manifest, envelope, executable } = artifacts;
      if (manifest.sha256 !== update.sha256)
        return reply
          .code(404)
          .send({ error: "Runner update digest is unavailable." });
      if (update.file === "manifest.json") {
        return reply
          .type("application/json")
          .header("Content-Length", envelope.bytes.length)
          .header("X-Content-Type-Options", "nosniff")
          .send(envelope.bytes);
      }
      return await streamArtifact(
        reply,
        update.file === "dispatch-runner.gz" ? compressed! : executable,
        update.file,
        request.method
      );
    } catch (err) {
      if (err instanceof RunnerPreparing) return err.respond(reply);
      if (err instanceof RunnerPayloadUnavailable)
        return reply.code(404).send({ error: err.message });
      if (err instanceof RunnerDownloadsUnverifiable) {
        if (err.problem.reason === "verification_failed")
          request.log.error(
            { err: err.cause ?? err },
            "Could not fetch or verify the runner update"
          );
        return reply.code(503).send({
          error: err.message,
          code: err.code,
          reason: err.problem.reason,
        });
      }
      request.log.error({ err }, "Could not prepare runner update");
      return reply.code(503).header("Retry-After", "60").send({
        error: RUNNER_PREPARATION_RETRY_MESSAGE,
      });
    }
  };
  const route = { config: { publicRunnerArtifact: true } };
  app.get(
    `${PREFIX}/:revision/update/:version/linux/:arch/:sha256/:file`,
    route,
    serveUpdate
  );
  app.get(
    `${PREFIX}/update/:version/linux/:arch/:sha256/:file`,
    route,
    serveUpdate
  );
  return source;
}
