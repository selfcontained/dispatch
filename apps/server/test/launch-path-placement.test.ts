import {
  SEEDED_RUNNER_IDENTITIES,
  type RunnerIdentityFixture as RunnerIdentitySnapshot,
} from "./setup-runner-identity.js";
import { loadRunnerDirectory } from "./helpers/runner-host-public.js";
import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { registerSystemRoutes } from "../src/routes/system.js";

import { runnerIdForPlacement } from "./helpers/runner-host-public.js";
const original = SEEDED_RUNNER_IDENTITIES;
async function selectDefault(defaultRunnerId: string | null) {
  await loadRunnerDirectory({
    query: async () => ({
      rows: original.runners.map((row) => ({
        id: row.id,
        name: row.name,
        built_in: row.builtIn,
        revoked_at: row.revoked ? new Date() : null,
        default_runner_id: defaultRunnerId,
      })),
    }),
  } as never);
}
afterEach(() => selectDefault(original.defaultRunnerId));
it.each(["enrolled-default", null])(
  "keeps explicit folder probes on a non-default built-in target (default %s)",
  async (defaultRunnerId) => {
    await selectDefault(defaultRunnerId);
    const calls: Array<{ runner: string; op: string }> = [];
    const app = Fastify();
    try {
      await registerSystemRoutes(app, {
        runners: {
          for(placement: any) {
            const runner = runnerIdForPlacement(placement);
            return {
              async call(op: string) {
                calls.push({ runner, op });
                return op === "path.resolve"
                  ? {
                      exists: true,
                      isDirectory: true,
                      isGitRepo: true,
                      resolvedPath: "/chosen",
                    }
                  : { completions: ["/chosen/child"] };
              },
            };
          },
        },
      } as never);
      const runner = original.runners.find((row) => row.builtIn)!.id;
      const info = await app.inject({
        url: "/api/v1/system/path-info",
        query: { runner, path: "/chosen" },
      });
      const complete = await app.inject({
        url: "/api/v1/system/path-completions",
        query: { runner, prefix: "/chosen" },
      });
      expect(info.statusCode).toBe(200);
      expect(info.json().isGitRepo).toBe(true);
      expect(complete.statusCode).toBe(200);
      expect(complete.json().completions).toEqual(["/chosen/child"]);
      expect(calls).toEqual([
        { runner, op: "path.resolve" },
        { runner, op: "path.complete" },
      ]);
    } finally {
      await app.close();
    }
  }
);
