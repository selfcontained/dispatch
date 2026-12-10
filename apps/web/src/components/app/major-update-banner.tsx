import { useQuery } from "@tanstack/react-query";
import { useMatch, useNavigate } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCachedReleaseInfo } from "@/hooks/use-cached-release-info";
import { useMacAppUpdate } from "@/hooks/use-mac-app-update";
import { api } from "@/lib/api";
import {
  isMajorCrossing,
  shortReleaseLabel,
  type AppVersionInfo,
} from "./release-utils";

/** The newer-major release this install could move to, or null. */
function useMajorUpdateTarget(): string | null {
  const { data: versionInfo } = useQuery({
    queryKey: ["release", "app-version"],
    queryFn: () => api<AppVersionInfo>("/api/v1/app/version"),
    retry: false,
  });
  const macOwned = versionInfo?.updateOwner === "macos-app";
  const { data: cached } = useCachedReleaseInfo();
  const { data: mac } = useMacAppUpdate({ enabled: macOwned });
  if (versionInfo === undefined) return null;
  if (macOwned) {
    const state = mac?.connected ? mac.state : null;
    return state && isMajorCrossing(state.version, state.availableVersion)
      ? state.availableVersion
      : null;
  }
  const snapshot = cached?.snapshot;
  return snapshot?.updateAvailable &&
    isMajorCrossing(snapshot.currentTag, snapshot.latestTag)
    ? snapshot.latestTag
    : null;
}

/**
 * A new major never installs by itself; this asks the person to choose it.
 * Stays until they update, by design: there is no dismiss. Hidden on the
 * Updates page, which holds the action it leads to.
 */
export function MajorUpdateBanner() {
  const target = useMajorUpdateTarget();
  const navigate = useNavigate();
  // The Updates page carries the install action itself.
  const onUpdates = useMatch("/settings/updates") !== null;
  if (!target || onUpdates) return null;

  return (
    <div
      role="status"
      data-testid="major-update-banner"
      className="flex shrink-0 items-center gap-2 border-b border-info/line bg-info/tint px-3 py-2 text-body-md text-info-ink first:pt-[calc(0.5rem+var(--safe-area-top))]"
    >
      <Badge tone="info" appearance="outline" className="shrink-0">
        {shortReleaseLabel(target) ?? target}
      </Badge>
      <span className="min-w-0 flex-1">A new major version is available.</span>
      <Button
        size="sm"
        className="shrink-0"
        onClick={() => navigate("/settings/updates")}
      >
        Update
      </Button>
    </div>
  );
}
