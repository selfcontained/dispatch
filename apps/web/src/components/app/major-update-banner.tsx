import { useQuery } from "@tanstack/react-query";
import { useAtom } from "jotai";
import { X } from "lucide-react";
import { useMatch, useNavigate } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { useCachedReleaseInfo } from "@/hooks/use-cached-release-info";
import { useMacAppUpdate } from "@/hooks/use-mac-app-update";
import { api } from "@/lib/api";
import { majorUpdateDismissedAtomFamily } from "@/lib/store";
import {
  isMajorCrossing,
  majorVersion,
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
 * A new major never installs by itself; this points the person at it. Its
 * action opens the Updates page, which holds the details and the install.
 * Dismissing hides it until a newer major is offered. Hidden on the Updates page.
 */
export function MajorUpdateBanner() {
  const target = useMajorUpdateTarget();
  const major = majorVersion(target);
  return target && major !== null ? (
    <MajorUpdateBannerFor target={target} major={major} />
  ) : null;
}

function MajorUpdateBannerFor({
  target,
  major,
}: {
  target: string;
  major: number;
}) {
  const navigate = useNavigate();
  const onUpdates = useMatch("/settings/updates") !== null;
  const [dismissed, setDismissed] = useAtom(
    majorUpdateDismissedAtomFamily(major)
  );
  if (dismissed || onUpdates) return null;

  const label = shortReleaseLabel(target) ?? target;
  return (
    <div
      role="status"
      data-testid="major-update-banner"
      className="flex shrink-0 items-center gap-2 border-b border-info/line bg-info/tint px-3 py-2 text-body-md text-info-ink first:pt-[calc(0.5rem+var(--safe-area-top))]"
    >
      <Badge tone="info" appearance="outline" className="shrink-0">
        {label}
      </Badge>
      <span className="min-w-0 flex-1">A new major version is available.</span>
      <Button
        size="xs"
        className="shrink-0"
        onClick={() => navigate("/settings/updates")}
      >
        Details
      </Button>
      <IconButton
        size="icon-sm"
        className="shrink-0"
        label={`Dismiss ${label} notice`}
        tooltip="Dismiss"
        onClick={() => setDismissed(true)}
      >
        <X />
      </IconButton>
    </div>
  );
}
