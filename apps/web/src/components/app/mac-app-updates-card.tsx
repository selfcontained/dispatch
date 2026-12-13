import { useUiStreamConnection } from "@/hooks/use-ui-stream-connection";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { MAC_APP_UPDATE_STEPS, type MacAppUpdateState } from "@dispatch/shared";

import { SettingsGroup } from "@/components/app/settings-layout";
import { useActionFeedback } from "@/components/ui/action-feedback";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Panel,
} from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { IconButton } from "@/components/ui/icon-button";
import {
  useMacAppUpdate,
  useMacAppUpdateAction,
} from "@/hooks/use-mac-app-update";
import { formatRelativeTime } from "@/lib/format";
import { useCachedReleaseInfo } from "@/hooks/use-cached-release-info";
import { MajorUpdateDetails } from "./major-update-details";
import { isMajorCrossing, sameVersion } from "./release-utils";
import { UpdateCard, type UpdateCardState } from "./update-card";
import { V2UpdateFacts } from "./v2-update-confirm-dialog";

/** The install under way, kept across the restart (and reload) that ends it. */
const INSTALL_KEY = "dispatch:updates:mac-app-install";

type Install = {
  target: string;
  /** The version it started from; any other means it updated. */
  from: string;
  /** The Mac app got as far as installing, so an old version means failure. */
  installing: boolean;
  /** Retrying: the error still on show belongs to the previous attempt. */
  retrying?: boolean;
  /** The app began downloading, and so can call it off. */
  started?: boolean;
  /** The app reported this attempt's failure. */
  failed?: boolean;
  /** Updated: only remembered to say so. */
  done?: boolean;
};

function readInstall(): Install | null {
  try {
    return JSON.parse(
      sessionStorage.getItem(INSTALL_KEY) ?? "null"
    ) as Install | null;
  } catch {
    return null;
  }
}

function useInstall() {
  const [install, setInstall] = useState(readInstall);
  return [
    install,
    (next: Install | null) => {
      if (next) sessionStorage.setItem(INSTALL_KEY, JSON.stringify(next));
      else sessionStorage.removeItem(INSTALL_KEY);
      setInstall(next);
    },
  ] as const;
}

/**
 * Updates for a server run by the macOS app. The menu bar app owns Sparkle; this
 * card relays check and install requests to it while it is connected.
 */
