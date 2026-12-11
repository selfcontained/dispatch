import { hydrate, type QueryClient } from "@tanstack/react-query";
import {
  persistQueryClientSave,
  type Persister,
} from "@tanstack/query-persist-client-core";

const key = "dispatch:launch-target-cache";
const maxAge = 7 * 24 * 60 * 60_000;
const buster = __DISPATCH_VERSION__;

/** Only directory and runner/type metadata enter storage. Never persist lifecycle state. */
export function restoreLaunchCache(client: QueryClient) {
  const persister: Persister = {
    persistClient: (value) => {
      try {
        // Retain last successful data even if its background refresh failed.
        for (const query of value.clientState.queries) {
          query.state = {
            ...query.state,
            status: "success",
            fetchStatus: "idle",
            error: null,
            errorUpdatedAt: 0,
            errorUpdateCount: 0,
            fetchFailureCount: 0,
            fetchFailureReason: null,
            fetchMeta: null,
          };
        }
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* Optional storage. */
      }
    },
    restoreClient: () => undefined,
    removeClient: () => {
      try {
        localStorage.removeItem(key);
      } catch {
        /* Optional storage. */
      }
    },
  };
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      saved?.buster === buster &&
      saved.timestamp > Date.now() - maxAge &&
      Array.isArray(saved.clientState?.queries)
    ) {
      // Every restored query refetches on its first observer, regardless of staleTime.
      saved.clientState.mutations = [];
      saved.clientState.queries = saved.clientState.queries.filter(
        (query: {
          queryKey: unknown[];
          state: {
            dataUpdatedAt: number;
            status: string;
            fetchStatus: string;
            data: unknown;
          };
        }) =>
          Array.isArray(query?.queryKey) &&
          query.state?.status === "success" &&
          query.state.fetchStatus === "idle" &&
          query.state.dataUpdatedAt > Date.now() - maxAge &&
          ((query.queryKey.length === 1 &&
            query.queryKey[0] === "launch-targets" &&
            Array.isArray(query.state.data) &&
            query.state.data.every(
              (target) =>
                target &&
                typeof target.key === "string" &&
                typeof target.name === "string" &&
                typeof target.dataUrl === "string" &&
                typeof target.location?.folders === "boolean"
            )) ||
            (query.queryKey.length === 5 &&
              query.queryKey[0] === "agent-models" &&
              query.queryKey[1] === "launch-target-info" &&
              Boolean(
                (
                  query.state.data as {
                    catalog?: { models?: unknown };
                    agentTypes?: unknown;
                  }
                )?.catalog?.models
              ) &&
              Array.isArray(
                (query.state.data as { agentTypes?: unknown }).agentTypes
              )))
      );
      for (const query of saved.clientState.queries) {
        query.state.isInvalidated = true;
      }
      hydrate(client, saved.clientState);
    } else {
      void persister.removeClient();
    }
  } catch {
    void persister.removeClient();
  }
  return client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const queryKey = event.query.queryKey;
    if (
      !(queryKey.length === 1 && queryKey[0] === "launch-targets") &&
      !(queryKey[0] === "agent-models" && queryKey[1] === "launch-target-info")
    )
      return;
    if (
      event.query.queryKey.length === 1 &&
      event.query.queryKey[0] === "launch-targets"
    )
      pruneLaunchData(client, event.query.state.data as { key: string }[]);
    void persistQueryClientSave({
      queryClient: client,
      persister,
      buster,
      dehydrateOptions: {
        shouldDehydrateMutation: () => false,
        shouldDehydrateQuery: (query) =>
          query.state.data !== undefined &&
          query.state.dataUpdatedAt > Date.now() - maxAge &&
          ((query.queryKey.length === 1 &&
            query.queryKey[0] === "launch-targets") ||
            (query.queryKey[0] === "agent-models" &&
              query.queryKey[1] === "launch-target-info")),
      },
    });
  });
}

export function pruneLaunchData(
  client: QueryClient,
  targets: { key: string }[]
) {
  client.removeQueries({
    predicate: (query) =>
      query.queryKey[0] === "agent-models" &&
      ["launch-target", "launch-target-info"].includes(
        String(query.queryKey[1])
      ) &&
      !targets.some((target) => target.key === query.queryKey[2]),
  });
}
