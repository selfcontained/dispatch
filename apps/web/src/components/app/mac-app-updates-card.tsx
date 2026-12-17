import { useUiStreamConnection } from "@/hooks/use-ui-stream-connection";
import { useEffect, useState } from "react";
import { useAtom } from "jotai";
import { atomWithLocalStorage } from "@/lib/store";
import {
  deriveMacUpdateProgress,
  matchingRecovery,
  isTerminalRecovery,
  type MacUpdateAttempt,
} from "@/lib/mac-update-progress";
import {
  UpdateProgressCard,
  type UpdateProgressView,
} from "./update-progress-card";

import { RefreshCw } from "lucide-react";
import type { MacAppUpdateState } from "@dispatch/shared";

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

const dismissedResultAtom = atomWithLocalStorage<string | null>(
  "dispatch:updates:dismissed-mac-result",
  null,
  {
    validate: (value): value is string | null =>
      value === null || typeof value === "string",
  }
);
const dismissedErrorAtom = atomWithLocalStorage<string | null>(
  "dispatch:updates:dismissed-mac-error",
  null
);
const nativeErrorKey = (state: MacAppUpdateState | null | undefined) =>
  state?.error
    ? JSON.stringify([state.version, state.checkedAt, state.error])
    : null;

/** The install under way, kept across the restart (and reload) that ends it. */
const INSTALL_KEY = "dispatch:updates:mac-app-install";

type Install = MacUpdateAttempt;

function readInstall(): Install | null {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(INSTALL_KEY) ?? "null"
    );
    return value &&
      typeof value === "object" &&
      typeof (value as Install).target === "string" &&
      typeof (value as Install).from === "string" &&
      typeof (value as Install).installing === "boolean"
      ? (value as Install)
      : null;
  } catch {
    return null;
  }
}

