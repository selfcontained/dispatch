import { skipToken, useQuery } from "@tanstack/react-query";

/** Transport state owned by useSSE, separate from the last server snapshot. */
export const UI_STREAM_CONNECTION_QUERY_KEY = [
  "ui-stream",
  "connection",
] as const;
export type UiStreamConnection = "connecting" | "connected" | "disconnected";

export function useUiStreamConnection() {
  return useQuery<UiStreamConnection>({
    queryKey: UI_STREAM_CONNECTION_QUERY_KEY,
    queryFn: skipToken,
    initialData: "connecting",
    staleTime: Infinity,
  }).data;
}
