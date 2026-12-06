/** One native witness for consuming an owner map from an OS FIFO. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { MergeRiskAssessor } from "../src/agents/merge-risk/assessor.js";
import {
  loadCodeownersFromFiles,
  parseCodeowners,
  type CodeownersConfig,
} from "../src/personas/codeowners.js";
import { OWNERS_PATH } from "../src/personas/paths.js";
import { checkoutOperations } from "./helpers/public-checkout-operations.js";
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
import { writeFifo } from "./helpers/fifo.js";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/runner-host-public.js";
import { ownerEvidence } from "./helpers/owned-checkout-fixture.js";
const fixture = {
  root: await realpath(await mkdtemp(path.join(os.tmpdir(), "assessor-fifo-"))),
};
afterAll(() => rm(fixture.root, { recursive: true, force: true }));
function assessor(
  owners: (
    id: string,
    runnerId: string | null
  ) => Promise<CodeownersConfig | null>
) {
  const options = { owners } as ConstructorParameters<
    typeof MergeRiskAssessor
  >[0];
  return new MergeRiskAssessor(options) as unknown as {
    owners(
      ids: string[],
      runnerId: string | null
    ): Promise<CodeownersConfig | null>;
  };
}
it("keeps main's consuming FIFO map instead of the old enrolled empty assessment", async () => {
  const home = path.join(fixture.root, "fifo-grade");
  await mkdir(path.join(home, ".agents"), { recursive: true });
  const fifo = path.join(home, OWNERS_PATH);
  execFileSync("mkfifo", [fifo]);
  const old = assessor(async () => {
    const reply = await checkoutOperations.run(
      "checkout.read",
      {
        directory: home,
        request: { path: OWNERS_PATH, encoding: "utf8", maxBytes: null },
      },
      {}
    );
    return reply ? parseCodeowners(reply.data) : null;
  });
  expect(ownerEvidence(await old.owners(["fifo"], "rnr_assessor"))).toEqual({});
  const runner = runnerDirectory(
    testCheckoutRunners({ id: "fifo", cwd: home }),
    {
      id: "fifo",
      cwd: home,
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    }
  ).for(controllerPlacement());
  const target = {
    session: sessionFromWire("fifo"),
    checkout: "owned" as const,
  };
  const grading = assessor(async () =>
    loadCodeownersFromFiles({
      access: (file) => runner.call("checkout.access", { target, path: file }),
      read: async (file) =>
        (
          await runner.call("checkout.read", {
            target,
            path: file,
            mode: "native",
            encoding: "utf8",
            maxBytes: null,
          })
        )?.data ?? "",
    })
  );
  const pending = grading.owners(["fifo"], null);
  await writeFifo(
    fifo,
    JSON.stringify({
      version: 1,
      rules: [{ paths: ["src/**"], personas: ["fifo-owner"] }],
    })
  );
  expect(ownerEvidence(await pending)).toEqual({ "fifo-owner": 1 });
});
