import { useQueryClient } from "@tanstack/react-query";
import { runnerError } from "@/lib/runner-error";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import { AgentTypeIcon } from "@/components/app/agent-type-icon";
import { EngineSignIn } from "@/components/app/engine-sign-in";
import { PlanLimits, useNow } from "@/components/runner-engines/provider-usage";
import {
  ActionBar,
  ActionButton,
  ActionDetails,
  ActionLine,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { CommandBlock } from "@/components/ui/command-block";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { LogStream } from "@/components/ui/log-stream";
import {
  clearEngineActionEvent,
  useEngineActionEvent,
} from "@/hooks/use-engine-action";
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
  engineFailureLabel,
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
      {/* Account and plugin hold their place before the engine is installed,
          so an install moves nothing. */}
      <AccountGroup runner={runner} engine={engine} live={live} />
      {hasPlugin(engine.id) &&
        ((live && runner.engineCapabilities) ||
          lastKnownPlugin(runner, engine.id)) && (
          <PluginGroup runner={runner} engine={engine} live={live} />
        )}
      <DetailsGroup engine={engine} />
      {/* Last: it arrives after sign-in and must push nothing down. */}
      {plans && <LimitsGroup runner={runner} engine={engine} />}
    </>
  );
}

/** A row waiting on the engine itself. */
function NotYetRow({ title, engine }: { title: string; engine: EngineView }) {
  return (
    <Row
      keepTrailingInline
      title={title}
      meta={<ActionLine rest={`Install ${engine.label} first`} />}
      trailing={<ActionButton label={null} labels={["Sign in", "Try again"]} />}
    />
  );
}

// ---- Version --------------------------------------------------------------

