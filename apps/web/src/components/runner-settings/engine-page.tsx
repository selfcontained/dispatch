import { runnerError } from "@/lib/runner-error";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import { AgentTypeIcon } from "@/components/app/agent-type-icon";
import { EngineSignIn } from "@/components/app/engine-sign-in";
import { PlanLimits, useNow } from "@/components/runner-engines/provider-usage";
import {
  ActionFeedbackBar,
  ActionFeedbackRetry,
  ActionFeedbackStatus,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { LogStream } from "@/components/ui/log-stream";
import { useEngineActionEvent } from "@/hooks/use-engine-action";
import { isLoginEngine } from "@/hooks/use-engine-login";
import {
  hasPlugin,
  usePluginStatus,
  useRefreshPluginStatus,
  useUpdatePlugin,
  type PluginStatus,
} from "@/hooks/use-plugin-status";
import { useScopedProviderUsage } from "@/hooks/use-runner-engines";
import type { Runner } from "@/hooks/use-runners";
import { formatRelativeTime } from "@/lib/format";
import {
  engineOperationFeedback,
  runnerEngineScope,
  useRunnerEngines,
  useStartEngineOperation,
} from "./engine-data";
import { BackLink, Group, Row, RowList, sharedName, type Tone } from "./parts";
import { operationKind, type EngineView } from "./summary";

export function EnginePage({
  runner,
  engineId,
  backTo,
}: {
  runner: Runner;
  engineId: string;
  backTo: string;
}): JSX.Element {
  const { engines, live, loading } = useRunnerEngines(runner);
  const engine = engines.find((candidate) => candidate.id === engineId);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [engineId]);

  return (
    <div className="min-w-0 space-y-6" data-testid="runner-engine-page">
      <div className="space-y-3">
        <BackLink to={backTo}>{runner.name}</BackLink>
        <div className="flex items-center gap-3">
          <span style={sharedName("engine-icon", engineId)}>
            <AgentTypeIcon
              type={engineId}
              className="size-10 rounded-lg [&_svg]:size-5"
            />
          </span>
          <h2
            ref={heading}
            tabIndex={-1}
            className="min-w-0 break-words text-heading-lg focus:outline-none"
          >
            <span style={sharedName("engine-name", engineId)}>
              {engine?.label ?? engineId}
            </span>
          </h2>
        </div>
        {!live && (
          <p className="text-body-sm text-muted-foreground">
            {runner.name} is offline
            {runner.healthReceivedAt &&
              ` · last seen ${formatRelativeTime(runner.healthReceivedAt)}`}
          </p>
        )}
      </div>

      {engine ? (
        <EngineSections runner={runner} engine={engine} live={live} />
      ) : (
        <RowList>
          <Row
            title={loading ? "Loading…" : "Not reported"}
            meta={
              loading ? undefined : `${runner.name} hasn’t reported this engine`
            }
          />
        </RowList>
      )}
    </div>
  );
}

function EngineSections({
  runner,
  engine,
  live,
}: {
  runner: Runner;
  engine: EngineView;
  live: boolean;
}) {
  const operation = engine.status?.update?.operation;
  const failed =
    operation?.status === "failed" || operation?.status === "interrupted";
  const plans =
    live &&
    runner.engineCapabilities &&
    engine.installed &&
    engine.signedIn !== false &&
    (engine.id === "claude" ||
      engine.id === "codex" ||
      engine.id === "antigravity");
  return (
    <>
      <VersionGroup runner={runner} engine={engine} live={live} />
      {engine.installed && (
        <AccountGroup runner={runner} engine={engine} live={live} />
      )}
      {engine.installed &&
        hasPlugin(engine.id) &&
        ((live && runner.engineCapabilities) ||
          lastKnownPlugin(runner, engine.id)) && (
          <PluginGroup runner={runner} engine={engine} live={live} />
        )}
      {plans && <LimitsGroup runner={runner} engine={engine} />}
      <DetailsGroup engine={engine} hideCommand={failed} />
    </>
  );
}

// ---- Version --------------------------------------------------------------

