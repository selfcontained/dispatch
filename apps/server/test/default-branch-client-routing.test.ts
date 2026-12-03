import { testCheckoutRunners } from "./helpers/checkout-runner.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import {
  pathFromWire,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import {
  runnerDirectory,
  type CheckoutSession,
} from "../../../packages/runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../../packages/runner-host/src/runners/placement.js";

const roots: string[] = [];
function repository(branch: string) {
  const dir = mkdtempSync("/tmp/default-client-");
  roots.push(dir);
  execFileSync("git", ["init", "-qb", branch, dir]);
  execFileSync("git", [
    "-C",
    dir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  ]);
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});
const launch = repository("main"),
  moved = repository("master");
const row: CheckoutSession = {
  id: "agt_default",
  cwd: launch,
  worktreePath: null,
  workspacePath: moved,
  placement: controllerPlacement(),
};
const session = sessionFromWire(row.id);
const local = (child?: Runner, agent = row) =>
  runnerDirectory({ child: () => child }, agent).for(controllerPlacement());

it("resolves session launch/current/moved selectors through the explicit runner core", async () => {
  const runner = local(testCheckoutRunners(row).child!()!);
  expect(
    await runner.call("git.defaultBranch", {
      target: { session, checkout: "launch" },
    })
  ).toEqual({ branch: "main", currentBranch: "main" });
  expect(
    await runner.call("git.defaultBranch", { target: { session } })
  ).toEqual({ branch: "master", currentBranch: "master" });
  expect(
    await runner.call("git.defaultBranch", {
      target: { session, checkout: "moved" },
    })
  ).toEqual({ branch: "master", currentBranch: "master" });
  expect(
    await runner.call("git.defaultBranch", {
      target: { path: pathFromWire(launch) },
    })
  ).toEqual({ branch: "main", currentBranch: "main" });
});
it("rejects a foreign session and an absent moved checkout", async () => {
  await expect(
    local().call("git.defaultBranch", {
      target: { session: sessionFromWire("agt_other") },
    })
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    local(testCheckoutRunners({ ...row, workspacePath: null }).child!()!, {
      ...row,
      workspacePath: null,
    }).call("git.defaultBranch", { target: { session, checkout: "moved" } })
  ).rejects.toMatchObject({ code: "not_found" });
});
it("uses the bound child for every session selector", async () => {
  const call = vi.fn(async (op: string) =>
    op === "workspace.describe"
      ? {
          path: pathFromWire(launch),
          checkoutRoot: pathFromWire(launch),
          moved: false,
        }
      : { branch: "child-answer" }
  );
  const child = {
    call,
    connection: { state: "ready", epoch: 1 },
  } as unknown as Runner;
  const runner = local(child);
  expect(
    await runner.call("git.defaultBranch", {
      target: { session, checkout: "launch" },
    })
  ).toEqual({ branch: "child-answer" });
  expect(
    await runner.call("git.defaultBranch", { target: { session } })
  ).toEqual({ branch: "child-answer" });
  expect(
    call.mock.calls.filter(([op]) => op === "git.defaultBranch")
  ).toHaveLength(2);
});
it("forwards repository targets and preserves unavailable-child errors", async () => {
  const call = vi.fn(async () => ({ branch: "trunk" }));
  const child = {
    call,
    connection: { state: "ready", epoch: 1 },
  } as unknown as Runner;
  const input = {
    target: { repository: "https://example.test/team/repository.git" },
  };
  expect(await local(child).call("git.defaultBranch", input)).toEqual({
    branch: "trunk",
  });
  expect(call).toHaveBeenCalledExactlyOnceWith("git.defaultBranch", input, {
    wait: false,
  });
  await expect(local().call("git.defaultBranch", input)).rejects.toMatchObject({
    code: "unavailable",
  });
});
