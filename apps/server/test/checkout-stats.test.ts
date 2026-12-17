import { placementForRunner } from "./helpers/runner-host-public.js";
import { operations } from "@dispatch/runner-protocol/contract";
import { afterEach, expect, it, vi } from "vitest";
import { readAgentStats } from "./helpers/public-checkout-runner.js";
import { type EnrolledFixture as RemoteRunnerService } from "./helpers/runner-host-public.js";

afterEach(() => vi.restoreAllMocks());

const view = {
  kind: "stats",
  baseBranch: "main",
  includeUncommitted: true,
} as const;
const local = { cwd: "/repo", worktreePath: null, baseBranch: "main" };
const runner = { ...local, placement: placementForRunner("runner1") };
const totals = { files: 1, added: 2, deleted: 0 };
const stats = { ...totals, excludingTests: totals, computedAt: 123 };

function service(read: () => unknown) {
  return {
    call: async () => {
      const data = (await read()) as
        | (typeof stats & { outcome?: string })
        | null;
      if (!data) return null;
      const { excludingTests, ...rest } = data;
      return { ...rest, excluded: excludingTests };
    },
  } as unknown as RemoteRunnerService;
}

it("validates optional stats outcomes and legacy data", () => {
  const schema = operations["checkout.stats"].response;
  const wire = { ...totals, excluded: totals, computedAt: 123 };
  for (const data of [
    null,
    wire,
    { ...wire, outcome: "partial" },
    { ...wire, outcome: "success" },
  ])
    expect(schema.check(data)).toBe(true);
  for (const outcome of [null, 1, {}, ["partial"], "no-data", "failure"])
    expect(schema.check({ ...wire, outcome })).toBe(false);
});

it.each(["success", "partial"] as const)(
  "projects a typed %s stats observation",
  async (kind) => {
    const runners = {
      child: () => ({
        call: async () => ({
          ...totals,
          excluded: totals,
          computedAt: 123,
          outcome: kind,
        }),
      }),
    } as never;
    const native = await readAgentStats("agent", local, runners as never);
    const remote = await readAgentStats(
      "agent",
      runner,
      service(() => ({ ...stats, outcome: kind }))
    );
    expect(native).toMatchObject({ kind, stats });
    expect(remote).toMatchObject({ kind: native.kind, stats: native.stats });
    if (remote.kind === "partial") expect(remote.error).toBeInstanceOf(Error);
  }
);

it("keeps the checkout revision beside the stats, not inside them", async () => {
  const result = await readAgentStats(
    "agent",
    runner,
    service(() => ({ ...stats, outcome: "success", revision: "r1" }))
  );
  expect(result).toEqual({ kind: "success", stats, revision: "r1" });
  expect(result.stats).not.toHaveProperty("revision");
});

it("maps older runner stats to success or no data", async () => {
  await expect(
    readAgentStats(
      "agent",
      runner,
      service(() => stats)
    )
  ).resolves.toEqual({ kind: "success", stats });
  await expect(
    readAgentStats(
      "agent",
      runner,
      service(() => null)
    )
  ).resolves.toEqual({ kind: "no-data", stats: null });
});