function Output({
  text,
  open: initiallyOpen,
}: {
  text: string;
  open: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = viewport.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [text, open]);
  if (!text.trim()) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-body-sm text-muted-foreground hover:text-foreground focus-ring">
        <ChevronRight
          className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
          aria-hidden="true"
        />
        Output
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2">
        <LogStream viewportRef={viewport} className="max-h-48 p-3">
          <div className="whitespace-pre-wrap break-words">{text}</div>
        </LogStream>
      </CollapsibleContent>
    </Collapsible>
  );
}

function engineCommand(engine: EngineView, kind: "install" | "update") {
  if (kind === "update" && engine.status?.update?.command)
    return engine.status.update.command;
  return engine.status?.install;
}

function VersionGroup({
  runner,
  engine,
  live,
}: {
  runner: Runner;
  engine: EngineView;
  live: boolean;
}) {
  const start = useStartEngineOperation(runnerEngineScope(runner));
  const liveEvent = useEngineActionEvent(runner.id, engine.id, "engine");
  const update = engine.status?.update;
  const operation = update?.operation;
  const { server, serverVersion } = engineOperationFeedback(engine, liveEvent, {
    includeCompletedTime: true,
  });
  const feedback = useActionFeedback({
    server,
    holdPendingUntilServer: true,
    serverVersion,
    formatError: (error) => runnerError(error),
  });
  const [activeKind, setActiveKind] = useState<"install" | "update" | null>(
    null
  );
  // Offline, the last-known action stays in place, disabled.
  const can = (action: "install" | "update") => engine.actions.includes(action);
  const run = (type: "install" | "update") => {
    setActiveKind(type);
    void feedback.run(() => start.mutateAsync({ type, engine: engine.id }), {
      pendingLabel:
        type === "install" ? "Starting install…" : "Starting update…",
      step: 0,
      totalSteps: 4,
      retryLabel: "Try again",
    });
  };

  if (feedback.isBusy) {
    const kind =
      operation?.status === "running"
        ? operationKind(operation, engine.installed)
        : (activeKind ?? (engine.installed ? "update" : "install"));
    return (
      <Group title="Version">
        <RowList>
          <Row
            title={
              kind === "install"
                ? `Installing ${engine.label}`
                : `Updating ${engine.version ?? engine.label}${update?.latestVersion ? ` → ${update.latestVersion}` : ""}`
            }
            meta={
              <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <ActionFeedbackStatus state={feedback.state} />
                {operation?.status === "running" && operation.startedAt && (
                  <span className="text-muted-foreground">
                    · started {formatRelativeTime(operation.startedAt)}
                  </span>
                )}
              </span>
            }
            trailing={
              <div className="w-24">
                <ActionFeedbackBar
                  state={feedback.state}
                  label={`${engine.label}: ${
                    feedback.state.phase === "pending" ||
                    feedback.state.phase === "progress"
                      ? feedback.state.label
                      : "working"
                  }`}
                />
              </div>
            }
          >
            {operation?.status === "running" && (
              <Output text={operation.output} open />
            )}
          </Row>
        </RowList>
      </Group>
    );
  }

  const operationFailed =
    operation?.status === "failed" || operation?.status === "interrupted";
  if (operationFailed || feedback.state.phase === "failed") {
    const kind = operationFailed
      ? operationKind(operation, engine.installed)
      : (activeKind ?? (engine.installed ? "update" : "install"));
    const retry = can(kind) && !(operationFailed && operation.retryBlocked);
    const errorText =
      feedback.state.phase === "failed"
        ? feedback.state.label
        : runnerError(operation?.message, "Operation failed");
    return (
      <Group title="Version">
        <Alert
          title={
            kind === "install"
              ? `Couldn’t install ${engine.label}.`
              : `Couldn’t update ${engine.label}.`
          }
          action={
            retry
              ? {
                  label: "Try again",
                  onClick: () => run(kind),
                  disabled: !live,
                }
              : undefined
          }
          data-testid="engine-operation-failed"
        >
          <div className="space-y-2">
            <p>
              {errorText}
              {operationFailed &&
                operation.finishedAt &&
                ` · ${formatRelativeTime(operation.finishedAt)}`}
            </p>
            {operationFailed && <Output text={operation.output} open={false} />}
            {engineCommand(engine, kind) && (
              <CommandBlock
                text={engineCommand(engine, kind)!}
                label="Copy command"
              />
            )}
          </div>
        </Alert>
      </Group>
    );
  }

  if (!engine.installed) {
    const reason = engine.unsupported?.install;
    return (
      <Group title="Version">
        <RowList>
          <Row
            title="Not installed"
            meta={reason}
            metaTone="neutral"
            trailing={
              can("install") ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!live}
                  onClick={() => run("install")}
                  data-testid={`engine-install-${engine.id}`}
                >
                  Install
                </Button>
              ) : null
            }
          />
        </RowList>
      </Group>
    );
  }

  const succeeded = operation?.status === "succeeded" ? operation : null;
  let meta: React.ReactNode = null;
  let tone: Tone = "neutral";
  if (engine.compatibilityError) {
    meta = engine.compatibilityError;
    tone = "danger";
  } else if (update?.available && update.latestVersion) {
    meta = `${update.latestVersion} available`;
    tone = "info";
  } else if (feedback.state.phase === "done") {
    meta = <ActionFeedbackStatus state={feedback.state} />;
    tone = "success";
  } else if (update?.latestPending) {
    meta = (
      <ActionFeedbackStatus
        state={{ phase: "progress", label: "Checking for updates…" }}
      />
    );
  } else if (update?.latestVersion) {
    meta = "Up to date";
  } else if (engine.unsupported?.update) {
    meta = engine.unsupported.update;
  }
  return (
    <Group title="Version">
      <RowList>
        <Row
          title={engine.version ?? "Installed"}
          meta={meta}
          metaTone={tone}
          trailing={
            update?.available && can("update") ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={!live}
                onClick={() => run("update")}
                data-testid={`engine-update-${engine.id}`}
              >
                Update
              </Button>
            ) : null
          }
        >
          {succeeded && <Output text={succeeded.output} open={false} />}
        </Row>
      </RowList>
    </Group>
  );
}

