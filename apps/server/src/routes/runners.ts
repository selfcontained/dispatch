import { PRESENCE_SESSION_HEADER } from "../presence-tracker.js";
import {
  compareReleaseTags,
  plainReleaseTag,
  betaReleaseTag,
  type RunnerView,
} from "@dispatch/shared";
import { runnerInstallCommand } from "./runner-installer.js";
import { computeRunnerUpdateState } from "./runner-update-state.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  RunnerUpdateIneligible,
  type RunnerUpdateCoordinator,
} from "../runners/host.js";
import {
  RunnerRequestError,
  type RunnerAdministration,
} from "../runners/host.js";

type RunnerRouteDeps = {
  connectRequestExpired?: () => void;
  directory?: Pick<
    import("../runners/host.js").CheckoutDirectory,
    "managementList"
  >;
  runners?: RunnerAdministration;
  updates?: RunnerUpdateCoordinator;
  software?: {
    build: { version: string; revision: string | null };
    artifacts: Pick<
      import("../server/runner-artifacts.js").RunnerArtifactSource,
      "enabled" | "preparationFailed" | "blocked"
    >;
  };
  /** What each runner last reported: engines, plugins, GitHub. */
  snapshots?: Pick<
    import("../runners/host.js").RunnerSnapshots,
    "view" | "forget"
  >;
};

declare module "fastify" {
  interface FastifyContextConfig {
    /**
     * Runner-initiated enrollment create/poll: no Dispatch credentials
     * exist yet, so the route gates itself (code, attempts, rate limit)
     * instead of going through the global auth hook.
     */
    runnerConnectBootstrap?: boolean;
  }
}

export function hostHint(host: string | undefined) {
  if (!host) return undefined;
  try {
    return new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
}

/**
 * The address the operator picked for the command, if they picked one. It
 * widens the listener certificate from a GET, so it counts only with the
 * app's own header, which another site's page cannot send without CORS.
 */
export function chosenAddress(request: {
  query: unknown;
  headers: Record<string, unknown>;
}) {
  const { address } = (request.query ?? {}) as { address?: unknown };
  return typeof address === "string" &&
    request.headers[PRESENCE_SESSION_HEADER] !== undefined
    ? address
    : undefined;
}

/** Bind-only addresses must never be advertised to a remote operator. */
export function runnerApprovalOrigin(host: string, port: number, tls: boolean) {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !bare ||
    ["0.0.0.0", "::", "::1", "localhost"].includes(bare) ||
    /^127\./.test(bare)
  )
    return undefined;
  return `${tls ? "https" : "http"}://${bare.includes(":") ? `[${bare}]` : bare}:${port}`;
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof RunnerUpdateIneligible)
    return reply.code(error.status).send({
      error: error.message,
      code: error.code,
      ...(error.attemptId && { attemptId: error.attemptId }),
    });
  if (error instanceof RunnerRequestError)
    return reply.code(error.status).send({ error: error.message });
  throw error;
}

/** Only a matching reported build proves the runner includes this CLI generation.
 * Unknown and older revisions keep using the stable installed script path. */
export function runnerUninstallCommand(
  reported: { version: string; revision?: string } | undefined,
  controller: { version: string; revision: string | null } | undefined
) {
  return reported?.revision &&
    controller?.revision &&
    reported.revision === controller.revision &&
    reported.version === controller.version
    ? "sudo dispatch runner uninstall"
    : "sudo /opt/dispatch-runner/install-dispatch-runner.sh uninstall";
}

/**
 * Runner enrollment control API. These are ordinary /api routes, so the
 * global auth hook protects them like every other control route.
 */
