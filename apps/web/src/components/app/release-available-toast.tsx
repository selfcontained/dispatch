import { isV2Crossing } from "./release-utils";
import { V2UpdateConfirmDialog } from "./v2-update-confirm-dialog";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { effectiveReleaseChannel, type AppVersionInfo } from "./release-utils";
import { useAtomValue, useSetAtom } from "jotai";
import { useNavigate } from "react-router-dom";
import { ArrowDownToLine } from "lucide-react";
import { toast } from "@/components/ui/toast";
import {
  isVersionMismatch,
  isVersionMismatchDismissed,
  subscribeVersionMismatch,
} from "@/lib/version";

import { useCachedReleaseInfo } from "@/hooks/use-cached-release-info";
import { dismissedReleaseToastAtomFamily } from "@/lib/store";
import { api } from "@/lib/api";

const TOAST_ID_PREFIX = "release-available-";

/**
 * Subscribes to the cached release-info snapshot and surfaces any unseen
 * "update available" event as a sticky sonner toast. Returns no JSX —
 * the global <Toaster /> handles render. Mounted once at the app root.
 *
 * Dismissal is per-tag: clicking "Later" sets a localStorage flag for
 * that exact tag, so a newer release still surfaces a fresh toast.
 *
 * Naming: distinct from the older UpdateAvailableToast, which fires when
 * the running tab detects the *server* has a newer version than the page
 * was loaded against (a separate stale-tab signal, not a release
 * discovery).
 */
export function ReleaseAvailableToast(): JSX.Element {
  const navigate = useNavigate();
  const { data: versionInfo } = useQuery({
    queryKey: ["release", "app-version"],
    queryFn: () => api<AppVersionInfo>("/api/v1/app/version"),
    retry: false,
  });
  const { data } = useCachedReleaseInfo();
  const snapshot = data?.snapshot ?? null;
  const tag = snapshot?.updateAvailable ? snapshot.latestTag : null;
  const dismissedAtom = dismissedReleaseToastAtomFamily(tag ?? "__none__");
  const dismissed = useAtomValue(dismissedAtom);
  const setDismissed = useSetAtom(dismissedAtom);
  // One update toast at a time: a server that already updated only needs
  // this tab to reload, so that one goes first.
  const reloadPending = useSyncExternalStore(
    subscribeVersionMismatch,
    () => isVersionMismatch() && !isVersionMismatchDismissed()
  );

  // Track the tag of the toast that's currently visible on screen so we
  // can dismiss it explicitly when the snapshot transitions out of the
  // "show" state — instead of via effect cleanup, which would dismiss
  // and recreate on every dep change and produce a visible flicker.
  const shownTagRef = useRef<string | null>(null);
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const currentTag = snapshot?.currentTag ?? null;

  // Throws on failure so the confirmation can show the error in place.
  const startUpdate = useCallback(
    async (updateTag: string) => {
      await api("/api/v1/release/update", {
        method: "POST",
        body: JSON.stringify({ tag: updateTag }),
      });
      toast.dismiss(`${TOAST_ID_PREFIX}${updateTag}`);
      navigate("/settings/updates");
    },
    [navigate]
  );

  useEffect(() => {
    const wantsToShow =
      // Wait for ownership before offering a server update. Sparkle owns Mac installs.
      versionInfo !== undefined &&
      versionInfo.updateOwner !== "macos-app" &&
      snapshot !== null &&
      snapshot.updateAvailable &&
      snapshot.channel ===
        effectiveReleaseChannel(versionInfo.version, snapshot.channel) &&
      tag !== null &&
      !dismissed &&
      !reloadPending;

    // Tag changed (or we no longer want to show): retire the prior toast.
    const prevTag = shownTagRef.current;
    if (prevTag !== null && prevTag !== tag) {
      toast.dismiss(`${TOAST_ID_PREFIX}${prevTag}`);
      shownTagRef.current = null;
    }

    if (!wantsToShow) {
      // Conditions no longer met for the *current* tag (e.g. user
      // dismissed, or updateAvailable flipped to false). Make sure
      // anything we previously rendered is gone.
      if (prevTag !== null && prevTag === tag) {
        toast.dismiss(`${TOAST_ID_PREFIX}${tag}`);
        shownTagRef.current = null;
      }
      return;
    }

    const toastId = `${TOAST_ID_PREFIX}${tag}`;

    // Sonner dedupes by id — calling toast.info again with the same id
    // updates the existing toast in place rather than creating a new
    // one, so re-renders don't flicker.
    const crossing = isV2Crossing(currentTag, tag);
    toast.info(`Dispatch ${tag} is available.`, {
      id: toastId,
      duration: Infinity,
      icon: ArrowDownToLine,
      action: {
        label: "Update now",
        onClick: async (event) => {
          if (crossing) {
            // Keep the toast up until the update is confirmed and started.
            event.preventDefault();
            setConfirmTag(tag);
            return;
          }
          // Await the apply-start request so a 5xx / network failure
          // surfaces as an error toast rather than vanishing silently
          // alongside the dismissal of this one. On success the operator
          // lands on /settings/updates to watch the takeover.
          try {
            await startUpdate(tag);
          } catch (err) {
            toast.error("Couldn’t start the update.", { error: err });
          }
        },
      },
      cancel: {
        label: "Later",
        onClick: () => {
          setDismissed(true);
        },
      },
      // Intentionally no `onDismiss` callback. Sonner fires it for BOTH
      // user-initiated dismissals AND programmatic `toast.dismiss(id)`,
      // so wiring it to setDismissed would treat every transition as a
      // user dismissal. The cancel button above is the canonical
      // "user said Later" signal.
    });

    shownTagRef.current = tag;

    // No effect-cleanup dismissal — transitions are handled at the top of
    // the next effect run via shownTagRef. This avoids the
    // dismiss-and-recreate flicker that happens when React Query produces
    // a new snapshot reference with identical content.
  }, [
    snapshot,
    tag,
    currentTag,
    dismissed,
    reloadPending,
    setDismissed,
    startUpdate,
    versionInfo,
  ]);

  return (
    <V2UpdateConfirmDialog
      tag={confirmTag}
      onClose={() => setConfirmTag(null)}
      onConfirm={startUpdate}
    />
  );
}
