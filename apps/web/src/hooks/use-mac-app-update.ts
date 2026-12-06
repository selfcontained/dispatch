import { useMutation, useQuery } from "@tanstack/react-query";
import type {
  MacAppUpdateAction,
  MacAppUpdateSnapshot,
} from "@dispatch/shared";

import { api } from "@/lib/api";

/** Kept current by `mac_app.update_changed` events on the UI stream. */
export const MAC_APP_UPDATE_QUERY_KEY = ["mac-app", "update"] as const;

export function useMacAppUpdate() {
  return useQuery<MacAppUpdateSnapshot>({
    queryKey: MAC_APP_UPDATE_QUERY_KEY,
    queryFn: () => api<MacAppUpdateSnapshot>("/api/v1/mac-app/update"),
    staleTime: Infinity,
    // Maintenance can block UI SSE before the Mac reconnects or reports state.
    // Keep successful empty snapshots live too; non-Mac servers return 404 and
    // have no snapshot, so they do not start polling.
    refetchInterval: (query) => {
      const snapshot = query.state.data;
      return snapshot &&
        (!snapshot.connected ||
          !snapshot.state ||
          ["installing", "recovery"].includes(snapshot.state.phase))
        ? 3_000
        : false;
    },
    retry: false,
  });
}

export function useMacAppUpdateAction() {
  return useMutation({
    mutationFn: (action: MacAppUpdateAction) =>
      api<{ ok: true }>(
        action === "retry"
          ? "/api/v1/mac-app/update/retry"
          : "/api/v1/mac-app/update",
        {
          method: "POST",
          body: JSON.stringify({ action }),
        }
      ),
  });
}
