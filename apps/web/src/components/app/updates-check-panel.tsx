import { useEffect, useState } from "react";
import {
  UpdateProgressCard,
  type UpdateProgressView,
} from "./update-progress-card";
import { updateClock } from "@/lib/mac-update-progress";
import { RefreshCw } from "lucide-react";

import { SettingsGroup } from "@/components/app/settings-layout";
import { IconButton } from "@/components/ui/icon-button";
import type { ReleaseInfoSnapshot } from "@/hooks/use-cached-release-info";
import type {
  ReleaseInfo,
  ReleaseJob,
  ReleaseProgress,
} from "@/hooks/use-release-stream";
import { formatShortDateTime } from "@/lib/format";
import {
  cleanError,
  formatInlineProgress,
  formatProgressLabel,
  isMajorCrossing,
  progressPercent,
} from "./release-utils";
import { Panel } from "@/components/ui/card";
import { MajorUpdateDetails } from "./major-update-details";
import { UpdateCard, type UpdateCardState } from "./update-card";
import { V2UpdateConfirmDialog } from "./v2-update-confirm-dialog";

type UpdatesCheckPanelProps = {
  waitingForRestart?: boolean;
  currentTag: string | null;
  /** The release just installed from here, if that is what is running. */
  updatedTag: string | null;
  releaseUrl: string | null;
  updateJob: ReleaseJob | null;
  infoLoading: boolean;
  infoProgress: ReleaseProgress | null;
  infoError: string | null;
  lastCheckMessage: string | null;
  displayInfo: ReleaseInfo | ReleaseInfoSnapshot | null;
  updateStarting?: boolean;
  updateError: string | null;
  onCheckForUpdates: () => void;
  onUpdate: (tag: string) => void | Promise<void>;
  /** Clear a finished or failed job. */
  onDismiss: () => void;
};

const DOWNLOAD_STEPS = [
  "starting-update",
  "fetching-tags",
  "preparing-artifact",
  "downloading-artifact",
];

/** Where a running update job stands, as one card state. */
function jobState(job: ReleaseJob, onRetry: () => void): UpdateCardState {
  const tag = job.tag ?? "the update";
  const updating = {
    label: job.tag ? `Update to ${tag}` : "Updating…",
    disabled: true,
    testId: "update-button",
  };
  const progress = job.progress;
  const shortLabels: Record<string, string> = {
    "validating-artifact":
      progress?.totalSteps === 2 ? "Preparing recovery" : "Checking package",
    "extracting-artifact": "Installing",
    "verifying-runtime": "Checking runtime",
    "recording-release": "Recording version",
    "restarting-service": "Checking readiness",
  };
  const label = progress
    ? (shortLabels[progress.step] ?? progress.label)
    : null;
  const stepLabel = (label: string) =>
    progress?.stepNumber && progress.totalSteps
      ? `Step ${progress.stepNumber} of ${progress.totalSteps} · ${label}`
      : label;
  if (job.phase === "failed")
    return {
      key: "failed",
      title: "Update didn’t finish",
      line: job.error ? cleanError(job.error) : "Open Details for the log",
      error: job.error ? cleanError(job.error) : null,
      tone: "danger",
      button: { label: "Try again", onClick: onRetry },
    };
  if (job.phase === "done")
    return {
      key: "done",
      title: `Updated to ${tag}`,
      line: "Reloading…",
      tone: "success",
      button: updating,
    };
  if (job.phase === "restarting")
    return {
      key: "restarting",
      title: "Restarting Dispatch…",
      line: stepLabel(label ?? "Checking readiness"),
      tone: "info",
      bar: {},
      button: updating,
    };
  const step = job.progress?.step ?? "starting-update";
  if (DOWNLOAD_STEPS.includes(step)) {
    const percent = progressPercent(job.progress);
    return {
      key: "downloading",
      title:
        percent === null
          ? `Downloading ${tag}`
          : `Downloading ${tag} · ${Math.round(percent)}%`,
      line:
        percent === null
          ? (job.progress?.label ?? "Preparing")
          : (formatProgressLabel(job)?.split(" · ")[1] ?? "Preparing"),
      tone: "info",
      bar: { percent },
      button: updating,
    };
  }
  return {
    key: "installing",
    title: `Installing ${tag}`,
    line: stepLabel(label ?? "Preparing install"),
    tone: "info",
    bar: {},
    button: updating,
  };
}

/**
 * The Updates card: checking, the offer, and the whole update through the
 * restart, in one place at one height.
 */