// ---- Account --------------------------------------------------------------

function AccountGroup({
  runner,
  engine,
  live,
}: {
  runner: Runner;
  engine: EngineView;
  live: boolean;
}) {
  const [params, setParams] = useSearchParams();
  // Arriving from a "Sign in" link starts the sign-in here, once.
  // Used once, and only if the runner could take it when the link arrived.
  const [autoStart, setAutoStart] = useState(
    () => params.get("signin") === "1" && live
  );
  const autoStarted = useCallback(() => setAutoStart(false), []);
  useEffect(() => {
    if (params.get("signin") === null) return;
    const next = new URLSearchParams(params);
    next.delete("signin");
    setParams(next, { replace: true });
  }, [params, setParams]);

  const managed = engine.actions.includes("login") && isLoginEngine(engine.id);
  if (!managed)
    return (
      <Group title="Account">
        <RowList>
          <Row
            title="Provider credentials"
            meta={
              engine.unsupported?.signIn ??
              engine.unsupported?.login ??
              `${engine.label} has no managed sign-in`
            }
          />
        </RowList>
      </Group>
    );

  const signedIn = engine.signedIn === true;
  return (
    <Group title="Account">
      <RowList data-testid="engine-account">
        <Row
          title={
            signedIn
              ? (engine.detail ?? "Signed in")
              : engine.signedIn === false
                ? "Signed out"
                : "Sign-in status unknown"
          }
          meta={
            signedIn
              ? engine.detail
                ? "Signed in"
                : undefined
              : `New ${engine.label} agents on ${runner.name} can’t start until it’s signed in`
          }
          metaTone={signedIn ? "neutral" : "warning"}
        >
          {!signedIn &&
            isLoginEngine(engine.id) &&
            (live ? (
              <EngineSignIn
                engine={engine.id}
                scope={runnerEngineScope(runner)}
                primary
                autoStart={autoStart && engine.signedIn === false}
                onAutoStarted={autoStarted}
              />
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="primary" disabled>
                  Sign in
                </Button>
              </div>
            ))}
        </Row>
      </RowList>
    </Group>
  );
}

// ---- Dispatch plugin ------------------------------------------------------

/** The plugin as the runner last reported it. */
function lastKnownPlugin(runner: Runner, engine: string) {
  return runner.lastKnown?.plugins?.find(
    (candidate) => candidate.agentType === engine
  );
}