export async function registerRunnerRoutes(
  app: FastifyInstance,
  deps: RunnerRouteDeps
): Promise<void> {
  registerRunnerConnectBootstrap(app, {
    runners: deps.runners,
    expired: deps.connectRequestExpired,
  });
  for (const base of ["/api/runners", "/api/v1/runners"]) {
    app.get(base, async (request) => {
      const { includeCleared } = request.query as { includeCleared?: string };
      const runners =
        (await (deps.directory?.managementList(includeCleared === "true") ??
          deps.runners?.list(includeCleared === "true"))) ?? [];
      // Read cached artifact readiness once for the whole management response.
      const software = deps.software;
      let command: string | null = null;
      const blocked = software?.artifacts.blocked();
      if (
        runners.some(
          (entry) =>
            (entry as { updateMode?: string }).updateMode !== "with-dispatch" &&
            entry.status !== "revoked"
        ) &&
        software?.build.revision &&
        software.artifacts.enabled &&
        !blocked &&
        !software.artifacts.preparationFailed() &&
        deps.runners
      ) {
        try {
          let endpoint;
          try {
            endpoint = await deps.runners.artifactEndpoint(
              hostHint(request.headers.host)
            );
          } catch (error) {
            if (!(error instanceof RunnerRequestError) || error.status !== 409)
              throw error;
            endpoint = {
              origin: `${request.protocol}://${request.headers.host ?? ""}`,
            };
          }
          command = runnerInstallCommand(endpoint);
        } catch {
          // The optional install hint must never hide the management list.
          command = null;
        }
      }
      return {
        runners: runners.map((entry): RunnerView => {
          const runner = withSnapshot(entry);
          const capabilities =
            "capabilities" in entry
              ? (entry.capabilities as import("@dispatch/shared").RunnerView["capabilities"])
              : {
                  revoke: entry.status !== "revoked",
                  rename: entry.status !== "revoked",
                  ideOpen: false,
                  repositoryPicker: false,
                };
          const mode =
            (entry as { updateMode?: "self" | "with-dispatch" }).updateMode ??
            "self";
          const coordinatorView =
            mode !== "with-dispatch" && runner.status !== "revoked"
              ? deps.updates?.view(
                  runner.id,
                  runner.status === "offline" ? runner.health : undefined
                )
              : undefined;
          const update =
            mode === "with-dispatch"
              ? { mode }
              : {
                  ...coordinatorView,
                  mode,
                  ...(software &&
                    runner.health &&
                    runner.status !== "revoked" && {
                      software: softwareView(
                        runner.health,
                        software.build,
                        command,
                        blocked
                      ),
                    }),
                };
          const { updateState, updateDetail } = computeRunnerUpdateState({
            status: runner.status,
            updateMode: mode,
            updateRequired:
              "updateRequired" in runner
                ? Boolean(runner.updateRequired)
                : false,
            connectionRefusal: runner.connectionRefusal,
            health: runner.health,
            update: coordinatorView,
            pendingAttemptId: deps.runners?.selfUpdate?.(runner.id)?.advert
              .pendingAttemptId,
            targetVersion: software?.build.version,
            softwareBlocked: Boolean(
              blocked || software?.artifacts.preparationFailed()
            ),
          });
          return {
            id: runner.id,
            name: runner.name,
            status: runner.status,
            updateState,
            ...(updateDetail && { updateDetail }),
            ...(runner.connectionRefusal && {
              connectionRefusal: runner.connectionRefusal,
            }),
            isDefault: Boolean("isDefault" in entry && entry.isDefault),
            builtIn: Boolean("builtIn" in entry && entry.builtIn),
            capabilities,
            engineManagement: runner.engineManagement,
            engineCapabilities: runner.engineCapabilities ?? false,
            githubManagement: runner.githubManagement,
            repositoryPicker: capabilities.repositoryPicker,
            automaticUpdates: runner.automaticUpdates ?? false,
            actions: [
              ...(capabilities.rename ? ["rename" as const] : []),
              ...(capabilities.revoke ? ["revoke" as const] : []),
            ],
            update,
            engines: runner.engines ?? null,
            ...(runner.health && { health: runner.health }),
            ...(runner.healthReceivedAt && {
              healthReceivedAt: runner.healthReceivedAt,
            }),
            ...("lastKnown" in runner && { lastKnown: runner.lastKnown }),
          };
        }),
      };
    });

    /**
     * Every runner, Local included, carries what it last reported, so screens
     * render runner details from this list instead of asking the runner.
     * Pushed inventories are written to the snapshot, so it is never older
     * than the runner's own; a failed launch may have corrected it since.
     */
    function withSnapshot<T extends { id: string; status?: string }>(
      runner: T & { engines?: unknown }
    ): T & { lastKnown?: RunnerView["lastKnown"] } {
      if (runner.status === "revoked" || runner.status === "pending")
        return runner;
      const view = deps.snapshots?.view(runner.id);
      if (!view) return runner;
      const { engines, ...lastKnown } = view;
      return {
        ...runner,
        ...(engines !== undefined && { engines }),
        lastKnown: lastKnown as RunnerView["lastKnown"],
      };
    }

    app.patch(`${base}/:id`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const { name } = (request.body ?? {}) as { name?: unknown };
      if (!deps.runners)
        return reply.code(404).send({ error: "Runner not found." });
      try {
        await deps.runners.rename(id, name);
        return { id, name };
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.patch(`${base}/:id/update-policy`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const { automatic } = (request.body ?? {}) as { automatic?: unknown };
      if (typeof automatic !== "boolean")
        return reply
          .code(400)
          .send({ error: "The automatic setting must be a boolean." });
      if (!deps.updates)
        return reply.code(404).send({ error: "Runner not found." });
      try {
        await deps.updates.setAutomatic(id, automatic);
        return { automatic };
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.post(`${base}/:id/update`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const { action, attemptId } = (request.body ?? {}) as {
        action?: unknown;
        attemptId?: unknown;
      };
      if (action === "cancel") {
        if (typeof attemptId !== "string")
          return reply
            .code(400)
            .send({ error: "The drain attempt ID is required." });
        if (!deps.updates)
          return reply.code(404).send({ error: "Runner not found." });
        try {
          return reply
            .code(202)
            .send(await deps.updates.cancelDrain(id, attemptId));
        } catch (error) {
          return fail(reply, error);
        }
      }
      if (action === "force") {
        if (attemptId !== undefined && typeof attemptId !== "string")
          return reply
            .code(400)
            .send({ error: "The update attempt ID must be a string." });
        if (!deps.updates)
          return reply.code(404).send({ error: "Runner not found." });
        try {
          return reply
            .code(202)
            .send(
              await deps.updates.forceUpdate(id, attemptId, { hold: true })
            );
        } catch (error) {
          return fail(reply, error);
        }
      }
      if (action !== "update" && action !== "retry")
        return reply.code(400).send({
          error: 'The action must be "update", "retry", "force", or "cancel".',
        });
      if (!deps.updates)
        return reply.code(404).send({ error: "Runner not found." });
      try {
        // Answered once accepted. A build still being readied shows as
        // `preparing`, and the offer follows when it is ready.
        return reply
          .code(202)
          .send(await deps.updates.request(id, action, { hold: true }));
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.post(`${base}/revoked/clear`, async (request, reply) => {
      const { ids } = (request.body ?? {}) as { ids?: unknown };
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
        return reply.code(400).send({ error: "Runner IDs are required." });
      return { cleared: (await deps.runners?.clearRevoked(ids)) ?? 0 };
    });

    app.post(base, async (request, reply) => {
      if (!deps.runners)
        return reply
          .code(409)
          .send({ error: "Runner enrollment is disabled." });
      const body = (request.body ?? {}) as { name?: unknown };
      try {
        return reply
          .code(201)
          .send(
            await deps.runners.createRegistration(
              body.name,
              hostHint(request.headers.host)
            )
          );
      } catch (error) {
        return fail(reply, error);
      }
    });

    // Renew or re-key: a new one-time pairing command for the same id.
    app.post(`${base}/:id/pair`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!deps.runners)
        return reply.code(404).send({ error: "Runner not found." });
      try {
        return reply
          .code(201)
          .send(
            await deps.runners.reissueRegistration(
              id,
              hostHint(request.headers.host)
            )
          );
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.delete(`${base}/:id`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!deps.runners)
        return reply.code(404).send({ error: "Runner not found." });
      try {
        const runner = (await deps.runners.list()).find(
          (entry) => entry.id === id
        );
        const uninstallCommand = runnerUninstallCommand(
          runner?.health,
          deps.software?.build
        );
        await deps.runners.revoke(id);
        // A revoked runner shows no details; its snapshot goes with it.
        await deps.snapshots?.forget([id]);
        return { ok: true, uninstallCommand };
      } catch (error) {
        return fail(reply, error);
      }
    });

    // Runner-initiated ("connect") enrollment. The create and poll routes
    // carry no Dispatch credentials — the runner has none yet — so they
    // are exempted from the global auth hook by `runnerConnectBootstrap`
    // (see server.ts) and rate-limited instead. Approve and deny are
    // ordinary authenticated control routes, like every route above.
    // The authenticated operator's copy of the invocation to run on a
    // runner — always reachable even when the ordinary API is loopback or
    // plain HTTP, since it targets the runner listener's own pinned CA.
    app.get(`${base}/connect-command`, async (request, reply) => {
      if (!deps.runners)
        return reply
          .code(409)
          .send({ error: "Runner enrollment is disabled." });
      try {
        return await deps.runners.connectCommand(
          hostHint(request.headers.host),
          chosenAddress(request)
        );
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.get(`${base}/addresses`, async (request, reply) => {
      if (!deps.runners)
        return reply
          .code(409)
          .send({ error: "Runner enrollment is disabled." });
      try {
        return await deps.runners.addresses(hostHint(request.headers.host));
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.get(`${base}/connect`, async () => ({
      requests: (await deps.runners?.listConnectRequests()) ?? [],
      serverTime: Date.now(),
    }));

    app.post(`${base}/connect/:id/approve`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!deps.runners)
        return reply.code(404).send({ error: "Connect request not found." });
      const body = (request.body ?? {}) as {
        code?: unknown;
        name?: unknown;
      };
      try {
        const approved = await deps.runners.approveConnectRequest(
          id,
          body.code,
          body.name,
          hostHint(request.headers.host)
        );
        return reply.code(201).send(approved);
      } catch (error) {
        return fail(reply, error);
      }
    });

    app.delete(`${base}/connect/:id`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!deps.runners)
        return reply.code(404).send({ error: "Connect request not found." });
      try {
        await deps.runners.denyConnectRequest(id);
        return { ok: true };
      } catch (error) {
        return fail(reply, error);
      }
    });
  }
}

/** Controller build status, including runners without self-update support. */
export function softwareView(
  health: { version: string; revision?: string },
  build: { version: string; revision: string | null },
  command: string | null,
  blocked?: NonNullable<
    NonNullable<RunnerView["update"]>["software"]
  >["blocked"]
): NonNullable<NonNullable<RunnerView["update"]>["software"]> {
  const reported = health.version.replace(/^v/, "");
  const revisions = [
    health.revision?.toLowerCase() ?? "",
    build.revision?.toLowerCase() ?? "",
  ].sort((a, b) => a.length - b.length);
  const sameBuild =
    build.version === reported &&
    revisions[0]!.length >= 7 &&
    revisions[1]!.startsWith(revisions[0]!);
  const comparable = [build.version, reported].every(
    (version) =>
      plainReleaseTag.test(`v${version}`) || betaReleaseTag.test(`v${version}`)
  );
  const updateAvailable =
    comparable &&
    (compareReleaseTags(`v${build.version}`, `v${reported}`) > 0 ||
      (build.version === reported &&
        Boolean(build.revision && health.revision) &&
        !sameBuild));
  return {
    version: build.version,
    upToDate: sameBuild,
    updateAvailable,
    command,
    ...(blocked && { blocked }),
  };
}

export function registerRunnerConnectBootstrap(
  app: FastifyInstance,
  deps: {
    created?: () => void;
    expired?: () => void;
    /** Set on the runner listener, whose Host header the runner can keep. */
    runnerPort?: boolean;
    runners?: Pick<
      NonNullable<RunnerRouteDeps["runners"]>,
      "createConnectRequest" | "pollConnectRequest"
    >;
  }
) {
  const expiries = new Set<ReturnType<typeof setTimeout>>();
  app.addHook("onClose", async () => {
    for (const timer of expiries) clearTimeout(timer);
  });
  for (const base of ["/api/runners", "/api/v1/runners"]) {
    app.post(
      `${base}/connect`,
      {
        config: {
          runnerConnectBootstrap: true,
          rateLimit: { max: 20, timeWindow: "1 minute" },
        },
      },
      async (request, reply) => {
        if (!deps.runners)
          return reply
            .code(409)
            .send({ error: "Runner enrollment is disabled." });
        const body = (request.body ?? {}) as { publicKey?: unknown };
        try {
          const created = await deps.runners.createConnectRequest(
            body.publicKey
          );
          deps.created?.();
          const expiry = setTimeout(
            () => {
              expiries.delete(expiry);
              deps.expired?.();
            },
            Math.max(0, Date.parse(created.expiresAt) - Date.now()) + 1
          );
          expiry.unref();
          expiries.add(expiry);

          return reply.code(201).send(created);
        } catch (error) {
          return fail(reply, error);
        }
      }
    );

    app.get(
      `${base}/connect/:id`,
      {
        config: {
          runnerConnectBootstrap: true,
          rateLimit: { max: 60, timeWindow: "1 minute" },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        if (!deps.runners)
          return reply
            .code(409)
            .send({ error: "Runner enrollment is disabled." });
        try {
          return await deps.runners.pollConnectRequest(
            id,
            deps.runnerPort ? hostHint(request.headers.host) : undefined
          );
        } catch (error) {
          return fail(reply, error);
        }
      }
    );
  }
}