export function UpdatesCheckPanel({
  waitingForRestart = false,
  currentTag,
  updatedTag,
  releaseUrl,
  updateJob,
  infoLoading,
  infoProgress,
  infoError,
  lastCheckMessage,
  displayInfo,
  updateStarting = false,
  updateError,
  onCheckForUpdates,
  onUpdate,
  onDismiss,
}: UpdatesCheckPanelProps): JSX.Element {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!updateJob) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [updateJob]);
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const latest = displayInfo?.updateAvailable ? displayInfo.latestTag : null;
  const target = latest ?? updateJob?.tag;

  const update = (tag: string) => {
    // The running tag: after a reload there may be no release info yet.
    if (isMajorCrossing(currentTag ?? displayInfo?.currentTag, tag))
      setConfirmTag(tag);
    else void onUpdate(tag);
  };
  const name = currentTag ? `Dispatch ${currentTag}` : "Dispatch";
  const check = { label: "Check for updates", onClick: onCheckForUpdates };

  let state: UpdateCardState;
  // The same for a first attempt and a retry: nothing of a failure carries over.
  const starting = (tag: string): UpdateCardState => ({
    key: "available",
    title: "Update available",
    line: "Starting update…",
    tone: "info",
    bar: {},
    button: {
      label: `Update to ${tag}`,
      disabled: true,
      testId: "update-button",
    },
  });
  const retryTag =
    updateJob?.phase === "failed" && updateStarting ? updateJob.tag : null;
  if (retryTag) {
    state = starting(retryTag);
  } else if (updateJob) {
    state = jobState(updateJob, () => {
      // The failed job stays on the card until the retry replaces it.
      if (updateJob.tag) update(updateJob.tag);
      else {
        onDismiss();
        onCheckForUpdates();
      }
    });
    // A retry the server refused is a failure again.
    if (state.key === "failed" && updateError)
      state = { ...state, line: updateError, error: updateError };
  } else if (updateError) {
    state = {
      key: "start-failed",
      title: "Update didn’t finish",
      line: updateError,
      error: updateError,
      tone: "danger",
      button: latest
        ? { label: "Try again", onClick: () => update(latest) }
        : check,
    };
  } else if (infoLoading) {
    state = {
      key: "checking",
      title: name,
      line: formatInlineProgress(infoProgress) ?? "Checking for updates…",
      tone: "info",
      bar: { percent: progressPercent(infoProgress) },
      button: { ...check, pending: true, variant: "secondary" },
    };
  } else if (infoError) {
    state = {
      key: "check-failed",
      title: name,
      line: `Couldn’t check · ${infoError}`,
      tone: "danger",
      button: { label: "Try again", onClick: onCheckForUpdates },
    };
  } else if (latest && updateStarting) {
    state = starting(latest);
  } else if (latest) {
    const published = displayInfo?.latestRelease?.publishedAt;
    state = {
      key: "available",
      title: "Update available",
      line: `${latest}${published ? ` · ${formatShortDateTime(published)}` : ""}`,
      tone: "info",
      button: {
        label: `Update to ${latest}`,
        onClick: () => update(latest),
        testId: "update-button",
      },
    };
  } else if (updatedTag) {
    state = {
      key: "updated",
      title: `Updated to ${updatedTag}`,
      line: "Up to date",
      tone: "success",
      button: { ...check, variant: "secondary" },
    };
  } else {
    state = {
      key: "idle",
      title: name,
      line: lastCheckMessage ?? "Not checked yet",
      tone: lastCheckMessage ? "success" : "neutral",
      button: { ...check, variant: "secondary" },
    };
  }

  if (
    waitingForRestart &&
    state.bar &&
    updateJob &&
    updateJob.phase !== "failed" &&
    updateJob.phase !== "done"
  ) {
    state = {
      ...state,
      key: "waiting-restart",
      title: "Restarting Dispatch",
      line: `Reconnecting · ${updateClock(now - Date.parse(updateJob.startedAt))}`,
      button: null,
    };
  }
  const active = updateJob && !["failed", "done"].includes(updateJob.phase);
  const jobProgress: UpdateProgressView | null = active
    ? {
        phase:
          waitingForRestart || updateJob.phase === "restarting"
            ? "down"
            : state.key === "downloading"
              ? "download"
              : "prepare",
        title: "Updating Dispatch",
        from: currentTag ?? "Dispatch",
        target: updateJob.tag ?? "update",
        status: waitingForRestart ? "Restarting · reconnecting" : state.title,
        detail: waitingForRestart ? "Reconnecting" : state.line,
        elapsed: updateClock(now - Date.parse(updateJob.startedAt)),
        ...(state.key === "downloading" &&
        typeof state.bar?.percent === "number"
          ? { percent: state.bar.percent }
          : {}),
        tint: "info",
        results: [],
      }
    : null;
  const notes =
    state.key === "available"
      ? displayInfo?.latestRelease?.url
      : state.key === "updated"
        ? releaseUrl
        : null;

  return (
    <SettingsGroup title="Dispatch update">
      {jobProgress ? (
        <UpdateProgressCard view={jobProgress} onDone={onDismiss} />
      ) : (
        <UpdateCard
          state={state}
          buttonLabels={[
            "Check for updates",
            "Try again",
            ...(target ? [`Update to ${target}`] : []),
          ]}
          log={updateJob?.log.filter(
            (line) => line.trim() !== "DISPATCH_RESTARTING"
          )}
          extra={
            notes ? (
              <a
                href={notes}
                target="_blank"
                rel="noopener noreferrer"
                className="shrink-0 text-body-sm text-info hover:underline"
              >
                What’s new
              </a>
            ) : null
          }
          corner={
            ["available", "failed", "start-failed"].includes(state.key) ? (
              <IconButton
                label="Check for updates"
                disabled={updateStarting}
                onClick={() => {
                  onDismiss();
                  onCheckForUpdates();
                }}
              >
                <RefreshCw aria-hidden="true" />
              </IconButton>
            ) : null
          }
        />
      )}
      {state.key === "available" &&
        latest &&
        isMajorCrossing(currentTag ?? displayInfo?.currentTag, latest) && (
          // The card carries the release date and link.
          <Panel>
            <MajorUpdateDetails
              target={latest}
              current={currentTag ?? displayInfo?.currentTag ?? null}
            />
          </Panel>
        )}
      <V2UpdateConfirmDialog
        tag={confirmTag}
        onClose={() => setConfirmTag(null)}
        onConfirm={onUpdate}
      />
    </SettingsGroup>
  );
}