function PluginGroup({
  runner,
  engine,
  live,
}: {
  runner: Runner;
  engine: EngineView;
  live: boolean;
}) {
  const scope = runnerEngineScope(runner);
  const plugins = usePluginStatus(scope, live);
  const refresh = useRefreshPluginStatus(scope);
  const liveEvent = useEngineActionEvent(runner.id, engine.id, "plugin");
  const status: PluginStatus | undefined =
    plugins.data?.statuses.find(
      (candidate) => candidate.agentType === engine.id
    ) ?? lastKnownPlugin(runner, engine.id);
  const action = status?.installed ? "update" : "install";
  const change = useUpdatePlugin(action, scope);

  const serverPluginState: ActionFeedbackState =
    liveEvent?.phase === "starting" ||
    liveEvent?.phase === "running" ||
    liveEvent?.phase === "verifying"
      ? { phase: "progress", label: liveEvent.label }
      : liveEvent?.phase === "done"
        ? { phase: "done", label: liveEvent.label }
        : liveEvent?.phase === "failed"
          ? {
              phase: "failed",
              label: runnerError(liveEvent.error, liveEvent.label),
            }
          : { phase: "idle" };

  const pluginFeedback = useActionFeedback({
    server: serverPluginState,
    serverVersion: liveEvent
      ? `${liveEvent.action}:${liveEvent.phase}:${liveEvent.label}`
      : `${status?.installed ? "1" : "0"}:${status?.currentVersion ?? ""}`,
    formatError: (error) => runnerError(error),
  });

  const checkFeedback = useActionFeedback({
    formatError: (error) => runnerError(error),
  });

  if (plugins.data && !status) return null;

  const outdated = Boolean(status?.installed && status.updateAvailable);
  const offered = Boolean(
    status && !status.detectionError && (!status.installed || outdated)
  );

  const runPluginAction = () => {
    if (!status) return;
    checkFeedback.reset();
    void pluginFeedback.run(() => change.mutateAsync(status.agentType), {
      pendingLabel:
        action === "install" ? "Installing plugin…" : "Updating plugin…",
      doneLabel: (res) =>
        !res.status.detectionError &&
        res.status.installed &&
        !res.status.updateAvailable
          ? action === "install"
            ? "Plugin installed"
            : "Plugin updated"
          : null,
      retryLabel: "Try again",
    });
  };

  const runCheck = () => {
    pluginFeedback.reset();
    void checkFeedback.run(() => refresh.mutateAsync(), {
      pendingLabel: "Checking plugin…",
      doneLabel: (res) => {
        const next = res.statuses.find(
          (candidate) => candidate.agentType === engine.id
        );
        return next &&
          !next.detectionError &&
          next.installed &&
          !next.updateAvailable
          ? "Up to date"
          : null;
      },
      retryLabel: "Try again",
    });
  };

  const activeFeedback = pluginFeedback.isBusy
    ? pluginFeedback.state
    : checkFeedback.isBusy
      ? checkFeedback.state
      : pluginFeedback.state.phase !== "idle"
        ? pluginFeedback.state
        : checkFeedback.state;
  const isBusy = pluginFeedback.isBusy || checkFeedback.isBusy;

  let meta: React.ReactNode;
  let tone: Tone = "neutral";
  if (activeFeedback.phase !== "idle") {
    meta = <ActionFeedbackStatus state={activeFeedback} />;
  } else if (plugins.isError) {
    meta = (
      <ActionFeedbackStatus
        state={{ phase: "failed", label: runnerError(plugins.error) }}
      />
    );
    tone = "danger";
  } else if (!status) {
    meta = (
      <ActionFeedbackStatus
        state={{ phase: "progress", label: "Checking plugin…" }}
      />
    );
  } else if (status.detectionError) {
    meta = runnerError(status.detectionError, "Couldn’t check the plugin");
    tone = "warning";
  } else if (!status.installed) {
    meta = `Adds Dispatch’s skills to ${engine.label}`;
    tone = "info";
  } else if (outdated) {
    meta = `${status.latestVersion} available`;
    tone = "info";
  } else if (!status.enabled) {
    meta = `Disabled in ${engine.label}`;
    tone = "warning";
  } else {
    meta =
      status.latestVersion === null
        ? "Latest version unavailable"
        : "Up to date";
  }

  let trailing: React.ReactNode;
  if (isBusy) {
    trailing = (
      <div className="w-24">
        <ActionFeedbackBar
          state={activeFeedback}
          label={
            activeFeedback.phase === "pending" ||
            activeFeedback.phase === "progress"
              ? activeFeedback.label
              : "Working"
          }
        />
      </div>
    );
  } else if (activeFeedback.phase === "failed") {
    trailing = (
      <ActionFeedbackRetry
        state={
          activeFeedback.onRetry
            ? activeFeedback
            : {
                ...activeFeedback,
                onRetry: offered ? runPluginAction : runCheck,
              }
        }
        disabled={!live}
      />
    );
  } else if (offered) {
    trailing = (
      <Button
        size="sm"
        variant="secondary"
        disabled={!live}
        onClick={runPluginAction}
      >
        {action === "install" ? "Install" : "Update"}
      </Button>
    );
  } else {
    trailing = (
      <Button
        size="sm"
        variant="ghost"
        disabled={!live || plugins.isFetching}
        onClick={runCheck}
      >
        Check again
      </Button>
    );
  }

  return (
    <Group title="Dispatch plugin">
      <RowList data-testid="engine-plugin">
        <Row
          title={
            status?.installed
              ? (status.currentVersion ?? "Installed")
              : status?.detectionError
                ? "Couldn’t check"
                : status
                  ? "Not installed"
                  : "Dispatch plugin"
          }
          meta={meta}
          metaTone={tone}
          trailing={trailing}
        >
          {offered && !isBusy && status?.manualCommand && (
            <Collapsible>
              <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-body-sm text-muted-foreground hover:text-foreground focus-ring">
                <ChevronRight
                  className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
                  aria-hidden="true"
                />
                Run it yourself
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-2 pt-2">
                <CommandBlock
                  text={status.manualCommand}
                  label="Copy commands"
                />
                <p className="text-body-sm text-muted-foreground">
                  Then start a fresh agent session.
                </p>
              </CollapsibleContent>
            </Collapsible>
          )}
        </Row>
      </RowList>
    </Group>
  );
}

