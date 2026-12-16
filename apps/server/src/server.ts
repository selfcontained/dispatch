import { createRunnerSignInReports } from "./runners/host.js";
import { runnerSessionReferences } from "./runners/session-references.js";
import { readSessionBindingRows } from "./agents/session-bindings.js";
import { runnerHttpsListener } from "./runners/https-listener.js";
import { readHistoryProjects } from "./routes/activity/history-routes.js";
import {
  readEngineInventory,
  executeEngineOperation,
} from "./routes/engine-management.js";
import {
  sameRunner,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import {
  engineScopeKey,
  type EngineScope,
} from "@dispatch/runner-protocol/engine-management";
import { launchPersonaScope } from "./personas/persona-scope.js";
import { localLaunchSettings } from "./agents/acp/launch-env.js";
import { runnerIdForPlacement, defaultRunnerId } from "./runners/host.js";
import {
  refreshRunnerHealth,
  runnerDirectory,
  defaultEngineScope,
  loadRunnerDirectory,
} from "./runners/host.js";
import { createRunnerLifecycle } from "./runners/host.js";
import { engineScopeForRunner } from "./runners/host.js";
import { embeddedBuild } from "./agents/build-identity.js";
import { CheckoutObservers } from "./agents/checkout-observers.js";
import { readAgentStats } from "./agents/checkout-runner.js";
import { discoverSlackLinkOrigins } from "./notifications/slack-link-origins.js";
import { QuestionAlerts } from "./notifications/question-alerts.js";
import { notifyForm } from "./notifications/notify-form.js";
import { SlackAnswers } from "./notifications/slack-answers.js";
import { SlackThreadReplies } from "./notifications/slack-thread-replies.js";
import { SteeringDecisions } from "./chat/steering-decisions.js";
import { RoutingSettings } from "./chat/routing-settings.js";
import { LeadSurfacer } from "./chat/lead-surfacing.js";
import { RoutingShadow, RoutingShadowStore } from "./chat/routing-shadow.js";
import { registerRoutingShadowRoutes } from "./routes/routing-shadow.js";
import { createRunnerPullRequestReader } from "./agents/pull-request-reader.js";
import { PullRequestRefresher } from "./agents/pull-request-refresher.js";
import { MergeRiskAssessor } from "./agents/merge-risk/assessor.js";
import {
  registerPortfolioBoundary,
  registerPortfolioRoutes,
} from "./routes/portfolio.js";
import { installRequestLifecycle } from "./server/request-lifecycle.js";
import { CodexAutoResetService } from "./agents/codex-auto-reset.js";
import { createRunnerUsage } from "./agents/codex-reset.js";
import { TaskWatchNotifier } from "./tasks/watch-notifier.js";
import { UsageWatchService } from "./agents/usage-watches.js";
import { registerHumanTerminalRoutes } from "./routes/human-terminals.js";
import { registerPreviewRoutes } from "./routes/previews.js";
import { PreviewStore } from "./previews/store.js";
import { PreviewSessionAuth } from "./previews/session-auth.js";
import { PreviewProxyManager } from "./previews/proxy-manager.js";
import { PreviewService } from "./previews/service.js";
import {
  localDatabasePort,
  previewAllowedHostnames,
  previewListenHosts,
} from "./previews/network.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { ScheduledMessageService } from "./scheduled-messages/service.js";
import { registerScheduledMessageRoutes } from "./routes/scheduled-messages.js";
import { agentForClient } from "./server/agent-client-view.js";
import path from "node:path";
import { SecretFiles } from "./chat/secret-files.js";
import { startSecretExpiry } from "./chat/secret-expiry.js";
import {
  listenAdditionalHosts,
  additionalListenerAddresses,
} from "./multi-listener.js";
import { watchLocalTls } from "./local-tls.js";
import { registerLocalTrustRoutes } from "./routes/local-trust.js";
import { mkdir, unlink, writeFile } from "node:fs/promises";

import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyRequest } from "fastify";
import {
  httpLoggingOptions,
  registerHttpLogging,
} from "./server/http-logging.js";

import { AgentManager } from "./agents/manager.js";
import type { AgentRecord } from "./agents/manager.js";
import { agentTaskProject, runnerTaskRootReader } from "./tasks/agent-scope.js";
import {
  validateSession,
  getOrCreateAuthToken,
  getOrCreateCookieSecret,
  sessionCookieName,
  LoginLinkStore,
  shouldAcceptApiBearerToken,
  validateAgentMcpToken,
  validateJobMcpToken,
} from "./auth.js";
import { defaultSecretsRoot, loadConfig } from "./config.js";
import { registerBrowserOriginProtection } from "./browser-origin.js";
import { createPool, createServiceResourcesProbePool } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { loadLearnedAgentModels } from "./agents/engine-models.js";
import { loadModelAvailability } from "./agents/model-availability.js";
import { getSetting } from "./db/settings.js";
import { detectFileType } from "./files/file-type.js";
import { fileMetadataFromBuffer } from "./files/metadata.js";
import { runCommand } from "./shared/lib/run-command.js";
import {
  MAX_ENCODED_FILE_NAME_LENGTH,
  resolveFilesDir,
  sanitizeUploadedFileName,
  timestampedFileName,
} from "./shared/files.js";
import { readReleaseStore, writeReleaseStore } from "./release-store.js";
import { promoteHealthyReleaseCandidate } from "./release-candidate-store.js";
import {
  ensureCachedTarball,
  pruneCacheExcept,
  unlinkCachedTarball,
} from "./release-tarball-cache.js";
import { SlackNotifier } from "./notifications/slack.js";
import { randomUUID } from "node:crypto";
import { JobNotifier } from "./notifications/job-notifier.js";
import { FocusTracker } from "./focus-tracker.js";
import { PresenceTracker, toastRecipients } from "./presence-tracker.js";
import { registerPresenceActivity } from "./server/presence-activity.js";
import { getEnabledAgentTypes } from "./agent-type-settings.js";
import { JobService } from "./jobs/service.js";
import { TemplateService } from "./templates/service.js";
import { ReleaseLogStreamProcessor } from "./release-log-stream.js";
import {
  buildRevision,
  gitSha,
  packageVersion,
  staticFiles as embeddedStaticFiles,
} from "./generated/runtime-assets.js";
import { BrainStore } from "./brain/store.js";
import { registerActivityRoutes } from "./routes/activity/index.js";
import { loadCodeownersFromFiles } from "./personas/codeowners.js";
import { createMergeRiskGitHubSource } from "./agents/merge-risk/github-source.js";
import { RiskExplanations } from "./agents/merge-risk/explanations.js";
import { registerAgentRoutes } from "./routes/agents/index.js";
import { registerBrainRoutes } from "./routes/brain.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { TaskService } from "./tasks/service.js";
import { registerBrowserExtensionRoutes } from "./routes/browser-extension.js";
import { MAX_STARTUP_FILE_COUNT } from "./routes/agent-startup.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerJobRoutes } from "./routes/jobs.js";
import { registerTemplateRoutes } from "./routes/templates.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerStreamRoutes } from "./routes/streams.js";
import { StreamService, type TaskStreamRoot } from "./chat/service.js";
import { createManagedRunnerDirectory } from "./runners/host.js";
import {
  fileRunnerHoldStore,
  RunnerUpdateHolds,
  createRunnerUpdateHolds,
} from "./runners/host.js";
import { agentMcpUpcall } from "./routes/agent-mcp-upcall.js";
import { type McpRouteDeps } from "./routes/mcp.js";
import { backfillProjectRepositories } from "./projects/repository-backfill.js";
import { ProjectStore } from "./projects/store.js";
import { registerPersonaRoutes } from "./routes/personas.js";
import { registerPersonalityRoutes } from "./routes/personalities.js";
import { registerQuickPhraseRoutes } from "./routes/quick-phrases.js";
import {
  registerRunnerGitHub,
  RunnerGitHubAccounts,
} from "./routes/runner-github.js";
import { registerRunnerInstaller } from "./routes/runner-installer.js";
import { registerRunnerArtifacts } from "./routes/runner-artifacts.js";
import {
  fileRunnerUpdateStore,
  RunnerUpdateCoordinator,
  createRunnerUpdateCoordinator,
} from "./runners/host.js";
import { createRunnerArtifactSourceProvider } from "./server/runner-artifacts.js";
import { createRunnerDownloadVerifier } from "./server/runner-download-verifier.js";
import { registerRunnerRepositorySearch } from "./routes/runner-repositories.js";
import {
  registerRunnerRoutes,
  runnerApprovalOrigin,
} from "./routes/runners.js";
import { registerReleaseRoutes } from "./routes/release.js";
import { registerMacAppRoutes } from "./routes/mac-app.js";
import {
  MacAppUpdateBridge,
  macAppUpdateProgressPath,
} from "./mac-app-update-bridge.js";
import { isMacAppManaged } from "./update-owner.js";
import { createAutoCheckRuntime } from "./release-auto-check.js";
import { registerStaticRoutes } from "./routes/static.js";
import { registerLaunchTargetRoutes } from "./routes/launch-targets.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerEngineLoginRoutes } from "./routes/engine-login.js";
import { registerEngineManagementRoutes } from "./routes/engine-management.js";
import { engineUpdatePort } from "./agents/engine-update-operations.js";
import {
  EngineUpdateOperations,
  engineActionEventFromOperation,
  engineOperationStore,
  observeModelUpdates,
} from "./agents/engine-update-operations.js";
import { EngineManager, createEngineManager } from "./runners/host.js";
import {
  onStoredModelCatalogRead,
  onModelCatalogValidation,
  readStoredModelCatalog,
} from "./shared/agent-models.js";
import { runnerModelCatalogs } from "./agents/runner-model-catalogs.js";
import { ModelCatalogRefresh } from "./agents/model-catalog-refresh.js";
import { placementForRunner } from "./runners/host.js";
import {
  RunnerSnapshots,
  createRunnerSnapshots,
  runnerReports,
  snapshotRunnerId,
} from "./runners/host.js";
import { CLI_AGENT_TYPES, type AgentType } from "./shared/agent-types.js";
import { registerPluginRoutes, runnerPluginChecker } from "./routes/plugin.js";
import { registerResourceRoutes } from "./routes/resources.js";
import {
  dateTruncTz,
  parseActivityQuery,
  timeRangeClause,
} from "./server/activity-query.js";
import { escapeLike } from "./shared/lib/escape-like.js";
import { createAgentLifecycleRuntime } from "./server/agent-lifecycle-runtime.js";
import { startRetentionSweep } from "./agents/retention.js";
import { createPromptInjector } from "./server/agent-prompts.js";
import { createAuthRuntime } from "./server/auth-runtime.js";
import { handleAgentError } from "./server/http-helpers.js";
import { createReleaseRuntime } from "./server/release-runtime.js";
import { createMcpHandlers } from "./server/mcp-handlers.js";
import { createNotificationRuntime } from "./server/notification-runtime.js";
import {
  createStaticThemeRuntime,
  type IconColor,
  VALID_ICON_COLORS,
} from "./server/static-theme.js";
import { UiEventBroker } from "./server/ui-events.js";
import { DiffStatsRefresher } from "./agents/diff-stats-refresher.js";
import { SubsystemTracker } from "./observability/subsystem-tracker.js";
import {
  ServiceResources,
  type HttpRequestToken,
} from "./observability/service-resources.js";
import { readServiceResourcesCollectionEnabled } from "./observability/service-resources-settings.js";
import { resolveConfiguredPath } from "./shared/lib/resolve-tilde.js";
import { statePath } from "./state-dir.js";
import {
  createUpdateRecoveryRuntime,
  protectedLinuxUpdate,
} from "./server/update-recovery-runtime.js";
import { registerUpdateRecoveryRoutes } from "./routes/update-recovery.js";

