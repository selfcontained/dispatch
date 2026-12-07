// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { restoreLaunchCache } from "./launch-target-cache";
const key = "dispatch:launch-target-cache";
const clients: QueryClient[] = [];
function client() {
  const c = new QueryClient();
  clients.push(c);
  restoreLaunchCache(c);
  return c;
}
afterEach(() => {
  clients.forEach((c) => c.clear());
  clients.length = 0;
  localStorage.clear();
});
it("persists only launch data and restores it stale", () => {
  const first = client();
  first.setQueryData(["private"], { secret: "no" });
  expect(localStorage.getItem(key)).toBeNull();
  first.setQueryData(["launch-targets"], []);
  const saved = JSON.parse(localStorage.getItem(key)!);
  expect(
    saved.clientState.queries.map((q: { queryKey: string[] }) => q.queryKey)
  ).toEqual([["launch-targets"]]);
  const second = client();
  expect(second.getQueryData(["launch-targets"])).toEqual([]);
  expect(second.getQueryState(["launch-targets"])?.isInvalidated).toBe(true);
});
it.each(["corrupt", "expired", "version"])("ignores %s storage", (kind) => {
  const first = client();
  first.setQueryData(["launch-targets"], []);
  const saved = JSON.parse(localStorage.getItem(key)!);
  if (kind === "expired") saved.timestamp = 1;
  if (kind === "version") saved.buster = "old";
  localStorage.setItem(key, kind === "corrupt" ? "{" : JSON.stringify(saved));
  expect(client().getQueryData(["launch-targets"])).toBeUndefined();
});
it("prunes removed runners and keeps only successful data after a failed refresh", async () => {
  const c = client();
  c.setQueryData(["launch-targets"], [{ key: "a" }]);
  c.setQueryData(["agent-models", "launch-target-info", "a", "codex", ""], {
    catalog: { models: {} },
    agentTypes: [],
  });
  await c
    .fetchQuery({
      queryKey: ["launch-targets"],
      queryFn: () => Promise.reject(Error("Forbidden")),
      retry: false,
    })
    .catch(() => undefined);
  c.setQueryData(["agent-models", "launch-target-info", "a", "codex", ""], {
    catalog: { models: {} },
    agentTypes: [],
  });
  const saved = JSON.parse(localStorage.getItem(key)!);
  expect(
    saved.clientState.queries.find(
      (q: { queryKey: string[] }) => q.queryKey[0] === "launch-targets"
    ).state.error
  ).toBeNull();
  c.setQueryData(["launch-targets"], []);
  expect(c.getQueriesData({ queryKey: ["agent-models"] })).toEqual([]);
});