const installAtom = atomWithLocalStorage<Install | null>(
  "dispatch:updates:mac-app-attempt",
  null,
  {
    validate: (value): value is Install | null =>
      value === null ||
      (typeof value === "object" &&
        value !== null &&
        typeof (value as Install).target === "string" &&
        typeof (value as Install).from === "string" &&
        typeof (value as Install).startedAt === "number" &&
        Number.isFinite((value as Install).startedAt)),
  }
);
function useInstall() {
  const [install, set] = useAtom(installAtom);
  // Import the old session-only attempt once, then stop writing the old key.
  useEffect(() => {
    const legacy = readInstall();
    try {
      sessionStorage.removeItem(INSTALL_KEY);
    } catch {
      /* Storage can be disabled. */
    }
    if (!install && legacy) set({ ...legacy, startedAt: Date.now() });
    // The migration intentionally runs once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return [install, set] as const;
}

/**
 * Updates for a server run by the macOS app. The menu bar app owns Sparkle; this
 * card relays check and install requests to it while it is connected.
 */
export function MacAppUpdatesCard({
  serverVersion,
}: { serverVersion?: string | null } = {}): JSX.Element {
  const { data, isPending } = useMacAppUpdate();
  const connection = useUiStreamConnection();
  const { data: cached } = useCachedReleaseInfo();
  const action = useMacAppUpdateAction();
  const [confirming, setConfirming] = useState(false);
  const [install, setInstall] = useInstall();
  const [dismissedId, setDismissedId] = useAtom(dismissedResultAtom);
  const [dismissedError, setDismissedError] = useAtom(dismissedErrorAtom);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const recovery = matchingRecovery(data, install);
    const active =
      data?.state?.phase === "installing" ||
      data?.state?.phase === "downloading";
    if (!install) {
      if (
        active &&
        !(recovery && isTerminalRecovery(recovery) && recovery.serviceRestored)
      )
        setInstall({
          target:
            data?.state?.availableVersion ?? data?.state?.version ?? "Dispatch",
          from: data?.state?.version ?? "Dispatch",
          installing: data?.state?.phase === "installing",
          startedAt: Date.now(),
          transactionId: recovery?.id,
        });
      return;
    }
    const finished =
      Boolean(
        recovery &&
        isTerminalRecovery(recovery) &&
        (recovery.serviceRestored || recovery.phase === "recoveryRequired")
      ) || Boolean(data?.state?.error && !install.retrying);
    const next = {
      ...install,
      offlineAt:
        connection === "disconnected"
          ? (install.offlineAt ?? Date.now())
          : install.offlineAt,
      transactionId: install.transactionId ?? recovery?.id,
      finishedAt: finished
        ? (install.finishedAt ?? Date.now())
        : install.finishedAt,
      installing: install.installing || data?.state?.phase === "installing",
      started: install.started || active,
      retrying: install.retrying && Boolean(data?.state?.error),
    };
    if (JSON.stringify(next) !== JSON.stringify(install)) setInstall(next);
  }, [connection, data, install, setInstall]);
  const progressView = deriveMacUpdateProgress({
    snapshot: data,
    attempt: install,
    disconnected: connection === "disconnected",
    now,
    serverVersion,
    dismissedId,
  });
  const reportedState =
    !data?.connected && data?.state?.phase === "downloading"
      ? null
      : (data?.state ?? null);

  const state =
    reportedState?.error && nativeErrorKey(reportedState) === dismissedError
      ? { ...reportedState, phase: "idle" as const, error: null }
      : reportedState;
  const feedback = useActionFeedback({
    holdPendingUntilServer: true,
    serverVersion: state
      ? `${state.phase}:${state.checkedAt ?? ""}:${state.availableVersion ?? ""}:${state.error ?? ""}`
      : null,
  });

  // Not connected, and no install it could be restarting for.
  if (!progressView && !state && (!install || install.done)) {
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
    if (data?.recovery) setDismissedId(data.recovery.id);
    setDismissedError(nativeErrorKey(data?.state));
    void feedback.run(() => action.mutateAsync("check"), {
      pendingLabel: "Checking for updates…",
    });
  };

  const startInstall = async () => {
    const target = state?.availableVersion;
    const retrying =
      Boolean(data?.state?.error) || data?.state?.phase === "error";
    // A refused request is the dialog's to show.
    await action.mutateAsync("install");
    if (target && state)
      setInstall({
        target,
        from: state.version,
        installing: false,
        retrying,
        startedAt: Date.now(),
        ...(data?.recovery && !isTerminalRecovery(data.recovery)
          ? { transactionId: data.recovery.id }
          : { previousId: data?.recovery?.id }),
      });
  };

  const current = cardState({
    state,
    checking: feedback.state.phase === "pending",
    checkFailed:
      feedback.state.phase === "failed" ? feedback.state.label : null,
    startCheck,
    confirm: () => setConfirming(true),
  });
  const view = current;
  const restingView: UpdateProgressView | null =
    state &&
    (view.key === "available" || view.key === "idle" || view.key === "checking")
      ? {
          phase: state.availableVersion ? "idle" : "current",
          title: view.key === "checking" ? "Checking for updates…" : view.title,
          from: state.version,
          target: state.availableVersion ?? state.version,
          status: view.line,
          detail: "",
          elapsed: "",
          tint: state.availableVersion ? "info" : "neutral",
          results: [],
        }
      : null;
  const displayedProgress =
    view.key === "checking" ? restingView : (progressView ?? restingView);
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
      {displayedProgress ? (
        <UpdateProgressCard
          view={displayedProgress}
          checkPending={view.key === "checking"}
          onDone={() => {
            if (progressView?.resultId) setDismissedId(progressView.resultId);
            setDismissedError(nativeErrorKey(data?.state));
            setInstall(null);
          }}
          onCheck={startCheck}
          onUpdate={() => setConfirming(true)}
        />
      ) : (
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
      )}
      {!progressView &&
        view.key === "available" &&
        state &&
        available &&
        crossing && (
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
  checking,
  checkFailed,
  startCheck,
  confirm,
}: {
  state: MacAppUpdateState | null;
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
  if (!state)
    return {
      key: "disconnected",
      title: "Update status unavailable",
      line: "Open Dispatch on your Mac to continue",
      tone: "neutral",
      button: null,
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
  const error = state.error ?? (state.phase === "error" ? "Try again" : null);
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
  if (state.availableVersion)
    return {
      key: "available",
      title: "Update available",
      line: `${state.availableVersion} · you have ${state.version}`,
      tone: "info",
      button: {
        label: `Update to ${state.availableVersion}`,
        onClick: confirm,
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
