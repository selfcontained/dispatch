import type { QueryClient } from "@tanstack/react-query";

const runnerQueryPrefixes = [
  "runners",
  "runner-engine-catalog",
  "agent-models",
  "launch-targets",
  "runner-engines",
  "engine-status",
  "engine-auth",
  "engine-login",
  "plugin",
  "runner-github-account",
  "runner-connect-instructions",
  "runner-pairing-requests",
  "runner-installer",
];
export function refreshRunnerQueries(queryClient: QueryClient) {
  return Promise.all(
    runnerQueryPrefixes.map((key) =>
      queryClient.invalidateQueries({ queryKey: [key] })
    )
  );
}
