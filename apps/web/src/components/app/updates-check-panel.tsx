import { useState } from "react";
import { ArrowDownToLine, ExternalLink } from "lucide-react";

import { SettingsGroup } from "@/components/app/settings-layout";
import {
  ActionFeedbackBar,
  ActionFeedbackStatus,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import type { ReleaseInfoSnapshot } from "@/hooks/use-cached-release-info";
import type { ReleaseInfo, ReleaseProgress } from "@/hooks/use-release-stream";
import { formatShortDateTime } from "@/lib/format";
import {
  formatInlineProgress,
  isV2Crossing,
  progressPercent,
} from "./release-utils";
import { V2UpdateConfirmDialog } from "./v2-update-confirm-dialog";

type UpdatesCheckPanelProps = {
  infoLoading: boolean;
  infoProgress: ReleaseProgress | null;
  infoError: string | null;
  lastCheckMessage: string | null;
  displayInfo: ReleaseInfo | ReleaseInfoSnapshot | null;
  updateStarting?: boolean;
  updateError: string | null;
  onCheckForUpdates: () => void;
  onUpdate: (tag: string) => void | Promise<void>;
};

/**
 * The check-for-updates control and everything it reveals: inline progress,
 * errors, and — when a newer release exists — the update button.
 */
export function UpdatesCheckPanel({
  infoLoading,
  infoProgress,
  infoError,
  lastCheckMessage,
  displayInfo,
  updateStarting = false,
  updateError,
  onCheckForUpdates,
  onUpdate,
}: UpdatesCheckPanelProps): JSX.Element {
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const crossing = isV2Crossing(
    displayInfo?.currentTag,
    displayInfo?.latestTag
  );

  const checkState: ActionFeedbackState = infoLoading
    ? {
        phase: "progress",
        label: formatInlineProgress(infoProgress) ?? "Checking for updates…",
        percent: progressPercent(infoProgress),
      }
    : lastCheckMessage
      ? { phase: "done", label: lastCheckMessage }
      : { phase: "idle" };

  const applyState: ActionFeedbackState =
    updateStarting && displayInfo?.latestTag
      ? {
          phase: "pending",
          label: `Starting update to ${displayInfo.latestTag}…`,
        }
      : { phase: "idle" };

  return (
    <SettingsGroup title="Dispatch update">
      <Panel className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            size="sm"
            onClick={onCheckForUpdates}
            disabled={infoLoading || updateStarting}
            className="self-start text-muted-foreground hover:text-foreground"
          >
            Check for updates
          </Button>
          <ActionFeedbackStatus
            state={checkState}
            className="text-body-md"
            data-testid="updates-check-status"
          />
        </div>

        {infoLoading && (
          <ActionFeedbackBar
            state={checkState}
            label="Checking for updates"
            className="max-w-[40rem]"
          />
        )}

        {infoError && (
          <Alert
            title="Couldn’t check for updates."
            error={infoError}
            action={{
              label: "Try again",
              onClick: onCheckForUpdates,
              disabled: infoLoading || updateStarting,
            }}
          />
        )}

        {displayInfo && (
          <>
            {displayInfo.updateAvailable && displayInfo.latestTag ? (
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <ArrowDownToLine className="h-4 w-4 text-info" />
                  <span className="text-body-md text-foreground">
                    <span className="font-mono font-semibold">
                      {displayInfo.latestTag}
                    </span>{" "}
                    available
                  </span>
                  {displayInfo.latestRelease?.publishedAt && (
                    <span className="text-body-sm text-muted-foreground">
                      ·{" "}
                      {formatShortDateTime(
                        displayInfo.latestRelease.publishedAt
                      )}
                    </span>
                  )}
                </div>

                {displayInfo.latestRelease?.url && (
                  <a
                    href={displayInfo.latestRelease.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 self-start text-body-sm text-info hover:underline"
                  >
                    <ExternalLink className="h-3 w-3" />
                    View release on GitHub
                  </a>
                )}

                {updateError && (
                  <Alert
                    title="Couldn’t start the update."
                    error={updateError}
                    action={{
                      label: "Try again",
                      onClick: () => {
                        const tag = displayInfo.latestTag!;
                        if (crossing) setConfirmTag(tag);
                        else void onUpdate(tag);
                      },
                      disabled: updateStarting,
                    }}
                  />
                )}

                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button
                    variant="primary"
                    className="self-start"
                    disabled={updateStarting}
                    onClick={() => {
                      const tag = displayInfo.latestTag!;
                      if (crossing) setConfirmTag(tag);
                      else void onUpdate(tag);
                    }}
                    data-testid="update-button"
                  >
                    Update to {displayInfo.latestTag}
                  </Button>
                  <ActionFeedbackStatus
                    state={applyState}
                    className="text-body-md"
                    data-testid="update-start-status"
                  />
                </div>

                {updateStarting && (
                  <ActionFeedbackBar
                    state={applyState}
                    label={`Starting update to ${displayInfo.latestTag}`}
                    className="max-w-[40rem]"
                  />
                )}
              </div>
            ) : null}
          </>
        )}
      </Panel>
      <V2UpdateConfirmDialog
        tag={confirmTag}
        onClose={() => setConfirmTag(null)}
        onConfirm={onUpdate}
      />
    </SettingsGroup>
  );
}