export function MacAppUpdatesCard(): JSX.Element {
  const { data, isPending } = useMacAppUpdate();
  const connection = useUiStreamConnection();
  const { data: cached } = useCachedReleaseInfo();
  const action = useMacAppUpdateAction();
  const [confirming, setConfirming] = useState(false);
  const [install, setInstall] = useInstall();
  const state =
    !data?.connected && data?.state?.phase === "downloading"
      ? null
      : (data?.state ?? null);

  const feedback = useActionFeedback({
    holdPendingUntilServer: true,
    serverVersion: state
      ? `${state.phase}:${state.checkedAt ?? ""}:${state.availableVersion ?? ""}:${state.error ?? ""}`
      : null,
  });

  // The app leaving, or installing, is the install taking hold.
  const tookHold = state?.phase === "installing";
  // Any state without an error means the app has left the last failure behind.
  const movedOn = Boolean(state && !state.error && state.phase !== "error");
  useEffect(() => {
    if (!install || install.done) return;
    if (
      state?.phase === "idle" &&
      !state.error &&
      state.version !== install.from
    ) {
      setInstall({ ...install, retrying: false, done: true });
      return;
    }
    const retrying = Boolean(install.retrying) && !movedOn;
    const next = {
      ...install,
      retrying,
      installing: install.installing || Boolean(tookHold),
      started: Boolean(install.started) || state?.phase === "downloading",
      failed:
        Boolean(install.failed) ||
        (!retrying && Boolean(state?.error || state?.phase === "error")),
    };
    // The attempt is over: its failure has passed, or it was called off on
    // the Mac before installing.
    if (
      state?.phase === "idle" &&
      !state.error &&
      (next.failed || (next.started && !next.installing))
    )
      setInstall(null);
    else if (JSON.stringify(next) !== JSON.stringify(install)) setInstall(next);
  }, [install, state, tookHold, movedOn, setInstall]);

  // Not connected, and no install it could be restarting for.
  if (!state && (!install || install.done)) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Update Dispatch</CardTitle>
          <CardDescription>
            Click the Dispatch icon in your Mac’s menu bar, then choose{" "}
            <strong>Check for Updates</strong>. To receive updates
            automatically, make sure{" "}
            <strong>Install Updates Automatically</strong> is enabled.
          </CardDescription>
          {!isPending && (
            <p className="text-body-md text-muted-foreground">
              While Dispatch is open on the Mac, you can also check for and
              install updates here.
            </p>
          )}
        </CardHeader>
      </Card>
    );
  }

  const startCheck = () => {
    setInstall(null);
    void feedback.run(() => action.mutateAsync("check"), {
      pendingLabel: "Checking for updates…",
    });
  };

  const startInstall = async () => {
    const target = state?.availableVersion;
    const retrying = Boolean(state?.error) || state?.phase === "error";
    // A refused request is the dialog's to show.
    await action.mutateAsync("install");
    if (target && state)
      setInstall({
        target,
        from: state.version,
        installing: false,
        retrying,
      });
  };

  const current = cardState({
    state,
    install,
    checking: feedback.state.phase === "pending",
    checkFailed:
      feedback.state.phase === "failed" ? feedback.state.label : null,
    startCheck,
    confirm: () => setConfirming(true),
  });
  const waiting =
    connection === "disconnected" &&
    (state?.phase === "installing" || state?.phase === "downloading");
  const view = waiting
    ? {
        ...current,
        key: "waiting-restart",
        title: "Waiting for Dispatch to restart",
      }
    : current;
  const available = state?.availableVersion;
  const crossing = isMajorCrossing(state?.version, available);
  // The server's last check may describe the same release; use its date and
  // link only when the tags agree.
  const snapshotRelease = cached?.snapshot?.latestRelease;
  const release =
    snapshotRelease && sameVersion(snapshotRelease.tag, available)
      ? snapshotRelease
      : null;

  return (
    <SettingsGroup title="Dispatch update">
      <UpdateCard
        state={view}
        buttonLabels={[
          "Check for updates",
          "Try again",
          ...(available ? [`Update to ${available}`] : []),
        ]}
        corner={
          view.key === "available" || view.key === "failed" ? (
            <IconButton
              label="Check for updates"
              onClick={startCheck}
              data-testid="mac-app-check-button"
            >
              <RefreshCw aria-hidden="true" />
            </IconButton>
          ) : null
        }
      />
      {view.key === "available" && state && available && crossing && (
        <Panel>
          <MajorUpdateDetails
            target={available}
            current={state.version}
            publishedAt={release?.publishedAt}
            url={release?.url}
          />
        </Panel>
      )}
      {state && (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          tone="primary"
          title={
            <>
              Install Dispatch{" "}
              <span className="font-mono">{state.availableVersion}</span>?
            </>
          }
          description={
            crossing ? (
              <V2UpdateFacts />
            ) : (
              "Dispatch restarts and is unavailable for about a minute."
            )
          }
          confirmLabel="Install and restart"
          errorTitle="Couldn’t start the update."
          onConfirm={startInstall}
        />
      )}
    </SettingsGroup>
  );
}

