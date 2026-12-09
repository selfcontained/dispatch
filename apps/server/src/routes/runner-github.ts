import {
  applied,
  mutationOutcome,
  type Runners,
} from "@dispatch/runner-protocol/contract";
import type { FastifyInstance } from "fastify";
import type { GitHubStatus } from "@dispatch/runner-protocol";

import { placementForRunner } from "../runners/host.js";
import type { RunnerSnapshots } from "../runners/host.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Validate supplied authorization credentials even during passwordless setup. */
    validateSuppliedAuthorization?: boolean;
  }
}

/**
 * Each runner's GitHub account as Dispatch knows it: the one writer of the
 * snapshot's `github`, for the routes' answers and the server's background
 * reads alike. It notices an account change, whichever writer saw it, and
 * drops a background read that an explicit sign-in, sign-out or cancel has
 * overtaken.
 */
export class RunnerGitHubAccounts {
  /** Runners with a sign-in under way: their status is read live until it settles. */
  readonly signingIn = new Set<string>();
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly snapshots?: Pick<RunnerSnapshots, "get" | "set">,
    private readonly onIdentityChange?: (runnerId: string) => void
  ) {}

  stored(runnerId: string): GitHubStatus | undefined {
    return this.snapshots?.get<GitHubStatus>(runnerId, "github");
  }

  resetSignIn(runnerId: string): void {
    this.act(runnerId);
    this.signingIn.delete(runnerId);
  }

  /** An explicit action: background reads begun before it are stale. */
  act(runnerId: string): number {
    const generation = this.generation(runnerId) + 1;
    this.generations.set(runnerId, generation);
    return generation;
  }

  /** Record a result; `since` is the generation a background read began in. */
  record(runnerId: string, result: GitHubStatus, since?: number): void {
    if (since !== undefined) {
      // Overtaken by an explicit action, or not yet the end of a sign-in
      // under way (a signed-in answer does settle it, screen open or not).
      if (since !== this.generation(runnerId)) return;
      if (this.signingIn.has(runnerId) && result.status !== "signed-in") return;
    }
    if (result.status === "pending") this.signingIn.add(runnerId);
    else if (result.status !== "unavailable") this.signingIn.delete(runnerId);
    const before = this.stored(runnerId);
    const login = (status: GitHubStatus | undefined) =>
      status?.status === "signed-in" ? status.login : null;
    this.snapshots?.set(runnerId, "github", result);
    if (
      (result.status === "signed-in" || result.status === "signed-out") &&
      (before === undefined || login(before) !== login(result))
    )
      this.onIdentityChange?.(runnerId);
  }

  /** An action reply may be overtaken by a newer pushed transition. */
  recordAction(runnerId: string, result: GitHubStatus, since: number): void {
    if (since === this.generation(runnerId)) this.record(runnerId, result);
  }

  /** The server's own read of a runner's account (connect, interval). */
  async background(
    runnerId: string,
    read: () => Promise<GitHubStatus>
  ): Promise<void> {
    const since = this.generation(runnerId);
    this.record(runnerId, await read(), since);
  }

  private generation(runnerId: string): number {
    return this.generations.get(runnerId) ?? 0;
  }
}

export function registerRunnerGitHub(
  app: FastifyInstance,
  runners: Pick<Runners, "for">,
  accounts: RunnerGitHubAccounts = new RunnerGitHubAccounts()
) {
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
        const stored = accounts.stored(id);
        if (
          operation === "status" &&
          stored &&
          stored.status !== "unavailable" &&
          (stored.status !== "pending" || accounts.signingIn.has(id))
        )
          return stored;
        const since = operation !== "status" ? accounts.act(id) : undefined;
        const runner = runners.for(placementForRunner(id));
        const request = { requestId: crypto.randomUUID() };
        const read = async () => {
          if (operation === "status") return runner.call("github.account", {});
          if (operation === "logout") return runner.call("github.logout", {});
          if (operation === "cancel")
            return runner.call("github.login.cancel", request);
          return applied(
            await mutationOutcome(
              runner.call("github.login.start", request),
              (signal) => runner.call("github.login.start", request, { signal })
            )
          );
        };
        const result = await read().catch(() => ({
          status: "unavailable" as const,
          message:
            "The runner could not report its GitHub account. Retry to refresh its status.",
        }));
        if (since === undefined) accounts.record(id, result);
        else accounts.recordAction(id, result, since);
        return result;
      },
    });
  }
}