const config = loadConfig();
const app = Fastify({
  routerOptions: { maxParamLength: MAX_ENCODED_FILE_NAME_LENGTH },
  ...httpLoggingOptions(),
  // Browser SSE requests stay active until we close them. The default only
  // closes idle connections, so app.close() can otherwise block an update.
  forceCloseConnections: true,
  ...(config.tls && { https: { cert: config.tls.cert, key: config.tls.key } }),
});
installRequestLifecycle(app, {
  started: (request) => {
    resourceRequestStarts.set(request, serviceResources.requestStarted());
  },
  finished: (request, statusCode) => {
    recoveryMaintenance.requestFinished(request);
    const token = resourceRequestStarts.get(request);
    if (!token) return;
    serviceResources.requestFinished(token, statusCode);
    resourceRequestStarts.delete(request);
  },
});
registerHttpLogging(app);
const pool = createPool(config);
/** What each runner last reported; the UI's read source for runner details. */
const runnerSnapshots = createRunnerSnapshots(pool, app.log);
const serviceResourcesProbePool = createServiceResourcesProbePool(config);
const routingSettings = new RoutingSettings(pool);
const steeringDecisions = new SteeringDecisions(pool, routingSettings);
const approvalHost = config.listenHosts?.[0] ?? config.host;
const getRunnerUpdateArtifacts = createRunnerArtifactSourceProvider(
  {
    revision: gitSha ?? "",
    version: packageVersion,
    compiled: import.meta.url.startsWith("file:///$bunfs/root/"),
  },
  undefined,
  createRunnerDownloadVerifier({
    log: app.log,
    changed: () => uiEventBroker.publish({ type: "runners.changed" }),
  })
);
const { directory: appRunners, management: runnerManagement } =
  createManagedRunnerDirectory(
    {
      pool,
      authorityKeyDirectory: statePath("tls", "runner"),
      sessionReferences: runnerSessionReferences(pool),
      listenerFactory: runnerHttpsListener({
        changed: () => uiEventBroker.publish({ type: "runners.changed" }),
        build: {
          revision: gitSha,
          version: packageVersion,
          compiled: import.meta.url.startsWith("file:///$bunfs/root/"),
        },
        artifacts: getRunnerUpdateArtifacts,
      }),
      approvalOrigin: runnerApprovalOrigin(
        approvalHost,
        config.port,
        Boolean(config.tls)
      ),
      logger: app.log,
    },
    {
      child: () => runnerLifecycle.connection(),
      snapshots: runnerSnapshots,
      // A preview on the built-in runner may never reach this controller.
      internalPorts: () => dispatchInternalPorts(),
    }
  );
/** Managed previews: lazily bound proxy listeners over the runner tunnel. */
const previewStore = new PreviewStore(pool);
let previewProxy: PreviewProxyManager | null = null;
let previewService: PreviewService | null = null;
function dispatchInternalPorts(): number[] {
  const ports = [config.port];
  const runnerPort = runnerManagement?.listenerPort();
  if (runnerPort) ports.push(runnerPort);
  if (process.env.DISPATCH_RUNNER_PORT)
    ports.push(Number(process.env.DISPATCH_RUNNER_PORT));
  const databasePort = localDatabasePort(config.databaseUrl);
  if (databasePort) ports.push(databasePort);
  ports.push(...(previewProxy?.activePorts() ?? []));
  return ports.filter((port) => Number.isInteger(port) && port > 0);
}
// Revoking a runner closes the previews on it.
if (runnerManagement) {
  const revoke = runnerManagement.revoke;
  runnerManagement.revoke = async (id: string) => {
    await revoke(id);
    await previewService
      ?.closeForRunner(id)
      .catch((err: unknown) =>
        app.log.warn({ err, runnerId: id }, "could not close runner previews")
      );
  };
}
// Runner update holds: nothing is held until an update coordinator begins one.
const runnerHolds = runnerManagement
  ? createRunnerUpdateHolds({
      store: fileRunnerHoldStore(
        process.env.DISPATCH_RUNNER_HOLDS_PATH ??
          statePath("runner-update", "holds.json"),
        app.log
      ),
      logger: app.log,
    })
  : undefined;
const agentManager = new AgentManager(pool, app.log, config, {
  runners: appRunners,
  holds: runnerHolds,
  classifySteering: steeringDecisions.classify,
});
const runnerUpdates =
  runnerManagement && runnerHolds
    ? createRunnerUpdateCoordinator({
        service: runnerManagement,
        holds: runnerHolds,
        agents: agentManager,
        store: (() => {
          const store = fileRunnerUpdateStore(
            process.env.DISPATCH_RUNNER_UPDATES_PATH ??
              statePath("runner-update", "attempts.json"),
            app.log
          );
          return {
            read: () => store.read(),
            write: async (records: Parameters<typeof store.write>[0]) => {
              await store.write(records);
              publishRunnersChanged();
            },
          };
        })(),
        artifacts: getRunnerUpdateArtifacts,
        build: { version: packageVersion, revision: buildRevision },
        logger: app.log,
        changed: () => publishRunnersChanged(),
      })
    : undefined;
