import { afterEach, expect, it } from "vitest";
import { PersonaCatalogCache } from "../src/personas/catalog.js";
import {
  runnerIdentities,
  type RunnerIdentitySnapshot,
} from "../../../packages/runner-host/src/runners/identity.js";
import {
  placementForRunner,
  runnerIdForPlacement,
} from "../../../packages/runner-host/src/runners/placement.js";
import type { CheckoutDirectory } from "../../../packages/runner-host/src/runners/directory.js";

const original = runnerIdentities.current;
async function identities(snapshot: RunnerIdentitySnapshot) {
  await runnerIdentities.load({
    query: async () => ({
      rows: snapshot.runners.map((row) => ({
        id: row.id,
        name: row.name,
        built_in: row.builtIn,
        revoked_at: row.revoked ? new Date() : null,
        default_runner_id: snapshot.defaultRunnerId,
      })),
    }),
  } as never);
}
afterEach(() => identities(original));

it.each(["other", null])(
  "keeps no-origin persona reads on the selected runner with default %s",
  async (defaultRunnerId) => {
    await identities({
      defaultRunnerId,
      runners: [
        { id: "selected", name: "Selected", builtIn: true, revoked: false },
        { id: "other", name: "Other", builtIn: false, revoked: false },
      ],
    });
    const calls: Array<{ runner: string; op: string }> = [];
    const directory = {
      for(placement) {
        const runner = runnerIdForPlacement(placement);
        return {
          async call(op, input) {
            calls.push({ runner, op });
            if (op === "checkout.defaultFiles")
              return { hasOrigin: false, files: [] };
            if (op === "git.roots") return { repositoryRoot: null };
            if (op === "checkout.list")
              return {
                names: input.path === ".agents/personas" ? ["chosen.md"] : [],
              };
            if (op === "checkout.read")
              return {
                data: "---\nname: Chosen\ntype: task\n---\nChosen instructions.",
              };
            throw new Error(op);
          },
        };
      },
    } as CheckoutDirectory;
    const result = await new PersonaCatalogCache().get(
      "/chosen",
      false,
      directory,
      placementForRunner("selected")
    );
    expect(result.personas.map((persona) => persona.name)).toEqual(["Chosen"]);
    expect(calls.some((call) => call.op === "checkout.read")).toBe(true);
    expect(new Set(calls.map((call) => call.runner))).toEqual(
      new Set(["selected"])
    );
  }
);
