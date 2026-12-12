import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { refreshRunnerQueries } from "./runner-cache";

it("invalidates all cached runner variants without replacing unrelated data", () => {
  const client = new QueryClient();
  const keys = [
    ["runners"],
    ["runners", "includeCleared"],
    ["launch-targets"],
    ["runner-engines", "runner-a"],
    ["engine-status", "runnerId=runner-a"],
    ["engine-login", "codex", "runner-a"],
    ["plugin", "status", "runner-a"],
    ["runner-github-account", "runner-a"],
    ["codex-auto-reset", "runner-a"],
  ];
  const untouched = [
    ["templates"],
    ["agent-models"],
    ["agent-models", "settings"],
    ["runner-engine-catalog", "runner-a", "opencode"],
  ];
  for (const key of [...keys, ...untouched])
    client.setQueryData(key, { saved: true });
  refreshRunnerQueries(client);
  for (const key of keys) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryData(key)).toEqual({ saved: true });
  }
  for (const key of untouched)
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  client.clear();
});

const engineKeys = [
  ["runner-engines", "runner-a"],
  ["engine-status", "runnerId=runner-a"],
  ["engine-auth", "runnerId=runner-a"],
  ["engine-login", "codex", "runnerId=runner-a"],
  ["plugin", "status", "runnerId=runner-a"],
  ["runner-github-account", "runner-a"],
];

function invalidatedAfter(
  snapshot: Parameters<typeof refreshRunnerQueries>[1]
) {
  const client = new QueryClient();
  const runnerKeys = [
    ["runners"],
    ["launch-targets"],
    ["runner-installer", "192.168.1.10"],
    ...engineKeys,
  ];
  for (const key of runnerKeys) client.setQueryData(key, { saved: true });
  refreshRunnerQueries(client, snapshot);
  const invalidated = runnerKeys
    .filter((key) => client.getQueryState(key)?.isInvalidated)
    .map((key) => key[0]);
  client.clear();
  return invalidated;
}

it("rereads only the runner list on a load sample, never engine details", () => {
  expect(invalidatedAfter("health")).toEqual([
    "runners",
    "launch-targets",
    "runner-installer",
  ]);
});

it("rereads sign-in when a sign-in changes", () => {
  expect(invalidatedAfter("engine-logins")).toEqual([
    "runners",
    "engine-login",
  ]);
});

it("rereads inventory, sign-in and status when the engines change", () => {
  expect(invalidatedAfter("engines")).toEqual([
    "runners",
    "launch-targets",
    "runner-engines",
    "engine-status",
    "engine-auth",
  ]);
});

it("rereads status when an engine's version changes", () => {
  expect(invalidatedAfter("engine-status")).toEqual([
    "runners",
    "launch-targets",
    "engine-status",
  ]);
});

it("rereads plugins and the GitHub account only for their own reports", () => {
  expect(invalidatedAfter("plugins")).toEqual(["runners", "plugin"]);
  expect(invalidatedAfter("github")).toEqual([
    "runners",
    "runner-github-account",
  ]);
});

it("leaves runner queries alone for an agent's pull requests", () => {
  expect(invalidatedAfter("pull-requests")).toEqual([]);
});

it("rereads everything when the change names no report", () => {
  expect(invalidatedAfter(undefined)).toEqual([
    "runners",
    "launch-targets",
    "runner-installer",
    ...engineKeys.map((key) => key[0]),
  ]);
});

it("fetches the runner list once for one health sample", async () => {
  const client = new QueryClient();
  let fetches = 0;
  const observer = new QueryObserver(client, {
    queryKey: ["runners"],
    queryFn: async () => {
      fetches += 1;
      return [];
    },
  });
  const stop = observer.subscribe(() => undefined);
  await observer.refetch();
  fetches = 0;
  await refreshRunnerQueries(client, "health");
  expect(fetches).toBe(1);
  stop();
  client.clear();
});
