import { expect, it, vi } from "vitest";
import { createLocalCheckoutRunner } from "../src/checkout.js";
import type { Runner } from "@dispatch/runner-protocol/contract";
import type { GitHubPullRequestObservation } from "@dispatch/runner-protocol";
const target = { owner: "a", repo: "b", number: 1 };
const scoped = {
  state: "OPEN",
  draft: false,
  title: "Scoped",
  head: "sha",
  rollup: [],
  credentialContext: "c".repeat(64),
} satisfies GitHubPullRequestObservation;
it("serves local reads in the child when it is ready, else in process", async () => {
  const description = {
    runnerId: "local",
    displayName: "Local",
    build: { version: "" },
    protocol: 1,
    engines: [],
    capabilities: {},
  } as never;
  const childCall = vi.fn(async () => scoped);
  const child = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    call: childCall,
  } as unknown as Runner;
  const viaChild = createLocalCheckoutRunner({
    agent: undefined,
    description,
    child,
  });
  expect(await viaChild.call("github.pr.status", target)).toEqual(scoped);
  // One attempt: a child that cannot answer is not waited for.
  expect(childCall).toHaveBeenCalledWith(
    "github.pr.status",
    target,
    expect.objectContaining({ wait: false })
  );

  const inProcess = createLocalCheckoutRunner({
    agent: undefined,
    description,
  });
  await expect(
    inProcess.call("github.pr.status", target)
  ).rejects.toMatchObject({ code: "unavailable" });
});