function Output({ text }: { text: string }) {
  // A ref callback: the dialog mounts its content after this component. New
  // on each render, so the view follows the output as it grows.
  const pin = (element: HTMLDivElement | null) => {
    if (element) element.scrollTop = element.scrollHeight;
  };
  return (
    <LogStream viewportRef={pin} className="h-48 flex-none p-3">
      <div className="whitespace-pre-wrap break-words">{text}</div>
    </LogStream>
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
  const kindRef = useRef<"install" | "update">(
    engine.installed ? "update" : "install"
  );
  const { server, serverVersion } = engineOperationFeedback(engine, liveEvent);
  const feedback = useActionFeedback({
    server,
    holdPendingUntilServer: true,
    serverVersion,
    formatError: (error) =>
      engineFailureLabel(kindRef.current, runnerError(error, "")),
  });
  // Offline, the last-known action stays in place, disabled.
  const can = (action: "install" | "update") => engine.actions.includes(action);
  const run = (type: "install" | "update") => {
    kindRef.current = type;
    void feedback.run(() => start.mutateAsync({ type, engine: engine.id }), {
      pendingLabel:
        type === "install" ? "Starting install…" : "Starting update…",
      step: 0,
      totalSteps: 4,
    });
  };

  const failedOperation =
    operation?.status === "failed" || operation?.status === "interrupted";
  const failed = feedback.state.phase === "failed";
  const kind = failedOperation
    ? operationKind(operation, engine.installed)
    : kindRef.current;
  const retry = can(kind) && !(failedOperation && operation.retryBlocked);
  const updateOffered = Boolean(update?.available && update.latestVersion);

  const label = feedback.isBusy
    ? engine.installed
      ? "Update"
      : "Install"
    : failed
      ? retry
        ? "Try again"
        : null
      : !engine.installed
        ? can("install")
          ? "Install"
          : null
        : updateOffered && can("update")
          ? "Update"
          : null;

  let rest = "Installed";
  let tone: Tone = "neutral";
  if (!engine.installed) rest = engine.unsupported?.install ?? "Not installed";
  else if (engine.compatibilityError) {
    rest = engine.compatibilityError;
    tone = "danger";
  } else if (updateOffered) {
    rest = `${update!.latestVersion} available`;
    tone = "info";
  } else if (update?.latestPending) rest = "Checking for updates…";
  else if (update?.latestVersion) rest = "Up to date";
  else if (engine.unsupported?.update) rest = engine.unsupported.update;

  // "Installed"/"Updated" gives way to anything newer there is to say.
  const state =
    feedback.state.phase === "done" && (updateOffered || tone === "danger")
      ? undefined
      : feedback.state;
  const output = operation?.output.trim() ? operation.output : null;
  const command = engineCommand(engine, kind);

  return (
    <Group title="Version">
      <RowList>
        <Row
          data-testid="engine-version"
          keepTrailingInline
          title={
            engine.installed ? (engine.version ?? "Installed") : engine.label
          }
          meta={
            <ActionLine
              state={state}
              rest={rest}
              restKey={rest}
              tone={tone}
              action={
                output || failed ? (
                  <ActionDetails
                    title={`${engine.label} ${kind}`}
                    testId="engine-operation-details"
                  >
                    {feedback.state.phase === "failed" && (
                      <p className="break-words text-body-md">
                        {feedback.state.label}
                        {failedOperation &&
                          operation.finishedAt &&
                          ` · ${formatRelativeTime(operation.finishedAt)}`}
                      </p>
                    )}
                    {output && <Output text={output} />}
                    {failed && command && (
                      <CommandBlock text={command} label="Copy command" />
                    )}
                  </ActionDetails>
                ) : null
              }
            />
          }
          trailing={
            <ActionButton
              label={label}
              labels={["Install", "Update", "Try again"]}
              variant={label === "Update" ? "secondary" : "primary"}
              pending={feedback.isBusy}
              disabled={!live}
              onClick={() =>
                run(failed ? kind : engine.installed ? "update" : "install")
              }
              data-testid={`engine-${engine.installed ? "update" : "install"}-${engine.id}`}
            />
          }
          bar={
            <ActionBar
              state={feedback.state}
              label={`${engine.label} progress`}
            />
          }
        />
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
  return (
    <Group title="Account">
      <RowList data-testid="engine-account">
        {!engine.installed ? (
          <NotYetRow title="Account" engine={engine} />
        ) : managed && isLoginEngine(engine.id) ? (
          <EngineSignIn
            engine={engine.id}
            label={engine.label}
            scope={runnerEngineScope(runner)}
            signedIn={engine.signedIn}
            detail={engine.detail}
            live={live}
            autoStart={autoStart && engine.signedIn === false}
            onAutoStarted={autoStarted}
          />
        ) : (
          <Row
            keepTrailingInline
            title="Provider credentials"
            meta={
              <ActionLine
                rest={
                  engine.unsupported?.signIn ??
                  engine.unsupported?.login ??
                  `${engine.label} has no managed sign-in`
                }
              />
            }
          />
        )}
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
  const failureLabel = (reason?: string) => engineFailureLabel(action, reason);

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
              // The server's text goes to the console, not the line.
              label: failureLabel(runnerError(liveEvent.error, "")),
            }
          : { phase: "idle" };

  const pluginFeedback = useActionFeedback({
    server: serverPluginState,
    serverVersion: liveEvent
      ? `${liveEvent.action}:${liveEvent.phase}:${liveEvent.label}`
      : `${status?.installed ? "1" : "0"}:${status?.currentVersion ?? ""}`,
    formatError: (error) => failureLabel(runnerError(error, "")),
  });

  const client = useQueryClient();
  const forgetLastAction = () =>
    clearEngineActionEvent(client, runner.id, engine.id, "plugin");

  const checkFeedback = useActionFeedback({
    formatError: (error) => `Check failed · ${runnerError(error)}`,
  });

  if (engine.installed && plugins.data && !status) return null;

  const outdated = Boolean(status?.installed && status.updateAvailable);
  const offered = Boolean(
    status && !status.detectionError && (!status.installed || outdated)
  );

  const runPluginAction = () => {
    if (!status) return;
    checkFeedback.reset();
    forgetLastAction();
    void pluginFeedback.run(() => change.mutateAsync(status.agentType), {
      pendingLabel:
        action === "install" ? "Installing plugin…" : "Updating plugin…",
      doneLabel: (res) =>
        !res.status.detectionError &&
        res.status.installed &&
        !res.status.updateAvailable
          ? action === "install"
            ? "Installed"
            : "Updated"
          : null,
    });
  };

  const runCheck = () => {
    pluginFeedback.reset();
    forgetLastAction();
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
    });
  };

  let rest: string;
  let tone: Tone = "neutral";
  if (plugins.isError) {
    rest = runnerError(plugins.error);
    tone = "danger";
  } else if (!status) {
    rest = "Checking plugin…";
  } else if (status.detectionError) {
    rest = runnerError(status.detectionError, "Couldn’t check the plugin");
    tone = "warning";
  } else if (!status.installed) {
    rest = "Not installed";
    tone = "info";
  } else if (outdated) {
    rest = `${status.latestVersion} available`;
    tone = "info";
  } else if (!status.enabled) {
    rest = `Disabled in ${engine.label}`;
    tone = "warning";
  } else {
    rest =
      status.latestVersion === null
        ? "Latest version unavailable"
        : "Up to date";
  }

  // "Installed"/"Updated" gives way to anything newer there is to say.
  const actionState: ActionFeedbackState =
    pluginFeedback.state.phase === "done" && (offered || tone !== "neutral")
      ? { phase: "idle" }
      : pluginFeedback.state;
  const activeFeedback = pluginFeedback.isBusy
    ? pluginFeedback.state
    : checkFeedback.isBusy
      ? checkFeedback.state
      : actionState.phase !== "idle"
        ? actionState
        : checkFeedback.state;
  const isBusy = pluginFeedback.isBusy || checkFeedback.isBusy;
  const failed = activeFeedback.phase === "failed";

  const verb = action === "install" ? "Install" : "Update";
  const label = pluginFeedback.isBusy
    ? verb
    : checkFeedback.isBusy
      ? "Check again"
      : failed
        ? "Try again"
        : offered
          ? verb
          : "Check again";
  const manual = offered && !isBusy ? status?.manualCommand : null;

  if (!engine.installed)
    return (
      <Group title="Dispatch plugin">
        <RowList data-testid="engine-plugin">
          <NotYetRow title="Dispatch plugin" engine={engine} />
        </RowList>
      </Group>
    );

  return (
    <Group title="Dispatch plugin">
      <RowList data-testid="engine-plugin">
        <Row
          keepTrailingInline
          title={
            status?.installed
              ? (status.currentVersion ?? "Installed")
              : "Dispatch plugin"
          }
          meta={
            <ActionLine
              state={activeFeedback}
              rest={rest}
              restKey={rest}
              tone={tone}
              action={
                failed || manual ? (
                  <ActionDetails
                    title="Dispatch plugin"
                    label={failed ? "Details" : "Run it yourself"}
                  >
                    {failed && (
                      <p className="break-words text-body-md">
                        {activeFeedback.label}
                      </p>
                    )}
                    {status?.manualCommand && (
                      <>
                        <CommandBlock
                          text={status.manualCommand}
                          label="Copy commands"
                        />
                        <p className="text-body-sm text-muted-foreground">
                          Then start a fresh agent session.
                        </p>
                      </>
                    )}
                  </ActionDetails>
                ) : null
              }
            />
          }
          trailing={
            <ActionButton
              label={label}
              labels={["Install", "Update", "Try again", "Check again"]}
              variant={label === "Check again" ? "ghost" : "secondary"}
              pending={isBusy}
              disabled={!live || (!isBusy && !offered && plugins.isFetching)}
              onClick={offered ? runPluginAction : runCheck}
            />
          }
          bar={<ActionBar state={activeFeedback} label="Plugin progress" />}
        />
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

function DetailsGroup({ engine }: { engine: EngineView }) {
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
          {command && (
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
