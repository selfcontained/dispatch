import type { FastifyInstance } from "fastify";
import type { Runners } from "@dispatch/runner-protocol/contract";
import { placementForRunner } from "../runners/placement.js";
import type { RunnerSnapshots } from "../runners/snapshots.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Validate supplied authorization credentials even during passwordless setup. */
    validateSuppliedAuthorization?: boolean;
  }
}

export function registerRunnerGitHub(
  app: FastifyInstance,
  runners: Pick<Runners, "for">,
  onIdentityChange?: (runnerId: string) => void,
  snapshots?: RunnerSnapshots
) {
  const identities = new Map<string, string | null>();
  /** Runners with a sign-in under way: their status is read live until it settles. */
  const signingIn = new Set<string>();
  const base = "/api/v1/runners/:id/github";
  const operations = [
    ["GET", base, "status"],
    ["POST", `${base}/login`, "login"],
    ["DELETE", `${base}/login`, "cancel"],
    ["DELETE", base, "logout"],
  ] as const;
  for (const [method, url, operation] of operations) {
    app.route<{ Params: { id: string } }>({
      method,
      url,
      config: { validateSuppliedAuthorization: true },
      async handler(req, reply) {
        reply.header("Cache-Control", "no-store");
        const id = req.params.id;
        // The account is part of the runner's snapshot: opening a screen
        // reads it there, and the actions below keep it current.
        const stored = snapshots?.get<object>(id, "github");
        if (operation === "status" && stored && !signingIn.has(id))
          return stored;
        const runner = runners.for(placementForRunner(id));
        const result = await (
          operation === "status"
            ? runner.call("github.account", {})
            : operation === "logout"
              ? runner.call("github.logout", {})
              : runner.call(
                  operation === "login"
                    ? "github.login.start"
                    : "github.login.cancel",
                  { requestId: crypto.randomUUID() }
                )
        ).catch(() => ({
          status: "unavailable" as const,
          message: "The runner could not report its GitHub account.",
        }));
        if (result.status === "pending") signingIn.add(id);
        else if (result.status !== "unavailable") signingIn.delete(id);
        if (result.status === "signed-in" || result.status === "signed-out") {
          snapshots?.set(id, "github", result);
          const login = result.status === "signed-in" ? result.login : null;
          if (identities.get(id) !== login) {
            identities.set(id, login);
            onIdentityChange?.(id);
          }
        }
        return result;
      },
    });
  }
}