const focusTracker = new FocusTracker();
const presenceTracker = new PresenceTracker();
const slackNotifier = new SlackNotifier(pool, app.log);
const slackAnswers = new SlackAnswers(
  pool,
  slackNotifier.app,
  () => streamService,
  async (agentId) => (await agentManager.getAgent(agentId))?.name ?? null,
  // A photo sent in a Slack thread becomes the agent's file, like an upload.
  async (agentId, name, bytes) => {
    const agent = await agentManager.getAgent(agentId);
    if (!agent) throw new Error("Agent not found.");
    const buffer = Buffer.from(bytes);
    const fileName = sanitizeUploadedFileName(path.basename(name));
    const type = detectFileType(buffer, fileName);
    if (!type.ok || type.media !== "image") throw new Error("Not an image.");
    const dir = resolveFilesDir(agent.id, agent.filesDir, config.filesRoot);
    await mkdir(dir, { recursive: true });
    // Slack names pasted images alike ("image.png"); never overwrite one.
    let stored = "";
    for (let n = 0; ; n++) {
      stored = timestampedFileName(fileName, new Date(), n ? `-${n}` : "");
      try {
        await writeFile(path.join(dir, stored), buffer, { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n >= 20)
          throw error;
      }
    }
    try {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO files (agent_id, file_name, source, size_bytes, description, metadata, mime_type)
         VALUES ($1, $2, 'user', $3, $4, $5, $6) RETURNING id`,
        [
          agent.id,
          stored,
          buffer.length,
          "Sent from Slack",
          fileMetadataFromBuffer(buffer),
          type.mimeType,
        ]
      );
      return rows[0]!.id;
    } catch (error) {
      // Not recorded: don't leave the file behind.
      await unlink(path.join(dir, stored)).catch(() => {});
      throw error;
    }
  }
);
slackNotifier.setNotifySent((sent, agentId) =>
  slackAnswers.recordNotify(sent, agentId)
);
const slackThreadReplies: SlackThreadReplies = new SlackThreadReplies(
  pool,
  slackNotifier.app,
  slackAnswers,
  async (agentId) => (await agentManager.getAgent(agentId))?.name ?? null,
  (agentId) => streamService.currentTurn(agentId)
);
slackNotifier.setThreadReply((agent, input) =>
  slackThreadReplies.reply(agent, input)
);
slackNotifier.setTurnPost(
  async (agentId) =>
    (await slackThreadReplies.turnThread(agentId))?.target.postId ?? null
);
const questionAlerts = new QuestionAlerts(
  pool,
  (alert) => slackAnswers.postAsk(alert),
  async () => (await slackNotifier.app.settings()).binding,
  {
    now: Date.now,
    awaySince: () => presenceTracker.awaySince(),
    isViewing: (agentId) => presenceTracker.isViewing(agentId),
    timing: () => slackNotifier.alertTiming(),
  }
);
slackNotifier.setFormNotify((agent, input) =>
  notifyForm(
    {
      pool,
      post: (agentId, post, opts) => streamService.post(agentId, post, opts),
      alerts: questionAlerts,
      threads: slackThreadReplies,
    },
    agent,
    input
  )
);
slackNotifier.setFocusCheck((agentId) => focusTracker.isFocused(agentId));
const uiEventBroker = new UiEventBroker();
const publishRunnersChanged = () =>
  uiEventBroker.publish({ type: "runners.changed" });
const stopRunnerSnapshots = uiEventBroker.watchRunnerSnapshots(runnerSnapshots);
const stopRunnerUpdateStatusEvents = runnerManagement?.onUpdateStatus(() =>
  publishRunnersChanged()
);
app.addHook("onClose", async () => {
  stopRunnerSnapshots();
  stopRunnerUpdateStatusEvents?.();
});
// Enrollment, naming and policy changes do not necessarily write a snapshot.
app.addHook("onResponse", async (request, reply) => {
  if (
    reply.statusCode < 400 &&
    ["POST", "PATCH", "DELETE"].includes(request.method) &&
    /^\/api\/(?:v1\/)?runners(?:\/|$)/.test(request.url)
  )
    publishRunnersChanged();
});
agentManager.onAttentionHistoryChanged(() =>
  uiEventBroker.publish({ type: "attention.history_changed" })
);
agentManager.onArchiveCleanupChanged((agentId) =>
  uiEventBroker.publish({ type: "archive_cleanup.changed", agentId })
);
slackNotifier.setPresence({
  isPresent: () => presenceTracker.isPresent(),
  isViewing: (agentId) => presenceTracker.isViewing(agentId),
  showInApp: (agent, notice) =>
    uiEventBroker.publishToSessions(
      {
        type: "attention.toast",
        toastId: randomUUID(),
        agentId: agent.id,
        agentName: agent.name || agent.id.slice(0, 8),
        kind: "notice",
        message: notice.title
          ? `${notice.title}: ${notice.message}`
          : notice.message,
        target: null,
      },
      toastRecipients(presenceTracker.activeSessions(), agent.id)
    ),
});
const reconciliationTracker = new SubsystemTracker({
  id: "agent-reconciliation",
  label: "Agent reconciliation",
  description:
    "Checks running agent sessions and corrects stale lifecycle state.",
  expectedCadenceMs: 30_000,
});
const gitRefreshTracker = new SubsystemTracker({
  id: "git-diff-refreshes",
  label: "Git diff refreshes",
  description:
    "Computes cached diff statistics when agent activity requests a refresh.",
});
const updateCheckTracker = new SubsystemTracker({
  id: "update-checker",
  label: "Update checker",
  description: "Checks the configured release channel for Dispatch updates.",
  expectedCadenceMs: 6 * 60 * 60 * 1000,
});
/** The runner that reads GitHub for an agent: its enrolled runner, else local. */
const githubRunnerFor = (runnerId: string | null) =>
  appRunners.for(placementForRunner(runnerId ?? defaultRunnerId()));
const mergeRiskGitHub = createMergeRiskGitHubSource(githubRunnerFor);
const mergeRiskAssessor = new MergeRiskAssessor({
  pool,
  github: mergeRiskGitHub,
  owners: async (id, runnerId) => {
    const agent = await agentManager.getAgent(id);
    if (
      !agent ||
      !sameRunner(
        agent.placement,
        placementForRunner(runnerId ?? defaultRunnerId())
      )
    )
      return null;
    const runner = runnerDirectory(
      agentManager.checkoutReadRunners(),
      agent
    ).for(agent.placement);
    const target = { session: sessionFromWire(id), checkout: "owned" as const };
    return loadCodeownersFromFiles({
      access: (path) => runner.call("checkout.access", { target, path }),
      read: async (path) =>
        (
          await runner.call("checkout.read", {
            target,
            path,
            mode: "native",
            encoding: "utf8",
            maxBytes: null,
          })
        )?.data ?? "",
    });
  },
  settings: routingSettings,
  warn: (error) => app.log.warn({ err: error }, "Merge-risk assessment failed"),
});
/** Each runner's GitHub account; an account change drops its PR data. */
const githubAccounts = new RunnerGitHubAccounts(runnerSnapshots, (id) =>
  pullRequests.invalidateRunner(id)
);
const pullRequests = new PullRequestRefresher({
  pool,
  observations: {
    get: (id) => runnerSnapshots.get(id, "pull-requests"),
    set: (id, values) => runnerSnapshots.set(id, "pull-requests", values),
  },
  listAgents: async () =>
    (await agentManager.listAgents()).map((agent) => ({
      id: agent.id,
      runnerId: runnerIdForPlacement(agent.placement) ?? null,
    })),
  read: createRunnerPullRequestReader(githubRunnerFor),
  publish: (event) => uiEventBroker.publish(event),
  assess: (url, value, owners, onProgress, runnerId) =>
    mergeRiskAssessor.assess(url, value, owners, onProgress, runnerId),
  notify: async (id, previous, current, commit) => {
    await streamService.pullRequestTransition(id, previous, current, commit);
  },
  notifyRisk: async (id, previous, current, commit) => {
    await streamService.pullRequestRiskChanged(id, previous, current, commit);
  },
  notifyChecks: async (id, previous, current, commit) => {
    await streamService.pullRequestChecksChanged(id, previous, current, commit);
  },
  warn: (error) => app.log.warn({ err: error }, "PR status refresh failed"),
});
runnerManagement?.onConnectionChange((id) => {
  publishRunnersChanged();
  const runner = runnerDirectory(agentManager.checkoutReadRunners()).for(
    placementForRunner(id)
  );
  app.log.info(
    {
      runnerId: id,
      sessionEvents: runner.describe().capabilities.sessionEvents,
    },
    "runner connection changed"
  );
  pullRequests.invalidateRunner(id, false);
  if (runnerManagement.connectionEpoch(id) !== undefined) {
    agentManager.retryStopsOnReconnect();
    agentManager.retryArchiveCleanupsOnReconnect(id);
  }
});
const diffStatsRefresher = new DiffStatsRefresher({
  getAgent: (id) => agentManager.getAgent(id),
  comparisonBase: (id, agent) =>
    agentManager.comparisonBase({ ...agent, id }, "changes"),
  computeAgentStats: (id, agent, base) =>
    readAgentStats(id, agent, agentManager.checkoutReadRunners(), base),
  publishEvent: (event) => uiEventBroker.publish(event),
  logger: app.log,
  tracker: gitRefreshTracker,
});
const checkoutObservers = new CheckoutObservers(
  () => agentManager.checkoutReadRunners(),
  (id) => {
    uiEventBroker.publish({ type: "agent.checkout_changed", agentId: id });
    void diffStatsRefresher.signal(id);
  }
);
agentManager.attachDiffStatsRefresher(diffStatsRefresher);
const loginLinkStore = new LoginLinkStore();
const jobService = new JobService(pool, agentManager, app.log, config);
const templateService = new TemplateService(pool, agentManager, app.log);
const jobNotifier = new JobNotifier(slackNotifier.app, app.log);
const AGENT_STATUS_RECONCILE_INTERVAL_MS = 30_000;
let stopRetentionSweep: (() => void) | null = null;
let stopSecretExpiry: (() => void) | null = null;

const ICON_COLOR_KEY = "icon_color";
const staticTheme = createStaticThemeRuntime(embeddedStaticFiles);

function projectAgentForClient<T extends AgentRecord>(agent: T): T {
  return agentForClient(
    agent,
    appRunners.for(agent.placement).describe().capabilities.ideOpen ?? false
  );
}

const serverDir = resolveConfiguredPath(
  process.env.DISPATCH_SERVER_DIR ?? statePath("server")
);
const releaseRuntime = createReleaseRuntime({
  serverDir,
  runCommand,
  readReleaseStore: () => readReleaseStore(),
  writeReleaseStore: (record) => writeReleaseStore(record),
  ensureCachedTarball,
  pruneCacheExcept,
  unlinkCachedTarball,
  createReleaseLogStreamProcessor: (sinks, onLine) =>
    new ReleaseLogStreamProcessor(sinks, onLine),
  // Linux updates always go through the independent recovery helper, which
  // fences this process over HTTP, stops the service and owns the commit.
  ...(process.platform === "linux"
    ? {
        applyProtectedUpdate: protectedLinuxUpdate,
      }
    : {}),
});
const autoCheckRuntime = createAutoCheckRuntime({
  pool,
  computeDeps: {
    pool,
    compareSemver: releaseRuntime.compareSemver,
    fetchGitHubReleases: releaseRuntime.fetchGitHubReleases,
    getAppVersionInfo: async () => {
      const info = await releaseRuntime.getAppVersionInfo();
      return { version: info.version };
    },
    fetchLatestReleaseMetadata: releaseRuntime.fetchLatestReleaseMetadata,
  },
  isApplyInProgress: releaseRuntime.hasActiveUpdateJob,
  broadcast: (snapshot) => {
    uiEventBroker.publish({
      type: "release.cached_info_changed",
      snapshot,
    });
  },
  logger: app.log,
  tracker: updateCheckTracker,
});

const agentLifecycleRuntime = createAgentLifecycleRuntime({
  agentManager,
  appLog: app.log,
  reconcileIntervalMs: AGENT_STATUS_RECONCILE_INTERVAL_MS,
  projectAgentForClient,
  publishUiEvent: (event) => uiEventBroker.publish(event),
  reconciliationTracker,
  onAgentsArchived: async (agentIds) => {
    pullRequests.signal();
    await previewService
      ?.closeForAgents(agentIds)
      .catch((err: unknown) =>
        app.log.warn({ err, agentIds }, "could not close archived previews")
      );
    for (const agentId of agentIds) {
      // Children archived with their parent never pass beginArchive.
      await streamService
        .deleteAgentSecrets(agentId)
        .catch((err: unknown) =>
          app.log.warn({ err, agentId }, "could not delete agent secrets")
        );
      const run = await jobService.getLatestRunForAgent(agentId);
      if (run?.continuationPending) {
        await jobService.launchPendingContinuation(run.id);
      }
    }
  },
});
const serviceResources = new ServiceResources({
  pool,
  probePool: serviceResourcesProbePool,
  artifactProbePool: createServiceResourcesProbePool(config),
  artifactRoots: [config.filesRoot, config.agentStateRoot],
  sampleAgentSessions: () => agentManager.sampleAgentSessions(),
  getWorkloads: () => {
    const jobMetrics = jobService.getRuntimeMetrics();
    const gitMetrics = diffStatsRefresher.getMetrics();
    const uiMetrics = uiEventBroker.getMetrics();
    return {
      runningAgents: 0,
      sseClients: uiMetrics.clients,
      scheduledJobs: jobMetrics.scheduledJobs,
      jobMonitors: jobMetrics.activeMonitors,
      gitRefreshesInFlight: gitMetrics.inFlight,
      uiEventsPublished: uiMetrics.eventsPublished,
      uiWriteFailures: uiMetrics.writeFailures,
    };
  },
  subsystemTrackers: [
    reconciliationTracker,
    gitRefreshTracker,
    updateCheckTracker,
  ],
});
const resourceRequestStarts = new WeakMap<object, HttpRequestToken>();
const notificationRuntime = createNotificationRuntime({
  agentManager,
  slackNotifier,
  presence: presenceTracker,
  uiEventBroker,
  appLog: app.log,
  webNotifyAckTimeoutMs: 3_000,
  autoArchiveJobAgent: (agentId) =>
    agentLifecycleRuntime.autoArchiveJobAgent(agentId),
});
const { injectAgentPrompt, enqueueAgentPrompt } = createPromptInjector(
  agentManager,
  app.log,
  (agentId, source) => streamService.resolvePromptSource(agentId, source)
);
// Status and phase changes the manager makes on its own (a detached launch
// coming up, an engine exiting, a restore at boot) reach the sidebar and the
// Chat presence line through the same upsert the routes publish.
agentManager.onAgentUpdated((agent) => {
  uiEventBroker.publish({
    type: "agent.upsert",
    agent: projectAgentForClient(agent),
  });
});
// A launched engine taught the server a new model list; open pickers refetch.
agentManager.onModelsLearned((agentType) => {
  uiEventBroker.publish({ type: "agent_models.changed", agentType });
});
agentManager.onAgentCreated((agent) => {
  uiEventBroker.publish({
    type: "agent.upsert",
    agent: projectAgentForClient(agent),
  });
});
const authRuntime = createAuthRuntime({
  pool,
  sessionCleanupIntervalMs: 60 * 60 * 1000,
});
const brainStore = new BrainStore(pool);
const routingShadowStore = new RoutingShadowStore(pool, (agentId) => {
  uiEventBroker.publish({
    type: "routing.metadata_changed",
    streamId: agentId,
  });
});
const routingShadow = new RoutingShadow(
  () => routingSettings.configuration(),
  routingShadowStore,
  fetch,
  3000,
  (streamId, pending) =>
    uiEventBroker.publish({ type: "routing.pending", streamId, pending })
);
const streamService = new StreamService({
  secrets: new SecretFiles(
    config.secretsRoot ?? defaultSecretsRoot(config.filesRoot)
  ),
  routingShadow,
  onTaskActivity: (id) => taskWatches.schedule(id),
  pool,
  publishUiEvent: (event) => {
    uiEventBroker.publish(event);
    if (event.type === "stream.entry")
      pullRequests.observeBlock(event.entry.block);
    if (event.type === "stream.changed") pullRequests.signal();
  },
  hasUiClient: () => uiEventBroker.hasConnectedClient(),
  getAgent: (agentId) => agentManager.getAgent(agentId),
  filesRoot: config.filesRoot,
  onInputPosted: (agentId, text, block) =>
    agentManager.noteQuestionPosted(agentId, text, {
      streamId: block.streamId,
      threadId: block.threadId,
      blockId: block.id,
      kind:
        block.kind === "form" || block.kind === "secret"
          ? block.kind
          : "question",
    }),
  onAgentAsk: (agentId, block): Promise<void> =>
    slackThreadReplies.agentAsked(agentId, block),
  // Both are created below; they are only called once requests arrive.
  uploadFile: (agentId, input) =>
    mcpHandlers.shareFile(agentId, {
      filePath: input.filePath,
      description: input.description,
    }),
  delivery: {
    access: (agentId) => agentManager.getTerminalAccess(agentId),
    inject: async (agentId, text, opts) =>
      (
        await enqueueAgentPrompt(agentId, text, {
          ...(opts?.source
            ? { source: opts.source }
            : opts?.blockId
              ? { source: { source: "chat", chatMessageId: opts.blockId } }
              : {}),
          ...(opts?.alone ? { alone: true } : {}),
          ...(opts?.images?.length ? { images: opts.images } : {}),
          ...(opts?.delivery ? { delivery: opts.delivery } : {}),
        })
      ).delivery,
    held: (agentId) => agentManager.isPromptHeld(agentId),
    activeTurn: (agentId) => agentManager.hasOpenTurn(agentId),
    updateHeld: (agentId) => agentManager.isUpdateHeld(agentId),
    cancel: (agentId) => {
      routingShadow.cancel(agentId);
      return agentManager.cancelTurn(agentId);
    },
    controlQueuedPrompt: (ids, blockId, action) =>
      agentManager.controlQueuedPrompt(ids, blockId, action),
    interruptDelivery: (ids, blockId) =>
      agentManager.interruptDelivery(ids, blockId),
    commands: (agentId) =>
      (agentManager.getCommands(agentId) ?? []).map((command) => command.name),
  },
  // Created below; only called once requests arrive.
  taskRoot: (taskId): Promise<TaskStreamRoot | null> =>
    taskService.streamRoot(taskId),
  // The same scope the agent's task tools use.
  agentProject: async (agentId) => {
    const agent = await agentManager.getAgent(agentId);
    if (!agent) return null;
    return agentTaskProject(
      agent,
      (input) => taskService.projectForAgent(input),
      runnerTaskRootReader(() => agentManager.checkoutReadRunners())
    );
  },
  log: app.log,
});
const scheduledMessages = new ScheduledMessageService(
  pool,
  agentManager,
  streamService,
  app.log
);
agentManager.attachScheduleCancellation((id) =>
  scheduledMessages.cancelForAgent(id)
);
agentManager.attachSecretCleanup((id) => streamService.deleteAgentSecrets(id));
agentManager.attachLaunchContextRecorder(streamService);
agentManager.attachRunnerReports(
  runnerReports(runnerSnapshots, () => appRunners.managementList())
);
const leadSurfacer = new LeadSurfacer({
  loadEntry: (agentId, turnId) => streamService.loadTurnEntry(agentId, turnId),
  configuration: () => routingSettings.configuration(),
  warn: (err, msg) => app.log.warn({ err }, msg),
});
agentManager.attachTurnBlocks({
  responseStarted: (input) => streamService.recordResponseStarted(input),
  responseSplit: (input) => streamService.recordResponseSplit(input),
  steering: async (event) => {
    await streamService.recordSteering(event);
    if (event.type === "steering_picked_up")
      await scheduledMessages.receipt(event);
  },
  started: (input) => streamService.recordTurnStarted(input),
  beforeSettled: async ({ agentId, turnRow }) => {
    const leadVerdict = await leadSurfacer.verdict(agentId, turnRow.id);
    return leadVerdict ? { leadVerdict } : null;
  },
  settled: (input) => streamService.recordTurnSettled(input),
});
// Every stream write re-publishes the agent's newest turn as one feed row.
agentManager.onStreamWrite((agentId) => {
  void streamService.publishTurnEntry(agentId);
});
jobService.setBrainStore(brainStore);
const taskService: TaskService = new TaskService({
  readRepositoryRoot: runnerTaskRootReader(() =>
    agentManager.checkoutReadRunners()
  ),
  watches: {
    schedule: (id) => taskWatches.schedule(id),
    cancel: (id, agentId) => taskWatches.cancel(id, agentId),
  },
  pool,
  filesRoot: config.filesRoot,
  getAgent: (agentId) => agentManager.getAgent(agentId),
  getTemplate: (templateId) => templateService.getTemplate(templateId),
  launchTemplate: async (input) =>
    (await templateService.launchTemplate(input)).agent,
  chat: streamService,
  publishUiEvent: (event) => uiEventBroker.publish(event),
  log: app.log,
  personaScope: (target) => launchPersonaScope(agentManager, target),
});
const taskWatches = new TaskWatchNotifier({
  pool,
  projectForAgent: async (id) => {
    const agent = await agentManager.getAgent(id);
    return agent
      ? agentTaskProject(
          agent,
          (input) => taskService.projectForAgent(input),
          runnerTaskRootReader(() => agentManager.checkoutReadRunners())
        )
      : null;
  },
  deliver: async (agentId, text, options) => {
    await (
      await enqueueAgentPrompt(agentId, text, {
        source: {
          source: "system",
          text: "Task watch activity",
          background: "Task update",
        },
        signal: options.signal,
        beforeSubmit: options.beforeSubmit,
      })
    ).delivery;
  },
  warn: (err) => app.log.warn({ err }, "task watch delivery deferred"),
});
agentManager.onAgentUpdated((agent) => {
  if (agent.status === "running" || agent.status === "archiving")
    void taskWatches
      .recover(agent.id)
      .catch((err) => app.log.warn({ err }, "task watch recovery failed"));
});
// Retry unavailable hosts and activity that was still inside the settle window.
const taskWatchRetry = setInterval(() => {
  void taskWatches
    .recover()
    .catch((err) => app.log.warn({ err }, "task watch retry failed"));
}, 30_000);
taskWatchRetry.unref();
app.addHook("onClose", async () => {
  clearInterval(taskWatchRetry);
  taskWatches.dispose();
});
const mcpHandlers = createMcpHandlers({
  reportReviewerFailure: async (reviewerId, launcherId, text) => {
    await streamService.post(
      reviewerId,
      {
        to: launcherId,
        text,
        placement: "home",
      },
      { retainUnavailableRecipient: true }
    );
  },
  pool,
  filesRoot: config.filesRoot,
  agentManager,
  jobService,
  templateService,
  slackNotifier,
  publishUiEvent: (event) => uiEventBroker.publish(event),
  projectAgentForClient,
  sendAgentPrompt: injectAgentPrompt,
  enqueueAgentPrompt,
  appLog: app.log,
  beginBackgroundArchive: (agentId, cleanupWorktree, opts) =>
    agentLifecycleRuntime.beginBackgroundArchive(
      agentId,
      cleanupWorktree,
      opts
    ),
});
const jobTerminalStatuses = new Set([
  "completed",
  "failed",
  "timed_out",
  "crashed",
]);
jobService.onRunStateChange((run) => {
  notificationRuntime.publishJobChanged();
  void jobNotifier.onJobRunStateChange(run).catch((err) => {
    app.log.warn({ err, runId: run.id }, "Job run state notification failed");
  });
  void notificationRuntime
    .maybeAutoArchiveJobRun(run, jobTerminalStatuses)
    .catch((err) => {
      app.log.warn(
        { err, agentId: run.agentId },
        "Auto-archive of job agent failed"
      );
    });
});

const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60; // 30 days

const updateRecoveryRuntime = createUpdateRecoveryRuntime({
  pool,
  agentManager,
  streamService,
  releaseRuntime,
  config,
  serverDir,
  version: packageVersion,
  log: app.log,
  shutdown,
  runnerWriters: () => runnerLifecycle.writers,
  localRunnerReady: () => runnerLifecycle.status().state === "ready",
  stopWriters: async () => {
    jobService.stopAllSchedulers();
    agentLifecycleRuntime.stopReconcileLoop();
    agentManager.stopArchiveCleanup();
    stopRetentionSweep?.();
    stopRetentionSweep = null;
    // Only a process that swept at start (and so owns the root) sweeps
    // again here — before the update's state backup, so none is copied.
    const ownsSecrets = stopSecretExpiry !== null;
    stopSecretExpiry?.();
    stopSecretExpiry = null;
    if (ownsSecrets)
      await streamService
        .sweepSecrets()
        .catch((err: unknown) =>
          app.log.warn({ err }, "could not sweep secrets")
        );
    authRuntime.stopSessionCleanupTimer();
    autoCheckRuntime.stopScheduler();
    await pullRequests.stop();
    scheduledMessages.stop();
    await Promise.race([
      jobService.shutdown(),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
    await agentLifecycleRuntime.waitForActiveArchives(10_000);
    await streamService.waitForInFlightDeliveries(5_000);
  },
});
const recoveryMaintenance = updateRecoveryRuntime.maintenance;

async function registerRoutes() {
  await routingSettings.configuration();
  const cookieSecret = await getOrCreateCookieSecret(pool);
  const SESSION_COOKIE = sessionCookieName(cookieSecret);
  await app.register(fastifyCookie, { secret: cookieSecret });
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 20 * 1024 * 1024,
      files: MAX_STARTUP_FILE_COUNT,
      fields: 24,
      parts: 32,
    },
  });
  await app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });
  await app.register(fastifyRateLimit, { global: false });

  // Initialize icon color from DB before serving any requests
  const storedIconColor = await getSetting(pool, ICON_COLOR_KEY);
  if (
    storedIconColor &&
    (VALID_ICON_COLORS as readonly string[]).includes(storedIconColor)
  ) {
    staticTheme.rewriteForColor(storedIconColor as IconColor);
  }

  await registerStaticRoutes(app, {
    getCachedIndexHtml: staticTheme.getCachedIndexHtml,
    getCachedManifest: staticTheme.getCachedManifest,
    staticAssets: staticTheme.staticAssets,
  });
  if (
    process.env.DISPATCH_LOCAL_TLS === "1" &&
    process.env.DISPATCH_UPDATE_OWNER === "macos-app"
  ) {
    await registerLocalTrustRoutes(app, statePath("tls"));
  }

  // Stamp every API response with the build-time package version so the
  // client can detect a server upgrade (e.g. after a self-update) and
  // surface a "reload" banner without polling a version endpoint.
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.startsWith("/api/")) {
      reply.header("X-Dispatch-Version", packageVersion);
    }
    return payload;
  });

  registerPresenceActivity(app, presenceTracker);

  // Update recovery gate: synchronous, ahead of auth, so nothing a fence or
  // probation excludes can reach a handler.
  app.addHook("onRequest", async (request, reply) => {
    const refused = recoveryMaintenance.admit(request);
    if (refused) {
      return reply.code(refused.status).header("Retry-After", "30").send({
        error: "Dispatch is in update maintenance.",
        code: refused.code,
      });
    }
    if (
      request.url.startsWith("/api/") &&
      !request.routeOptions.config.updateRecovery
    ) {
      recoveryMaintenance.requestStarted(request, request.method);
    }
  });

  const canManageEngineUpdates = async (
    request: FastifyRequest
  ): Promise<boolean> => {
    if (!(await authRuntime.isPasswordSetCached())) return true;
    const header = request.headers.authorization;
    if (
      header?.startsWith("Bearer ") &&
      shouldAcceptApiBearerToken(header.slice(7), config.authToken)
    )
      return true;
    const signed = request.cookies[SESSION_COOKIE];
    const unsigned = signed ? request.unsignCookie(signed) : null;
    return Boolean(
      unsigned?.valid &&
      unsigned.value &&
      (await validateSession(pool, unsigned.value))
    );
  };

  // ---------------------------------------------------------------------------
  // Auth hook — runs before every /api/ route except auth + health endpoints
  // ---------------------------------------------------------------------------
  registerBrowserOriginProtection(app, process.env.DISPATCH_ALLOWED_ORIGINS);
  registerPortfolioBoundary(app);
  app.addHook("onRequest", async (request, reply) => {
    // Authorize the matched route, not its potentially percent-encoded URL.
    // Keep the existing auth response for unmatched /api paths as well.
    const url = request.routeOptions.url ?? request.url.split("?")[0];

    // Static files, auth endpoints, health check, and WebSocket endpoints are always open.
    if (!url?.startsWith("/api/")) return;
    if (request.routeOptions.config.portfolioReader) return;
    // Preview browser routes require explicit browser credentials and turn a
    // signed-out navigation into a login redirect (routes/previews.ts).
    if (request.routeOptions.config.previewBrowserAuth) return;
    if (url.startsWith("/api/v1/auth/")) return;
    if (url === "/api/v1/health") return;
    if (url === "/api/v1/app/branding") return;
    if (url.startsWith("/api/v1/jobs/webhook/")) return;
    // Routes carrying this config enforce their own scoped extension bearer
    // token in a route-local preHandler. Keep them outside the general API
    // bearer shortcut so the server auth token is never accepted as an
    // extension credential.
    if (request.routeOptions.config.browserExtensionBearer) return;
    // The menu app's control routes check its per-launch token themselves.
    if (request.routeOptions.config.macAppBearer) return;
    // Runner-initiated enrollment: the runner has no Dispatch credentials
    // until an operator approves it. These routes gate themselves with a
    // short, bounded-attempt code and a key-bound certificate; approval and
    // denial are ordinary authenticated routes alongside them.
    if (request.routeOptions.config.runnerConnectBootstrap) return;
    if (request.routeOptions.config.publicRunnerArtifact) return;
    // The recovery helper authenticates with its enrollment key, loopback-only.
    if (request.routeOptions.config.updateRecovery) return;
    const authHeader = request.headers.authorization;
    // Passwordless operator access follows the normal first-run policy.
    // Routes with this flag still validate explicitly supplied credentials.
    if (
      !(
        request.routeOptions.config.validateSuppliedAuthorization &&
        authHeader !== undefined
      ) &&
      !(await authRuntime.isPasswordSetCached())
    )
      return;

    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice(7);
      if (shouldAcceptApiBearerToken(token, config.authToken)) {
        return;
      }
    }

    // Session cookie
    const signed = request.cookies[SESSION_COOKIE];
    if (signed) {
      const unsigned = request.unsignCookie(signed);
      if (
        unsigned.valid &&
        unsigned.value &&
        (await validateSession(pool, unsigned.value))
      ) {
        return;
      }
    }

    return reply.code(401).send({ error: "Authentication required." });
  });

  // ---------------------------------------------------------------------------
  // Auth routes
  // ---------------------------------------------------------------------------
  await registerAuthRoutes(app, {
    pool,
    tls: config.tls,
    sessionCookie: SESSION_COOKIE,
    sessionMaxAgeSeconds: SESSION_MAX_AGE_S,
    isPasswordSetCached: () => authRuntime.isPasswordSetCached(),
    invalidatePasswordSetCache: () => authRuntime.invalidatePasswordSetCache(),
    loginLinkStore,
  });

  await registerHumanTerminalRoutes(app, {
    pool,
    sessionCookie: SESSION_COOKIE,
    getBackend: (id) => agentManager.terminalBackend(id),
  });

  const previewAuth = new PreviewSessionAuth({
    pool,
    sessionCookie: SESSION_COOKIE,
    cookieSecret,
  });
  previewProxy = new PreviewProxyManager({
    leases: previewStore,
    ports: previewStore,
    // One facade for built-in and enrolled runners alike.
    connector: {
      connectPort: (runnerId, input, signal) =>
        agentManager.checkoutReadRunners().connectPort(runnerId, input, signal),
    },
    auth: previewAuth,
    tls: config.tls ? { cert: config.tls.cert, key: config.tls.key } : null,
    listenHosts: previewListenHosts(config),
    allowedHostnames: () => previewAllowedHostnames(config),
    // An app's own Authorization headers pass through; Dispatch's never do.
    refuseAuthorization: (value) =>
      value.startsWith("Bearer ") &&
      shouldAcceptApiBearerToken(value.slice(7), config.authToken),
    log: app.log,
  });
  previewService = new PreviewService({
    store: previewStore,
    proxy: previewProxy,
    getAgent: (id) => agentManager.getAgent(id),
    runnerIdFor: async (id) => {
      const agent = await agentManager.getAgent(id);
      return agent ? runnerIdForPlacement(agent.placement) : null;
    },
    publishUiEvent: (event) => uiEventBroker.publish(event),
    log: app.log,
  });
  previewService.attachStreams(streamService);
  streamService.attachPreviews(previewService);
  agentManager.onAgentUpdated((agent) => {
    if (agent.status === "archiving")
      void previewService
        ?.closeForAgents([agent.id])
        .catch((err: unknown) =>
          app.log.warn({ err }, "could not close archiving agent previews")
        );
  });
  await previewService
    .startup()
    .catch((err: unknown) =>
      app.log.warn({ err }, "Preview startup reconciliation failed")
    );
  await registerPreviewRoutes(app, {
    previews: previewService,
    auth: previewAuth,
    tls: config.tls !== null,
    externalTls: process.env.DISPATCH_EXTERNAL_TLS === "1",
  });

  await registerBrowserExtensionRoutes(app, {
    pool,
    agentManager,
    streamService,
    filesRoot: config.filesRoot,
    publishUiEvent: (event) => uiEventBroker.publish(event),
  });

  await registerJobRoutes(app, {
    jobService,
    publishUiEvent: (event) => uiEventBroker.publish(event),
  });

  await registerPortfolioRoutes(app, pool);
  await registerProjectRoutes(app, {
    pool,
    taskService,
    agents: agentManager,
    publishUiEvent: (event) => uiEventBroker.publish(event),
  });
  await registerTemplateRoutes(app, {
    templateService,
    publishUiEvent: (event) => uiEventBroker.publish(event),
    projectAgentForClient,
  });

  const engineCalls = (scope: EngineScope, liveInventory = false) =>
    appRunners.engines(snapshotRunnerId(scope), liveInventory);
  const catalogs = runnerModelCatalogs(
    runnerSnapshots,
    catalogSpecs,
    (agentType) =>
      uiEventBroker.publish({ type: "agent_models.changed", agentType })
  );
  const catalogRefresh = new ModelCatalogRefresh({
    pool,
    resolve(runnerId, engine) {
      const runner = appRunners.for(placementForRunner(runnerId));
      return {
        settings: runner.settings,
        online: runner.connection.state === "ready",
        enabled: catalogSpecs.includes(engine),
        blocked: runnerHolds?.isHeld(runnerId),
        calls: engineCalls(engineScopeForRunner(runnerId)),
      };
    },
    reported: catalogs.report,
    failed: (details) =>
      app.log.debug(details, "Model catalog refresh deferred"),
  });
  const stopCatalogSnapshots = catalogs.watch(catalogRefresh);
  const stopCatalogReads = onStoredModelCatalogRead((runnerId, engine, model) =>
    catalogRefresh.read(runnerId, engine, model)
  );
  const stopCatalogValidation = onModelCatalogValidation(
    (runnerId, engine, request) =>
      catalogRefresh.validate(runnerId, engine, request)
  );
  app.addHook("onClose", async () => {
    stopCatalogSnapshots();
    stopCatalogValidation();
    stopCatalogReads();
    catalogRefresh.close();
  });
  const modelUpdateStore = (calls: ReturnType<typeof engineCalls>) =>
    observeModelUpdates(
      engineOperationStore(pool, calls.settings),
      (engine) => {
        const scope = engineScopeForRunner(calls.settings.runnerId);
        engineManager.invalidateInventory(scope);
        // The installation changed: the runner's snapshot follows.
        void engineManager.refresh(scope, true).catch(() => undefined);
        catalogRefresh.invalidate(calls.settings.runnerId, engine);
      },
      publishRunnersChanged,
      (operation) =>
        uiEventBroker.publish(
          engineActionEventFromOperation(calls.settings.runnerId, operation)
        )
    );
  const defaultReportListeners = new Set<
    Parameters<
      ReturnType<typeof createRunnerUsage>["providerPlans"]["onReport"]
    >[0]
  >();
  const stopUsageReports: Array<() => void> = [];
  const usageCoordinators = new Map<
    string,
    ReturnType<typeof createRunnerUsage>
  >();
  function usageForCalls(calls: ReturnType<typeof engineCalls>) {
    const key = calls.settings.namespace;
    let usage = usageCoordinators.get(key);
    if (!usage) {
      usage = createRunnerUsage(calls);
      usageCoordinators.set(key, usage);
      stopUsageReports.push(
        usage.providerPlans.onReport((report) => {
          usageWatches.evaluate();
          codexAutoReset.observeReport(calls.settings.runnerId, report);
          uiEventBroker.publish({ type: "usage_plans.changed" });
          if (
            calls.settings.runnerId ===
            defaultEngineScope(agentManager.checkoutReadRunners()).runnerId
          )
            for (const listener of defaultReportListeners) {
              try {
                void Promise.resolve(listener(report)).catch(() => undefined);
              } catch {
                /* A subscriber cannot break a report. */
              }
            }
        })
      );
    }
    return usage;
  }
  const usageForRunner = (runnerId: string) =>
    usageForCalls(engineCalls(engineScopeForRunner(runnerId)));
  const defaultUsage = () =>
    usageForRunner(
      defaultEngineScope(agentManager.checkoutReadRunners()).runnerId
    );
  const providerPlans: ReturnType<typeof createRunnerUsage>["providerPlans"] =
    Object.assign(
      (request?: { force?: boolean; refreshAntigravity?: boolean }) =>
        defaultUsage().providerPlans(request),
      {
        invalidate: () => defaultUsage().providerPlans.invalidate(),
        onReport: (
          listener: Parameters<
            ReturnType<typeof createRunnerUsage>["providerPlans"]["onReport"]
          >[0]
        ) => {
          defaultReportListeners.add(listener);
          return () => {
            defaultReportListeners.delete(listener);
          };
        },
      }
    );
  const redeemCodexReset: ReturnType<
    typeof createRunnerUsage
  >["redeemCodexReset"] = (key) => defaultUsage().redeemCodexReset(key);
  const usageForAgent = async (id: string) => {
    const agent = await agentManager.getAgent(id);
    if (!agent) throw new Error("Agent not found.");
    return usageForRunner(runnerIdForPlacement(agent.placement));
  };
  // One evaluator for every agent's usage watches, fed by every refresh of
  // the shared reporter plus its own bounded tick while live watches exist.
  const usageWatches = new UsageWatchService({
    pool,
    providerPlans,
    providerPlansForAgent: async (id) =>
      (await usageForAgent(id)).providerPlans(),
    deliver: async (agentId, text, options) => {
      await (
        await enqueueAgentPrompt(agentId, text, {
          source: {
            source: "system",
            text: "Usage watch",
            background: "Usage watch",
          },
          signal: options.signal,
          beforeSubmit: options.beforeSubmit,
        })
      ).delivery;
    },
    warn: (err) => app.log.warn({ err }, "usage watch delivery deferred"),
  });
  const codexAutoReset = new CodexAutoResetService({
    pool,
    usageForRunner,
    onChanged: (runnerId) =>
      uiEventBroker.publish({ type: "codex_auto_reset.changed", runnerId }),
    warn: (err, msg) =>
      app.log.warn({ err }, msg ?? "codex auto-reset deferred"),
  });
  // The ACP account is scoped to a connection. Re-read the runner's own
  // authenticated plan, retaining its cache, coalescing and reset-credit rules.
  agentManager.onQuotaUpdated((runnerId, exhausted) => {
    void Promise.resolve()
      .then(() => usageForRunner(runnerId).providerPlans({ force: exhausted }))
      .catch((err) =>
        app.log.debug({ err, runnerId }, "Quota refresh deferred")
      );
  });
  await codexAutoReset
    .start()
    .catch((err) => app.log.warn({ err }, "codex auto-reset start failed"));
  // Archived agents never claim a notice; the tick sweeps their rows.
  await usageWatches
    .recover()
    .catch((err) => app.log.warn({ err }, "usage watch recovery failed"));
  usageWatches.start();
  app.addHook("onClose", async () => {
    for (const stop of stopUsageReports) stop();
    codexAutoReset.dispose();
    usageWatches.dispose();
  });
  const mcpDeps: McpRouteDeps = {
    usageForAgent,
    usageWatches,
    providerPlans,
    redeemCodexReset,
    config,
    pool,
    loginLinkStore,
    agentManager,
    jobService,
    templateService,
    brainStore,
    publishBrainChanged: (repoRoot: string) =>
      uiEventBroker.publish({ type: "brain.changed", repoRoot }),
    taskService,
    publishUiEvent: (event) => uiEventBroker.publish(event),
    validateJobMcpToken,
    validateAgentMcpToken,
    mcpSendNotify: mcpHandlers.sendNotify,
    mcpRenameSession: mcpHandlers.renameSession,
    mcpSetWorkspace: mcpHandlers.setWorkspace,
    mcpShareFile: mcpHandlers.shareFile,
    mcpListFiles: mcpHandlers.listFiles,
    mcpDeleteFile: mcpHandlers.deleteFile,
    mcpListPersonas: mcpHandlers.listPersonas,
    mcpLaunchOwnerReviews: mcpHandlers.launchOwnerReviews,
    mcpListPersonalities: mcpHandlers.listPersonalities,
    mcpCreatePersonality: mcpHandlers.createPersonality,
    mcpUpdatePersonality: mcpHandlers.updatePersonality,
    mcpDeletePersonality: mcpHandlers.deletePersonality,
    mcpSetActivePersonality: mcpHandlers.setActivePersonality,
    mcpClearActivePersonality: mcpHandlers.clearActivePersonality,
    mcpLaunchAgent: mcpHandlers.launchAgent,
    mcpListLaunchRunners: mcpHandlers.listLaunchRunners,
    mcpListLaunchProjects: mcpHandlers.listLaunchProjects,
    mcpArchiveAgent: mcpHandlers.archiveAgent,
    mcpListAgentsForAgent: mcpHandlers.listAgentsForAgent,
    pullRequests,
    riskEnabled: async () => {
      const settings = await routingSettings.configuration();
      return !!settings.mergeRiskEnabled && !!settings.apiKey;
    },
    mcpJobComplete: mcpHandlers.jobComplete,
    mcpJobFailed: mcpHandlers.jobFailed,
    mcpJobNeedsInput: mcpHandlers.jobNeedsInput,
    mcpJobLog: mcpHandlers.jobLog,
    chat: streamService,
    previews: previewService ?? undefined,
    scheduledMessages,
  };
  const upcalls = (runnerId: string) => agentMcpUpcall(mcpDeps, runnerId);
  runnerManagement?.onUpcall(upcalls);
  runnerLifecycle.onUpcall(upcalls);

  await registerScheduledMessageRoutes(app, scheduledMessages);
  const defaultCalls: import("./runners/host.js").EngineCalls = {
    call: (op, request, options) =>
      engineCalls(defaultEngineScope(agentManager.checkoutReadRunners())).call(
        op,
        request,
        options
      ),
  };
  const updateCoordinators = new Map<string, EngineUpdateOperations>();
  app.addHook("onClose", async () => {
    for (const coordinator of updateCoordinators.values()) coordinator.close();
  });
  const updatesFor = (scope: EngineScope) => {
    const key = engineScopeKey(scope);
    let coordinator = updateCoordinators.get(key);
    if (!coordinator) {
      coordinator = new EngineUpdateOperations(
        modelUpdateStore(engineCalls(scope)),
        {
          ...engineUpdatePort(engineCalls(scope)),
          onError: (error) =>
            app.log.error({ err: error }, "Engine update persistence failed"),
        }
      );
      updateCoordinators.set(key, coordinator);
    }
    return coordinator;
  };
  await registerSystemRoutes(app, {
    runners: appRunners,
    runnerBranches: (id, { repository }) =>
      appRunners
        .for(placementForRunner(id))
        .call("git.branches", { target: { repository } }),
    publishModelsChanged: (agentType) =>
      uiEventBroker.publish({ type: "agent_models.changed", agentType }),
    slackAnswers,
    notificationLinkOrigins: () => {
      const primary = app.server.address();
      return discoverSlackLinkOrigins({
        addresses: [
          ...(primary && typeof primary !== "string" ? [primary] : []),
          ...additionalListenerAddresses(app),
        ],
        tls: !!config.tls,
        configuredHost: config.host,
      });
    },
    pool,
    localCertificateTrust:
      process.env.DISPATCH_UPDATE_OWNER === "macos-app" &&
      process.env.DISPATCH_LOCAL_TLS === "1" &&
      config.tls !== null,
    appLog: app.log,
    slackNotifier,
    iconColorKey: ICON_COLOR_KEY,
    validIconColors: VALID_ICON_COLORS,
    getCachedIconColor: staticTheme.getCachedIconColor,
    rewriteForColor: (color) => staticTheme.rewriteForColor(color as IconColor),
    localRunnerStatus: () => runnerLifecycle.status(),
    maintenanceMode: () => recoveryMaintenance.mode,
    runnerDownloads: () => getRunnerUpdateArtifacts().downloadCheck(),
  });
  const engineManager = createEngineManager({
    snapshots: runnerSnapshots,
    onSignedIn: (scope, engine) =>
      catalogRefresh.invalidate(engineCalls(scope).settings.runnerId, engine),
    engineActions: {
      calls: engineCalls,
      inventoryRevision: (scope) => {
        const runner = appRunners.for(
          placementForRunner(engineCalls(scope).settings.runnerId)
        );
        return JSON.stringify([
          runner.connection.state,
          runner.connection.epoch,
          runner.describe(),
        ]);
      },
      models: (scope, engine, model) =>
        readStoredModelCatalog(
          engineCalls(scope).settings.runnerId,
          engine,
          model
        ),
      updates: updatesFor,
      usage: (scope) => usageForCalls(engineCalls(scope)),
    },
    engineOverrides: {
      claude: config.claudeBin,
      codex: config.codexBin,
      opencode: config.opencodeBin,
      antigravity: config.antigravityBin,
    },
  });
  // Runner details are refreshed by the server, never by a screen opening:
  // on each (re)connect, on every pushed inventory, and on an interval.
  const snapshotRunners = runnerDirectory(agentManager.checkoutReadRunners());
  const signInReports = createRunnerSignInReports(
    async (id, event) => {
      if (event.type === "login_update")
        await engineManager.recordSignIn(engineScopeForRunner(id), event.login);
      else {
        githubAccounts.act(id);
        githubAccounts.record(id, event.account);
        runnerSnapshots.set(id, "github-login", event);
      }
    },
    (error) =>
      app.log.debug({ err: error }, "Runner sign-in reports unavailable"),
    (id) => {
      runnerSnapshots.clearPendingSignIns(id);
      githubAccounts.resetSignIn(id);
    }
  );
  const refreshSnapshot = (runnerId: string) => {
    if (shuttingDown) return;
    signInReports.watch(
      runnerId,
      snapshotRunners.for(placementForRunner(runnerId))
    );
    void refreshRunnerHealth(
      snapshotRunners.for(placementForRunner(runnerId)),
      runnerId,
      runnerSnapshots
    ).catch(() => undefined);
    void engineManager.refresh(engineScopeForRunner(runnerId));
    void githubAccounts
      .background(runnerId, () =>
        snapshotRunners
          .for(placementForRunner(runnerId))
          .call("github.account", {})
      )
      .catch(() => undefined);
  };
  const stopInventoryConnections = runnerManagement?.onConnectionChange(
    (id) => {
      engineManager.invalidateInventory(engineScopeForRunner(id));
      refreshSnapshot(id);
      catalogs.connected(catalogRefresh, id);
    }
  );
  const stopInventoryPushes = runnerManagement?.onInventory((id, entries) =>
    runnerSnapshots.set(id, "engines", entries)
  );
  const refreshOnline = async () => {
    for (const { placement, description } of await snapshotRunners.list()) {
      const runner = snapshotRunners.for(placement);
      if (runner.connection.state !== "ready") continue;
      const id = runnerIdForPlacement(placement);
      refreshSnapshot(id);
    }
  };
  const healthInterval = setInterval(
    () => void refreshOnline().catch(() => undefined),
    30_000
  );
  runnerConnectionChanged = () => {
    catalogs.connected(catalogRefresh, defaultRunnerId());
    void refreshOnline().catch(() => undefined);
  };
  healthInterval.unref?.();
  const firstSnapshot = setTimeout(() => {
    void refreshOnline()
      .then(async () => {
        for (const { placement } of await snapshotRunners.list()) {
          const runner = snapshotRunners.for(placement);
          if (runner.connection.state === "ready")
            catalogs.connected(catalogRefresh, runnerIdForPlacement(placement));
        }
      })
      .catch(() => undefined);
  }, 0);
  const snapshotInterval = setInterval(
    () => void refreshOnline().catch(() => undefined),
    5 * 60_000
  );
  firstSnapshot.unref?.();
  snapshotInterval.unref?.();
  app.addHook("onClose", async () => {
    signInReports.close();
    stopInventoryConnections?.();
    stopInventoryPushes?.();
    clearTimeout(firstSnapshot);
    clearInterval(snapshotInterval);
    clearInterval(healthInterval);
    runnerConnectionChanged = undefined;
    if (!(await runnerSnapshots.close(5_000)))
      app.log.warn("Runner snapshot writes did not finish before shutdown");
  });
  await registerEngineLoginRoutes(app, engineManager, () =>
    defaultEngineScope(agentManager.checkoutReadRunners())
  );
  await registerEngineManagementRoutes(app, engineManager, {
    canManageEngineUpdates,
    enabledAgentTypes: () => getEnabledAgentTypes(pool),
    publishUiEvent: (event) => uiEventBroker.publish(event),
  });
  await registerUpdateRecoveryRoutes(app, updateRecoveryRuntime.routeDeps);
  await registerResourceRoutes(app, { pool, resources: serviceResources });
  await registerRoutingShadowRoutes(
    app,
    routingShadowStore,
    config.authToken,
    routingSettings,
    routingShadow,
    async (request) => {
      if (
        process.env.DISPATCH_DEV_STACK === "1" &&
        !(await authRuntime.isPasswordSetCached())
      )
        return true;
      const header = request.headers.authorization;
      if (
        header?.startsWith("Bearer ") &&
        shouldAcceptApiBearerToken(header.slice(7), config.authToken)
      )
        return true;
      return (
        (await authRuntime.isPasswordSetCached()) &&
        (await canManageEngineUpdates(request))
      );
    },
    (event) => uiEventBroker.publish(event),
    async () => {
      const config = await routingSettings.configuration();
      if (!config.mergeRiskEnabled || !config.apiKey) pullRequests.hideRisk();
      else pullRequests.allowRisk();
    }
  );
  const shadowRetention = setInterval(
    () => {
      void routingShadowStore.prune().catch(() => {});
      void steeringDecisions.prune().catch(() => {});
      void mergeRiskAssessor.prune().catch(() => {});
    },
    60 * 60 * 1000
  );
  shadowRetention.unref();
  app.addHook("onClose", async () => {
    clearInterval(shadowRetention);
  });

  await registerPluginRoutes(app, {
    runnerPlugins: (runnerId) =>
      runnerPluginChecker(engineCalls(engineScopeForRunner(runnerId))),
    pool,
    plugins: runnerPluginChecker(defaultCalls),
  });

  await registerBrainRoutes(app, {
    brainStore,
  });

  await registerTaskRoutes(app, { taskService, projectAgentForClient });

  await registerActivityRoutes(app, {
    pool,
    agentManager,
    parseActivityQuery,
    timeRangeClause,
    dateTruncTz,
    escapeLike,
  });

  const macAppControlToken = process.env.DISPATCH_MAC_APP_TOKEN;
  if (
    isMacAppManaged() &&
    macAppControlToken &&
    macAppControlToken.length >= 32
  ) {
    const macBridge = new MacAppUpdateBridge(
      (event) => uiEventBroker.publish(event),
      macAppUpdateProgressPath(statePath())
    );
    const closeMacWatch = macBridge.watch();
    app.addHook("onClose", async () => closeMacWatch());
    await registerMacAppRoutes(app, {
      bridge: macBridge,
      controlToken: macAppControlToken,
    });
  }

  await registerReleaseRoutes(app, {
    pool,
    appLog: app.log,
    serverDir,
    getActiveCreateJob: releaseRuntime.getActiveCreateJob,
    setActiveCreateJob: releaseRuntime.setActiveCreateJob,
    getActiveUpdateJob: releaseRuntime.getActiveUpdateJob,
    setActiveUpdateJob: (job) => {
      // When an apply starts for the same tag the snapshot advertises,
      // clear the snapshot so the UI doesn't keep showing "vX available"
      // alongside the in-flight install.
      if (job && job.tag) {
        autoCheckRuntime.clearSnapshotIfMatchesTag(job.tag);
      }
      releaseRuntime.setActiveUpdateJob(job);
    },
    hasActiveCreateJob: releaseRuntime.hasActiveCreateJob,
    hasActiveUpdateJob: releaseRuntime.hasActiveUpdateJob,
    releaseCreateStreamClients: releaseRuntime.releaseCreateStreamClients,
    releaseUpdateStreamClients: releaseRuntime.releaseUpdateStreamClients,
    getAppVersionInfo: releaseRuntime.getAppVersionInfo,
    getGitHubRepo: releaseRuntime.getGitHubRepo,
    compareSemver: releaseRuntime.compareSemver,
    fetchGitHubReleases: releaseRuntime.fetchGitHubReleases,
    checkIsAdmin: releaseRuntime.checkIsAdmin,
    fetchLatestReleaseMetadata: releaseRuntime.fetchLatestReleaseMetadata,
    broadcastReleaseEvent: releaseRuntime.broadcastReleaseEvent,
    sendReleaseEventToClient: releaseRuntime.sendReleaseEventToClient,
    runReleaseJob: releaseRuntime.runReleaseJob,
    runUpdateJob: releaseRuntime.runUpdateJob,
    autoCheck: autoCheckRuntime,
  });

  await registerFileRoutes(app, {
    pool,
    filesRoot: config.filesRoot,
    agentManager,
    appLog: app.log,
    publishUiEvent: (event) => uiEventBroker.publish(event),
  });

  await registerStreamRoutes(app, {
    pool,
    streams: streamService,
    handleAgentError,
    restartAgent: async (agentId) => {
      await agentManager.restartHost(agentId);
    },
  });

  await registerAgentRoutes(app, {
    previews: previewService ?? undefined,
    usageForRunner,
    usageForAgent,
    providerPlans,
    redeemCodexReset,
    codexAutoReset,
    defaultRunnerId: () =>
      defaultEngineScope(agentManager.checkoutReadRunners()).runnerId,
    tasks: {
      reserveAgentCreation: (taskId) =>
        taskService.reserveAgentCreation(taskId),
      briefingFor: (taskId) => taskService.briefingFor(taskId),
      assignCreated: (taskId, agentId) =>
        taskService.assignCreated(taskId, agentId),
    },
    pool,
    appLog: app.log,
    agentManager,
    publishUiEvent: (event) => uiEventBroker.publish(event),
    subscribeUiEvents: (stream, sessionId) =>
      uiEventBroker.subscribe(stream, sessionId, { snapshotPending: true }),
    sendUiSnapshot: (stream, agents) =>
      uiEventBroker.sendSnapshot(stream, agents),
    ackWebNotification: (notificationId) =>
      notificationRuntime.ackWebNotification(notificationId),
    clearFocusedAgents: () => focusTracker.clearAll(),
    setFocusedAgent: (agentId) => focusTracker.setFocused(agentId),
    reportPresence: (sessionId, beat) =>
      presenceTracker.heartbeat(sessionId, beat),
    projectAgentForClient,
    handleAgentError,
    diffStatsRefresher,
    observeCheckout: (agent) => checkoutObservers.observe(agent),
    pullRequests,
    riskExplanations: new RiskExplanations({
      pool,
      github: mergeRiskGitHub,
      settings: routingSettings,
    }),
    onArchivedAgentsDeleted: (deletedIds) =>
      agentLifecycleRuntime.onArchivedAgentsDeleted(deletedIds),
    onArchiveError: (agentId, error) =>
      agentLifecycleRuntime.onArchiveError(agentId, error),
    trackArchivePromise: (agentId, archivePromise) =>
      agentLifecycleRuntime.trackArchivePromise(agentId, archivePromise),
    sendAgentPrompt: (agentId, prompt) =>
      injectAgentPrompt(agentId, prompt, { swallowFailure: false }),
    chat: streamService,
  });

  // --- Personas ---
  await registerPersonaRoutes(app, {
    agentManager,
    projects: new ProjectStore(pool),
    streams: streamService,
    handleAgentError,
  });

  // --- Personalities ---

  await registerPersonalityRoutes(app, { pool });

  // --- Quick Phrases ---

  await registerQuickPhraseRoutes(app, { pool });
  const runnerArtifacts = registerRunnerArtifacts(
    app,
    {
      revision: gitSha,
      version: packageVersion,
      compiled: import.meta.url.startsWith("file:///$bunfs/root/"),
    },
    undefined,
    getRunnerUpdateArtifacts()
  );
  app.addHook("onClose", async () => runnerArtifacts.stopDownloadChecks());
  // Know before anyone pairs a runner whether this machine's gh can verify
  // its downloads; screens read this answer.
  runnerArtifacts.startDownloadChecks();
  registerRunnerRepositorySearch(
    app,
    runnerDirectory(agentManager.checkoutReadRunners())
  );
  registerRunnerGitHub(
    app,
    runnerDirectory(agentManager.checkoutReadRunners()),
    githubAccounts
  );
  if (runnerManagement) {
    registerRunnerInstaller(app, {
      runners: runnerManagement,
      artifacts: runnerArtifacts,
      build: { revision: gitSha, version: packageVersion },
    });
  }
  await registerLaunchTargetRoutes(app, {
    projects: new ProjectStore(pool),
    enabledAgentTypes: () => getEnabledAgentTypes(pool),
    inventory: (scope) => readEngineInventory(engineManager, scope),
    operate: (input) =>
      executeEngineOperation(
        engineManager,
        input,
        () => getEnabledAgentTypes(pool),
        (event) => uiEventBroker.publish(event)
      ),
    history: (query) => readHistoryProjects({ pool }, query),
    agents: agentManager,
    runners: appRunners,
    runnerAdmin: runnerManagement,
    updates: runnerUpdates,
    software: {
      build: { revision: gitSha, version: packageVersion },
      artifacts: runnerArtifacts,
    },
    templates: templateService,
    tasks: taskService,
  });
  await registerRunnerRoutes(app, {
    connectRequestExpired: publishRunnersChanged,
    directory: appRunners,
    runners: runnerManagement,
    updates: runnerUpdates,
    software: {
      build: { revision: gitSha, version: packageVersion },
      artifacts: runnerArtifacts,
    },
    snapshots: runnerSnapshots,
  });
}

async function waitForDatabase(maxAttempts = 15, delayMs = 2000) {
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch {
      app.log.info(`Waiting for database (attempt ${i}/${maxAttempts})...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error("Database not available after retries");
}

let routesRegistered = false;

// Spawn/attach the child early, but its database callbacks need this build's
// schema. A failed initialization leaves them parked; startup itself fails.
const runnerDatabaseReady = Promise.withResolvers<void>();
let repositoryBackfillPending = false;

/** Startup probes use the child after both its socket and the schema are ready. */
function backfillRepositoriesWhenReady() {
  if (
    shuttingDown ||
    !repositoryBackfillPending ||
    runnerLifecycle.connection()?.connection.state !== "ready"
  )
    return;
  repositoryBackfillPending = false;
  void backfillProjectRepositories(
    recoveryMaintenance.mode,
    pool,
    app.log,
    () => uiEventBroker.publish({ type: "project.changed" }),
    appRunners
  );
}

let catalogSpecs: readonly AgentType[] = [];
export async function initializeApp(options?: {
  /** Explicit engine specs; embeddings and tests default to no background processes. */
  catalogSpecs?: readonly AgentType[];
  runMigrations?: boolean;
  reconcileState?: boolean;
  /**
   * Start the local runner child as `start` does, with this command instead
   * of this executable's own `local-runner` mode (an embedding without
   * `start`, such as a test harness).
   */
  superviseRunners?: { command?: string[] };
}): Promise<typeof app> {
  catalogSpecs = options?.catalogSpecs ?? [];
  // Read before the database is touched: invalid probation fails closed.
  await updateRecoveryRuntime.loadProbation();
  await agentManager.maintainServerLogs();
  await waitForDatabase();
  const shouldRunMigrations =
    options?.runMigrations ?? process.env.SKIP_MIGRATIONS !== "1";
  if (!shouldRunMigrations) {
    app.log.warn("SKIP_MIGRATIONS=1 — skipping database migrations");
  } else {
    await runMigrations();
    repositoryBackfillPending = true;
  }
  await loadRunnerDirectory(pool);
  if (options?.superviseRunners)
    startRunnerSupervision(options.superviseRunners.command);
  runnerDatabaseReady.resolve();
  await runnerSnapshots.load();
  backfillRepositoriesWhenReady();
  config.authToken = await getOrCreateAuthToken(pool);
  // Enrolled runners reconnect before agents are restored and reconciled.
  try {
    await runnerManagement?.start();
  } catch (error) {
    app.log.error({ err: error }, "Runner listener failed to start");
  }
  // The model lists engines published in earlier sessions, for the pickers.
  const catalogRunners = appRunners;
  for (const { placement } of await catalogRunners.list()) {
    const runnerId = runnerIdForPlacement(placement);
    const { settings } = catalogRunners.for(placement);
    await loadLearnedAgentModels(pool, runnerId, settings);
    await loadModelAvailability(pool, { runnerId, settings });
  }
  serviceResources.setCollectionEnabled(
    await readServiceResourcesCollectionEnabled(pool)
  );
  // Held launches and the bound survive a restart; read them before agents
  // are restored so a held launch is not mistaken for a lost host.
  await runnerHolds?.load();
  await runnerUpdates?.load();
  // Probation never reconciles; only a normal start after commit does.
  const shouldReconcileState =
    recoveryMaintenance.mode !== "probation" &&
    (options?.reconcileState ?? true);
  if (shouldReconcileState) {
    // Hosts outlive the server: reconnect to the ones still running before
    // the reconciler decides anything about them.
    await updateRecoveryRuntime.restoreAgents();
    await agentManager.reconcileAgents();
    // Chat deliveries queued in the previous process died with it; flip their
    // rows from pending to not-delivered so the UI offers a resend.
    const recovered = await streamService.recoverPendingDeliveries();
    if (recovered.length > 0) {
      app.log.info(
        { agentIds: recovered },
        "Marked chat deliveries abandoned by the previous process as not delivered"
      );
    }
    // No secret outlives the process that handed it out.
    await streamService
      .sweepSecrets()
      .catch((err: unknown) =>
        app.log.warn({ err }, "could not sweep secrets")
      );
    stopSecretExpiry = startSecretExpiry(streamService, app.log);
    await taskWatches.recover();
    await agentLifecycleRuntime.restorePendingContinuations(jobService);
    await jobService.reconcileActiveRuns();
    await jobService.startSchedulers();
    await scheduledMessages.start();
    // Arm each hold's bound only now: one that lapsed while Dispatch was down
    // releases its launches into a fully started service.
    runnerHolds?.start();
    await runnerUpdates?.start();
    // Warm the diff-stats cache so the first sidebar expand doesn't get a
    // cold-cache `null`. Fire-and-forget per agent — the refresher's 3s
    // freshness window dedupes any overlap with SSE-driven signals from
    // agent activity that lands while warmup is still in flight.
    const agents = await agentManager.listAgents();
    for (const agent of agents) {
      void diffStatsRefresher.signal(agent.id);
    }
    slackAnswers.start();
    void slackNotifier.app.start().catch(() => {});
    questionAlerts.start();
    pullRequests.start();
    agentLifecycleRuntime.startReconcileLoop();
    agentManager.startArchiveCleanup();
    stopRetentionSweep = startRetentionSweep({
      pool,
      logger: app.log,
      filesRoot: config.filesRoot,
    });
    authRuntime.startSessionCleanupTimer();
    autoCheckRuntime.startScheduler();
  }
  if (!routesRegistered) {
    await registerRoutes();
    routesRegistered = true;
  }
  await app.ready();
  if (
    recoveryMaintenance.mode === "probation" &&
    (await updateRecoveryRuntime.finishPreservation())
  )
    recoveryMaintenance.markProbationReady();
  return app;
}

export async function closeApp(): Promise<void> {
  await cleanupAppResources();
}

let closeAdditionalListeners: (() => Promise<void>) | undefined;
let stopLocalTlsWatch: (() => void) | undefined;

const runnerLifecycle = createRunnerLifecycle({
  readLocalBindings: () => readSessionBindingRows(pool, defaultRunnerId()),
  stateRoot: config.agentStateRoot,
  filesRoot: config.filesRoot,
  launchEnvironment: JSON.stringify(localLaunchSettings(config)),
  build: embeddedBuild,
  log: app.log,
  databaseReady: () => runnerDatabaseReady.promise,
});
let runnerConnectionChanged: (() => void) | undefined;

function startRunnerSupervision(command?: string[]) {
  runnerLifecycle.start({
    command,
    frozen: updateRecoveryRuntime.writersStartFrozen(),
    onReady: () => {
      if (shuttingDown) return;
      app.log.info(
        {
          sessionEvents: runnerLifecycle.connection()?.describe().capabilities
            .sessionEvents,
        },
        "built-in runner connected"
      );
      agentManager.retryStopsOnReconnect();
      agentManager.retryArchiveCleanupsOnReconnect();
      updateRecoveryRuntime.runnerReady();
      backfillRepositoriesWhenReady();
      runnerConnectionChanged?.();
    },
  });
}

export async function start() {
  // Probation is known before the child starts, so a probation child starts
  // frozen and never serves a write before the update commits.
  await updateRecoveryRuntime.loadProbation();
  // Before agents are restored, probation included. Never awaited: the app
  // starts and works as before whether or not the child comes up.
  await initializeApp({
    superviseRunners: {},
    catalogSpecs: config.agentRuntime === "acp" ? CLI_AGENT_TYPES : [],
  });

  const protocol = config.tls ? "https" : "http";
  await app.listen({
    host: config.host,
    port: config.port,
  });
  try {
    closeAdditionalListeners = await listenAdditionalHosts(
      app,
      config.listenHosts?.slice(1) ?? [],
      config.port,
      config.tls
    );
  } catch (error) {
    await app.close();
    throw error;
  }
  app.log.info(
    `Dispatch listening on ${protocol}://${config.host}:${config.port}`
  );
  if (process.env.DISPATCH_LOCAL_TLS === "1" && config.tls) {
    stopLocalTlsWatch = watchLocalTls({
      directory: statePath("tls"),
      hosts: config.listenHosts ?? [config.host],
      certificate: config.tls.cert,
      onRenewed: () => {
        // Bun's node:https implementation cannot reload a TLS context. The
        // supervisor restarts the worker; detached ACP hosts survive shutdown.
        app.log.info(
          "Renewed local HTTPS certificate; restarting the app-owned server to load it"
        );
        void shutdown(0).catch((err) =>
          app.log.error({ err }, "Certificate renewal restart failed")
        );
      },
      onError: (err) =>
        app.log.error(
          { err },
          "Could not renew local HTTPS certificate; retaining the current certificate"
        ),
    });
  }

  // In probation the recovery helper owns the commit; the normal start that
  // follows it promotes the candidate.
  if (recoveryMaintenance.mode === "probation") return;

  updateRecoveryRuntime.resumePending();

  // The process that activated a new binary exits during the service restart,
  // so only this newly healthy process can truthfully promote the candidate.
  try {
    const promoted = await promoteHealthyReleaseCandidate({
      expectedTag: `v${packageVersion}`,
      writeReleaseStore,
    });
    if (promoted) app.log.info("Promoted healthy release candidate");
  } catch (err) {
    app.log.error({ err }, "Failed to promote healthy release candidate");
  }
}

export { app, shutdown };

let shuttingDown = false;
async function cleanupAppResources(): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  updateRecoveryRuntime.close();
  checkoutObservers.close();
  await runnerManagement?.close();
  runnerUpdates?.close();
  runnerHolds?.close();
  const stage = async (name: string, close: () => Promise<unknown>) => {
    app.log.info({ stage: name }, "Shutdown stage started");
    await close();
    app.log.info({ stage: name }, "Shutdown stage completed");
  };
  stopLocalTlsWatch?.();
  stopLocalTlsWatch = undefined;

  await stage("additional-listeners", async () => closeAdditionalListeners?.());
  closeAdditionalListeners = undefined;
  agentLifecycleRuntime.stopReconcileLoop();
  agentManager.stopArchiveCleanup();
  stopRetentionSweep?.();
  stopRetentionSweep = null;
  const ownsSecrets = stopSecretExpiry !== null;
  stopSecretExpiry?.();
  stopSecretExpiry = null;
  if (ownsSecrets)
    await streamService
      .sweepSecrets()
      .catch((err: unknown) =>
        app.log.warn({ err }, "could not sweep secrets")
      );
  authRuntime.stopSessionCleanupTimer();
  autoCheckRuntime.stopScheduler();
  await pullRequests.stop();
  scheduledMessages.stop();
  await stage("service-resources", () => serviceResources.shutdown());

  questionAlerts.stop();
  slackAnswers.stop();
  slackNotifier.app.stop();
  notificationRuntime.clearPendingWebNotifications();

  await stage("jobs", () => jobService.shutdown());
  await stage("archives", () =>
    agentLifecycleRuntime.waitForActiveArchives(10_000)
  );
  // Release preview ports (into quarantine) and cut their sockets.
  await stage("previews", async () => previewService?.shutdown());
  // Let deliveries that are about to settle record their outcome; anything
  // still waiting on the quiet gate is swept to not-delivered at next start.
  if (!(await streamService.waitForInFlightDeliveries(5_000))) {
    app.log.warn(
      { pending: streamService.inFlightDeliveryCount },
      "Shutting down with chat deliveries still in flight"
    );
  }

  // Close hooks drain snapshots and dispose DB-backed observers before the pool.
  await stage("http", () => app.close().catch(() => null));
  // Closes the lifeline; detached hosts are untouched.
  await stage("runner-writers", () => runnerLifecycle.stop());
  await stage("database", async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pool
          .end()
          .catch((err) => app.log.warn({ err }, "Database close failed")),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            app.log.warn("Database close did not finish before shutdown");
            resolve();
          }, 5_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
}

async function shutdown(code: number): Promise<void> {
  await cleanupAppResources();
  process.exit(code);
}
