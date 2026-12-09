import { useState } from "react";
import { ArrowDownToLine } from "lucide-react";
import type { MacAppUpdateState } from "@dispatch/shared";

import {
  ActionFeedbackBar,
  ActionFeedbackStatus,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  useMacAppUpdate,
  useMacAppUpdateAction,
} from "@/hooks/use-mac-app-update";
import { formatRelativeTime } from "@/lib/format";
import { isV2Crossing } from "./release-utils";
import { V2UpdateFacts } from "./v2-update-confirm-dialog";

const PROGRESS: Partial<Record<MacAppUpdateState["phase"], string>> = {
  checking: "Checking for updates…",
  downloading: "Downloading update…",
  installing: "Installing update. Dispatch will restart…",
};

/**
 * Updates for a server run by the macOS app. The menu bar app owns Sparkle; this
 * card relays check and install requests to it while it is connected.
 */
export function MacAppUpdatesCard(): JSX.Element {
  const { data, isPending } = useMacAppUpdate();
  const action = useMacAppUpdateAction();
  const [confirming, setConfirming] = useState(false);
  const state = data?.connected ? data.state : null;

  const progressLabel = state ? PROGRESS[state.phase] : undefined;
  const serverFeedback: ActionFeedbackState = !state
    ? { phase: "idle" }
    : progressLabel
      ? { phase: "progress", label: progressLabel }
      : state.phase === "error" || state.error
        ? {
            phase: "failed",
            label: state.error ?? "Couldn’t update Dispatch.",
          }
        : state.phase === "idle" && state.checkedAt && !state.availableVersion
          ? {
              phase: "done",
              label: `Up to date · checked ${formatRelativeTime(state.checkedAt)}`,
            }
          : { phase: "idle" };

  const serverVersion = state
    ? `${state.phase}:${state.checkedAt ?? ""}:${state.availableVersion ?? ""}:${state.error ?? ""}`
    : null;

  const feedback = useActionFeedback({
    server: serverFeedback,
    holdPendingUntilServer: true,
    serverVersion,
  });

  if (!state) {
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

  const crossing = isV2Crossing(state.version, state.availableVersion);
  const idle = state.phase === "idle" || state.phase === "error";
  const busy = feedback.isBusy || !idle;
  const installing =
    state.phase === "installing" ||
    state.phase === "downloading" ||
    (feedback.state.phase === "pending" &&
      feedback.state.label === PROGRESS.downloading);

  const startCheck = () => {
    void feedback.run(() => action.mutateAsync("check"), {
      pendingLabel: "Checking for updates…",
      retryLabel: "Try again",
    });
  };

  const startInstall = async () => {
    let failed: unknown = null;
    await feedback.run(
      async () => {
        try {
          return await action.mutateAsync("install");
        } catch (error) {
          failed = error;
          throw error;
        }
      },
      {
        pendingLabel: PROGRESS.downloading!,
        retryLabel: "Try again",
      }
    );
    if (failed) {
      feedback.reset();
      throw failed;
    }
  };

  const failureMessage =
    feedback.state.phase === "failed" ? feedback.state.label : state.error;

  return (
    <Card>
      <CardHeader className="gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Update Dispatch</CardTitle>
          <CardDescription>
            The Dispatch app on your Mac installs updates.{" "}
            {state.automatic
              ? "It installs them automatically."
              : "Automatic updates are off. Turn them on from its menu bar icon."}
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            size="sm"
            onClick={startCheck}
            disabled={busy}
            className="self-start text-muted-foreground hover:text-foreground"
            data-testid="mac-app-check-button"
          >
            Check for updates
          </Button>
          {feedback.state.phase !== "failed" && (
            <ActionFeedbackStatus
              state={feedback.state}
              className="text-body-md"
              data-testid="mac-app-status"
            />
          )}
        </div>

        {feedback.isBusy && (
          <ActionFeedbackBar
            state={feedback.state}
            label={
              feedback.state.phase === "pending" ||
              feedback.state.phase === "progress"
                ? feedback.state.label
                : "Updating Dispatch"
            }
            className="max-w-[40rem]"
          />
        )}

        {state.phase === "recovery" && (
          <Alert title="The last update didn’t finish.">
            On the Mac, open the Dispatch menu bar icon and choose{" "}
            <strong>Retry Update Recovery</strong>.
          </Alert>
        )}
        {failureMessage && !confirming && (
          <Alert
            title="Couldn’t update Dispatch."
            error={failureMessage}
            action={{
              label: "Try again",
              onClick:
                feedback.state.phase === "failed" && feedback.state.onRetry
                  ? feedback.state.onRetry
                  : state.availableVersion
                    ? () => setConfirming(true)
                    : startCheck,
              disabled: busy,
            }}
          />
        )}

        {state.availableVersion && !installing && (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <ArrowDownToLine className="h-4 w-4 text-info" />
              <span className="text-body-md text-foreground">
                <span className="font-mono font-semibold">
                  {state.availableVersion}
                </span>{" "}
                available · you have{" "}
                <span className="font-mono">{state.version}</span>
              </span>
            </div>
            <Button
              variant="primary"
              className="self-start"
              disabled={busy}
              onClick={() => setConfirming(true)}
              data-testid="mac-app-install-button"
            >
              Install {state.availableVersion} and restart
            </Button>
          </div>
        )}
      </CardHeader>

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
            "The Mac app downloads the update, stops this server, installs it and starts it again. Dispatch is unavailable for about a minute."
          )
        }
        confirmLabel="Install and restart"
        errorTitle="Couldn’t start the update."
        onConfirm={startInstall}
      />
    </Card>
  );
}