// ---- Plan limits ----------------------------------------------------------

function LimitsGroup({
  runner,
  engine,
}: {
  runner: Runner;
  engine: EngineView;
}) {
  const scope = runnerEngineScope(runner);
  const now = useNow(true);
  const usage = useScopedProviderUsage(scope, true);
  return (
    <section aria-label="Plan limits">
      <PlanLimits
        enabled
        plans={usage}
        now={now}
        scope={scope}
        engine={engine.id}
        allowReset
        configured={usage.configured}
      />
    </section>
  );
}

// ---- Installation details -------------------------------------------------

function installerName(engine: EngineView): string | null {
  const source = engine.status?.update?.source;
  if (source === "native") return `${engine.label} installer`;
  if (source === "npm") return "npm";
  if (source?.startsWith("homebrew-")) return "Homebrew";
  return null;
}

function DetailsGroup({
  engine,
  hideCommand,
}: {
  engine: EngineView;
  hideCommand: boolean;
}) {
  const update = engine.status?.update;
  const installer = installerName(engine);
  const path = engine.status?.path;
  const command = engineCommand(
    engine,
    engine.installed ? "update" : "install"
  );
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-body-sm text-muted-foreground hover:text-foreground focus-ring">
        <ChevronRight
          className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
          aria-hidden="true"
        />
        Installation details
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-body-sm text-muted-foreground [&>dd]:min-w-0 [&>dd]:break-words [&>dd]:text-foreground">
          <dt>Installed with</dt>
          <dd>{installer ?? "Unknown"}</dd>
          {update?.packageChannel && (
            <>
              <dt>Channel</dt>
              <dd>{update.packageChannel}</dd>
            </>
          )}
          {path && (
            <>
              <dt>Path</dt>
              <dd className="font-mono">{path}</dd>
            </>
          )}
          {update?.realPath && update.realPath !== path && (
            <>
              <dt>Resolves to</dt>
              <dd className="font-mono">{update.realPath}</dd>
            </>
          )}
          {!hideCommand && command && (
            <>
              <dt>{engine.installed ? "Update" : "Install"} command</dt>
              <dd>
                <CommandBlock text={command} label="Copy command" />
              </dd>
            </>
          )}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}
