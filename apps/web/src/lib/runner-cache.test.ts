import { QueryClient } from "@tanstack/react-query";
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
