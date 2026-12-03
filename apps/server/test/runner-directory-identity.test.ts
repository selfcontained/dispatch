import { afterEach, expect, it } from "vitest";
import { runnerIdentities } from "../src/runners/identity.js";
import { runnerDirectory } from "../src/runners/directory.js";
import { placementForRunner } from "../src/runners/placement.js";
import { targetPlacement } from "../src/runners/saved-location.js";
import { identityKey } from "../src/runners/repository-identity.js";

const original = runnerIdentities.current;
async function identities(
  rows: Array<{ id: string; builtIn?: boolean; enabled?: boolean }>,
  selected: string | null
) {
  await runnerIdentities.load({
    query: async () => ({
      rows: rows.map((row) => ({
        id: row.id,
        name: row.id,
        built_in: row.builtIn ?? false,
        enabled: row.enabled ?? true,
        revoked_at: null,
        default_runner_id: selected,
      })),
    }),
  } as never);
}
afterEach(async () => identities(original.runners, original.defaultRunnerId));

it("an installation without a built-in runner can select and describe another runner", async () => {
  await identities([{ id: "runner-opaque" }], "runner-opaque");
  const directory = runnerDirectory({});
  expect(directory.defaultPlacement()).toEqual(
    placementForRunner("runner-opaque")
  );
  expect(
    directory.for(placementForRunner("runner-opaque")).connection.state
  ).toBe("unavailable");
  expect(targetPlacement({ directory: "/workspace" })).toEqual(
    placementForRunner("runner-opaque")
  );
  expect(
    identityKey(placementForRunner("runner-opaque"), "/workspace")
  ).toBeNull();
  expect(
    await directory.sessions({ timeoutMs: 100, pollMs: 1 }).writerSessions()
  ).toEqual([]);
});

it("a disabled built-in registration does not expose its supervised connection", async () => {
  await identities(
    [{ id: "builtin-opaque", builtIn: true, enabled: false }],
    "builtin-opaque"
  );
  const directory = runnerDirectory({
    child: () => {
      throw new Error("disabled child accessed");
    },
  });
  expect(
    directory.for(placementForRunner("builtin-opaque")).connection.state
  ).toBe("unavailable");
  expect(directory.permitsAgentMcp("builtin-opaque")).toBe(false);
  expect(
    await directory.sessions({ timeoutMs: 100, pollMs: 1 }).writerSessions()
  ).toEqual([]);
});

it("the default may move independently of the built-in identity or be absent", async () => {
  await identities(
    [{ id: "builtin-opaque", builtIn: true }, { id: "runner-opaque" }],
    "runner-opaque"
  );
  expect(runnerDirectory({}).defaultPlacement()).toEqual(
    placementForRunner("runner-opaque")
  );
  await identities([{ id: "builtin-opaque", builtIn: true }], null);
  expect(() => runnerDirectory({}).defaultPlacement()).toThrow(
    "No default runner is selected."
  );
});