/** The card's one state, from what the Mac app last said. */
function cardState({
  state,
  install,
  checking,
  checkFailed,
  startCheck,
  confirm,
}: {
  state: MacAppUpdateState | null;
  install: Install | null;
  checking: boolean;
  checkFailed: string | null;
  startCheck: () => void;
  confirm: () => void;
}): UpdateCardState {
  const check = {
    label: "Check for updates",
    onClick: startCheck,
    variant: "secondary" as const,
    testId: "mac-app-check-button",
  };
  const retry = { label: "Try again", onClick: startCheck };
  // The install under way, and whether one has just landed.
  const updated = Boolean(
    install &&
    state &&
    (install.done ||
      (state.phase === "idle" &&
        !state.error &&
        state.version !== install.from))
  );
  const pending = install && !install.done && !updated ? install : null;
  const target = pending?.target ?? state?.availableVersion ?? "the update";
  const updating = {
    label: target === "the update" ? "Updating…" : `Update to ${target}`,
    disabled: true,
    testId: "mac-app-install-button",
  };
  if (!state)
    return {
      key: install?.installing ? "restarting" : "disconnected",
      title: install?.installing
        ? "Restarting Dispatch…"
        : "Update status unavailable",
      line: install?.installing
        ? "Waiting for the Mac app"
        : "Open Dispatch on your Mac to continue",
      tone: "info",
      bar: install?.installing ? {} : null,
      button: updating,
    };
  const name = `Dispatch ${state.version}`;
  if (state.phase === "recovery")
    return {
      key: "recovery",
      title: "Update didn’t finish",
      line: "Choose Retry Update Recovery in the Mac menu bar",
      error: state.error,
      tone: "danger",
      button: null,
    };
  if (state.phase === "installing" && state.progress?.step === "rollback")
    return {
      key: "restoring",
      title: "Restoring Dispatch",
      line: "Restoring service",
      tone: "info",
      bar: {},
      button: updating,
    };
  if (state.phase === "downloading")
    return {
      key: "downloading",
      title: `Downloading ${target}`,
      line: progressLine(state),
      tone: "info",
      bar: { percent: state.progress?.percent },
      button: updating,
    };
  if (state.phase === "installing")
    return {
      key: "installing",
      title: `Installing ${target}`,
      line: progressLine(state),
      tone: "info",
      bar: { percent: state.progress?.percent },
      button: updating,
    };
  if (checking || state.phase === "checking")
    return {
      key: "checking",
      title: name,
      line: "Checking for updates…",
      tone: "info",
      bar: {},
      button: { ...check, pending: true },
    };
  if (checkFailed)
    return {
      key: "check-failed",
      title: name,
      line: `Couldn’t check · ${checkFailed}`,
      tone: "danger",
      button: retry,
    };
  const stuck = pending?.installing
    ? `Dispatch is still ${state.version}`
    : null;
  // While retrying, the error on show is the last attempt's: it reads as
  // starting, like a first attempt.
  const error = pending?.retrying
    ? null
    : (state.error ?? (state.phase === "error" ? "Try again" : stuck));
  if (error) {
    // The web retries through its own action. Keep diagnostics intact while
    // matching the actionable recovery instruction to the button on this card.
    const retryError = state.error?.replace(
      /Retry Update Recovery(?: in the Mac menu bar)?/g,
      "Try again"
    );
    return {
      key: "failed",
      title: "Update didn’t finish",
      line: state.error ? retryError! : error,
      error: retryError,
      tone: "danger",
      button: state.availableVersion
        ? { label: "Try again", onClick: confirm }
        : retry,
    };
  }
  if (updated && !state.availableVersion)
    return {
      key: "updated",
      title: `Updated to ${state.version}`,
      line: "Up to date",
      tone: "success",
      button: check,
    };
  if (state.availableVersion)
    return {
      key: "available",
      title: "Update available",
      line: pending
        ? "Starting update…"
        : `${state.availableVersion} · you have ${state.version}`,
      tone: "info",
      bar: pending ? {} : null,
      button: {
        label: `Update to ${state.availableVersion}`,
        onClick: confirm,
        disabled: Boolean(pending),
        testId: "mac-app-install-button",
      },
    };
  return {
    key: "idle",
    title: name,
    line: state.checkedAt
      ? `Up to date · checked ${formatRelativeTime(state.checkedAt)}`
      : state.automatic
        ? "Updates install automatically"
        : "Automatic updates are off",
    tone: state.checkedAt ? "success" : "neutral",
    button: check,
  };
}

const STEP_LABELS = {
  download: "Downloading",
  extract: "Extracting",
  prepare: "Preparing server",
  stop: "Stopping server",
  backup: "Backing up state",
  verify: "Verifying backup",
  replace: "Replacing app",
  start: "Starting server",
  health: "Checking readiness",
  "restore-service": "Restoring service",
  rollback: "Restoring Dispatch",
} as const;
function progressLine(state: MacAppUpdateState): string {
  const step =
    state.progress?.step ??
    (state.phase === "downloading" ? "download" : "prepare");
  if (step === "rollback") return STEP_LABELS[step];
  const percent = state.progress?.percent;
  return `Step ${MAC_APP_UPDATE_STEPS.indexOf(step) + 1} of ${MAC_APP_UPDATE_STEPS.length} · ${STEP_LABELS[step]}${percent != null ? ` · ${Math.round(percent)}%` : ""}`;
}
