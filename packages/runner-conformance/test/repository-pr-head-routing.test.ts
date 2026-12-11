import { pathFromWire } from "@dispatch/runner-protocol/contract";
import { RemoteRunnerService } from "../../runner-host/src/runners/enrolled/service.js";
import { createEnrolledCheckoutRunner } from "../../runner-client/src/checkout.js";
import { expect, it, vi } from "vitest";
it("sends the selected checkout only on the directory-aware PR head frame", async () => {
  const head = { url: "https://github.com/org/fork.git", branch: "topic" };
  const requestGitHub = vi.fn(async () => head);
  const service = Object.assign(Object.create(RemoteRunnerService.prototype), {
    call: requestGitHub,
  });
  const runner = createEnrolledCheckoutRunner(
    service,
    "runner",
    undefined,
    () => ({}) as never
  );
  const pr = { owner: "org", repo: "base", number: 12 };
  expect(await runner.call("github.pr.head", pr)).toEqual(head);
  expect(
    await runner.call("github.pr.head", {
      ...pr,
      cwd: pathFromWire("/work tree"),
    })
  ).toEqual(head);
  expect(requestGitHub.mock.calls).toEqual([
    ["runner", "github.pr.head", pr, undefined, undefined],
    [
      "runner",
      "github.pr.head",
      { ...pr, cwd: "/work tree" },
      undefined,
      undefined,
    ],
  ]);
});
