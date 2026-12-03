import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, ChevronRight } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

import { ENGINE_INSTALL_COMMANDS } from "@dispatch/runner-protocol/engine-management";

import { AgentTypeIcon } from "@/components/app/agent-type-icon";
import { EngineSignIn } from "@/components/app/engine-sign-in";
import { PlanLimits, useNow } from "@/components/runner-engines/provider-usage";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { LogStream } from "@/components/ui/log-stream";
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
  runnerEngineScope,
  useRunnerEngines,
  useStartEngineOperation,
} from "./engine-data";
import { Group, Row, RowList, sharedName, StepBar, type Tone } from "./parts";
import {
  ENGINE_OPERATION_STEPS,
  operationKind,
  type EngineView,
} from "./summary";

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
        <Button asChild size="sm" variant="ghost" className="-ml-2">
          <Link to={backTo} viewTransition replace>
            <ArrowLeft aria-hidden="true" />
            {runner.name}
          </Link>
        </Button>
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
    (engine.id === "claude" || engine.id === "codex");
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
  return (
    engine.status?.install ??
    ENGINE_INSTALL_COMMANDS[engine.id as keyof typeof ENGINE_INSTALL_COMMANDS]
  );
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
  const update = engine.status?.update;
  const operation = update?.operation;
  // Offline, the last-known action stays in place, disabled.
  const can = (action: "install" | "update") => engine.actions.includes(action);
  const run = (type: "install" | "update") =>
    start.mutate({ type, engine: engine.id });

  if (operation?.status === "running") {
    const kind = operationKind(operation, engine.installed);
    const step = ENGINE_OPERATION_STEPS[operation.phase];
    return (
      <Group title="Version">
        <RowList>
          <Row
            title={
              kind === "install"
                ? `Installing ${engine.label}`
                : `Updating ${engine.version ?? engine.label}${update?.latestVersion ? ` → ${update.latestVersion}` : ""}`
            }
            meta={`${step.text} · started ${formatRelativeTime(operation.startedAt)}`}
            metaTone="info"
            trailing={
              <div className="w-24">
                <StepBar
                  steps={4}
                  current={step.index}
                  label={`${engine.label}: ${step.text}`}
                />
              </div>
            }
          >
            <Output text={operation.output} open />
          </Row>
        </RowList>
      </Group>
    );
  }

  if (operation?.status === "failed" || operation?.status === "interrupted") {
    const kind = operationKind(operation, engine.installed);
    const retry = can(kind) && !operation.retryBlocked;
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
                  pending: start.isPending,
                  disabled: !live,
                }
              : undefined
          }
          data-testid="engine-operation-failed"
        >
          <div className="space-y-2">
            <p>
              {start.isError ? start.error.message : operation.message}
              {operation.finishedAt &&
                ` · ${formatRelativeTime(operation.finishedAt)}`}
            </p>
            <Output text={operation.output} open={false} />
            <p className="text-muted-foreground">Or run it on {runner.name}:</p>
            <CommandBlock
              text={engineCommand(engine, kind)}
              label="Copy command"
            />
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
            meta={start.isError ? start.error.message : reason}
            metaTone={start.isError ? "danger" : "neutral"}
            trailing={
              can("install") ? (
                <Button
                  size="sm"
                  variant="primary"
                  pending={start.isPending}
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
  if (start.isError) {
    meta = start.error.message;
    tone = "danger";
  } else if (engine.compatibilityError) {
    meta = engine.compatibilityError;
    tone = "danger";
  } else if (update?.available && update.latestVersion) {
    meta = `${update.latestVersion} available`;
    tone = "info";
  } else if (succeeded?.finishedAt) {
    meta = (
      <span className="inline-flex items-center gap-1.5">
        <CheckCircle2 className="size-3.5 text-success" aria-hidden="true" />
        {operationKind(succeeded, true) === "install"
          ? "Installed"
          : "Updated"}{" "}
        {formatRelativeTime(succeeded.finishedAt)}
      </span>
    );
    tone = "success";
  } else if (update?.latestPending) {
    meta = "Checking for updates…";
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
                pending={start.isPending}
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

const MANUAL_COMMANDS: Record<
  PluginStatus["agentType"],
  Record<"install" | "update", readonly string[]>
> = {
  claude: {
    install: [
      "claude plugin marketplace add selfcontained/dispatch",
      "claude plugin marketplace update dispatch",
      "claude plugin install dispatch@dispatch",
    ],
    update: [
      "claude plugin marketplace update dispatch",
      "claude plugin update dispatch@dispatch",
    ],
  },
  codex: {
    install: [
      "codex plugin marketplace add selfcontained/dispatch",
      "codex plugin marketplace upgrade dispatch",
      "codex plugin add dispatch@dispatch",
    ],
    update: [
      "codex plugin marketplace upgrade dispatch",
      "codex plugin add dispatch@dispatch",
    ],
  },
  // agy installs a plugin folder; installing again replaces it.
  antigravity: {
    install: [
      'dir="$(mktemp -d)" && git clone --depth 1 https://github.com/selfcontained/dispatch.git "$dir" && agy plugin install "$dir/plugins/dispatch"',
    ],
    update: [
      'dir="$(mktemp -d)" && git clone --depth 1 https://github.com/selfcontained/dispatch.git "$dir" && agy plugin install "$dir/plugins/dispatch"',
    ],
  },
};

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
  const status =
    plugins.data?.statuses.find(
      (candidate) => candidate.agentType === engine.id
    ) ?? lastKnownPlugin(runner, engine.id);
  const action = status?.installed ? "update" : "install";
  const change = useUpdatePlugin(action, scope);
  if (plugins.data && !status) return null;

  const outdated = Boolean(status?.installed && status.updateAvailable);
  const offered = Boolean(
    status && !status.detectionError && (!status.installed || outdated)
  );
  let meta: string | undefined;
  let tone: Tone = "neutral";
  if (plugins.isError || refresh.isError) {
    meta = (plugins.error ?? refresh.error)!.message;
    tone = "danger";
  } else if (change.isError) {
    meta = change.error.message;
    tone = "danger";
  } else if (!status) {
    meta = "Checking…";
  } else if (status.detectionError) {
    meta = status.detectionError;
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

  return (
    <Group title="Dispatch plugin">
      <RowList data-testid="engine-plugin">
        <Row
          title={
            status?.installed
              ? (status.currentVersion ?? "Installed")
              : status
                ? "Not installed"
                : "Dispatch plugin"
          }
          meta={meta}
          metaTone={tone}
          trailing={
            offered ? (
              <Button
                size="sm"
                variant="secondary"
                pending={change.isPending}
                disabled={!live}
                onClick={() => change.mutate(status!.agentType)}
              >
                {action === "install" ? "Install" : "Update"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                pending={refresh.isPending || plugins.isFetching}
                disabled={!live}
                onClick={() => refresh.mutate()}
              >
                Check again
              </Button>
            )
          }
        >
          {offered && status && (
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
                  text={MANUAL_COMMANDS[status.agentType][action].join("\n")}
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
  if (source === "native")
    return engine.id === "antigravity"
      ? "Antigravity installer"
      : "Claude installer";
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
