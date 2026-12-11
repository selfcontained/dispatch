import {
  applied,
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { testCheckoutRunners } from "./helpers/checkout-runner.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createLocalCheckoutRunner as makeCheckoutClient } from "../../runner-client/src/checkout.js";
const createLocalCheckoutRunner = (
  agent: Parameters<typeof makeCheckoutClient>[0]["agent"],
  description: Parameters<typeof makeCheckoutClient>[0]["description"],
  child: Parameters<typeof makeCheckoutClient>[0]["child"]
) => makeCheckoutClient({ agent, description, child });
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_CHECKOUT_WRITE_BYTES,
  textDigest,
  writeCheckoutFile,
} from "../../runner/src/workload/agents/checkout-worker.js";

let root: string;
const file = ".agents/personas/x.md";
const write = (data: string, expectedDigest: string | null, at = file) =>
  writeCheckoutFile(
    root,
    { path: at, data, expectedDigest },
    { descriptors: false }
  );
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(RunnerCallError);
  const { code, message, details } = error as RunnerCallError;
  return { code, message, details };
};

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "checkout-write-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("checkout.write through the local adapter", () => {
  it("writes in process in the agent's workspace when no child holds it", async () => {
    const agent = {
      id: "agent",
      cwd: root,
      worktreePath: null,
      workspacePath: null,
      placement: { runner: "local" },
    } as never;
    const ports = testCheckoutRunners(agent);
    if (!("child" in ports))
      throw new Error("Adapter fixture requires child ports");
    const runner = createLocalCheckoutRunner(
      agent,
      {} as never,
      ports.child!()
    );
    await expect(
      runner
        .call("checkout.write", {
          target: { session: sessionFromWire("agent"), checkout: "current" },
          path: file,
          data: "local",
          expectedDigest: null,
        })
        .then(applied)
    ).resolves.toEqual({ digest: textDigest("local") });
    expect(await readFile(path.join(root, file), "utf8")).toBe("local");
  });
});
