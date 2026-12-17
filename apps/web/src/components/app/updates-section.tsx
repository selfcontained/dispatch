import { useUiStreamConnection } from "@/hooks/use-ui-stream-connection";
import { MacAppUpdatesCard } from "@/components/app/mac-app-updates-card";
import { UpdatesCheckPanel } from "@/components/app/updates-check-panel";
import { UpdatesPreferences } from "@/components/app/updates-preferences";
import { UpdatesReloadCard } from "@/components/app/updates-reload-card";
import { UpdatesVersionCard } from "@/components/app/updates-version-card";
import type { UseReleaseStreamResult } from "@/hooks/use-release-stream";
import { useReleaseUpdates } from "@/hooks/use-release-updates";
import { Alert } from "@/components/ui/alert";
import { LoadError } from "@/components/ui/async-boundary";
import { LoadingSkeleton } from "@/components/ui/skeleton";

type UpdatesSectionProps = {
  stream: UseReleaseStreamResult;
};

export function UpdatesSection({ stream }: UpdatesSectionProps): JSX.Element {
  const connection = useUiStreamConnection();
  const {
    status,
    infoProgress,

    versionInfo,
    versionInfoRefreshing,
    versionInfoError,
    retryVersionInfo,
    notesExpanded,
    setNotesExpanded,
    channel,
    channelStatus,
    autoUpdateMode,
    autoUpdateStatus,
    infoLoading,
    infoError,
    updateStarting,
    updateError,
    preferencesError,
    lastCheckMessage,

    displayInfo,

    updateJob,
    updatedTag,

    handleAutoUpdateModeChange,
    handleChannelChange,
    handleCheckForUpdates,
    handleUpdate,
    handleReload,
    handleClearCacheAndReload,
    handleDismiss,
  } = useReleaseUpdates(stream);

  return (
    <div className="space-y-8">
      {!versionInfo ? (
        versionInfoError ? (
          <LoadError
            thing="update settings"
            error={versionInfoError}
            onRetry={retryVersionInfo}
          />
        ) : (
          <LoadingSkeleton
            label="Loading update settings…"
            rowClassName="h-16"
            rows={2}
          />
        )
      ) : versionInfo.updateOwner === "macos-app" ? (
        <MacAppUpdatesCard
          serverVersion={versionInfo.version}
          versionRefreshing={versionInfoRefreshing}
          versionError={Boolean(versionInfoError)}
        />
      ) : (
        <>
          <UpdatesPreferences
            channel={channel}
            channelStatus={channelStatus}
            onChannelChange={(ch) => void handleChannelChange(ch)}
            autoUpdateMode={autoUpdateMode}
            autoUpdateStatus={autoUpdateStatus}
            onAutoUpdateModeChange={(mode) =>
              void handleAutoUpdateModeChange(mode)
            }
          />

          {preferencesError ? <Alert {...preferencesError} /> : null}

          <UpdatesCheckPanel
            waitingForRestart={connection === "disconnected"}
            currentTag={status?.tag ?? versionInfo.releaseTag}
            updatedTag={updatedTag}
            releaseUrl={versionInfo.releaseUrl}
            updateJob={updateJob}
            onDismiss={handleDismiss}
            infoLoading={infoLoading}
            infoProgress={infoProgress}
            infoError={infoError}
            lastCheckMessage={lastCheckMessage}
            displayInfo={displayInfo}
            updateStarting={updateStarting}
            updateError={updateError}
            onCheckForUpdates={() => void handleCheckForUpdates()}
            onUpdate={handleUpdate}
          />
        </>
      )}

      <UpdatesVersionCard
        offline={connection === "disconnected" || Boolean(versionInfoError)}
        status={status}
        versionInfo={versionInfo}
        notesExpanded={notesExpanded}
        onToggleNotes={() => setNotesExpanded(!notesExpanded)}
      />

      <UpdatesReloadCard
        onReload={handleReload}
        onClearCacheAndReload={() => void handleClearCacheAndReload()}
      />
    </div>
  );
}
