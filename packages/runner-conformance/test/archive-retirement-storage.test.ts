import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { beforeAll, afterAll, it, expect } from "vitest";
import {
  archiveParityHarness,
  git,
  type Kind,
} from "./helpers/archive-native-slice-e.js";
let harness: Awaited<ReturnType<typeof archiveParityHarness>>;
beforeAll(async () => {
  harness = await archiveParityHarness();
});
afterAll(async () => {
  await harness?.close();
});
const decisions = [
  { state: "clean", retained: false },
  { state: "clean", retained: true },
  { state: "uncommitted", retained: false },
  { state: "uncommitted", retained: true },
  { state: "unmerged", retained: false },
  { state: "unmerged", retained: true },
] as const;
it.each(
  (["Local folder", "Local repository", "runner"] as Kind[]).flatMap((kind) =>
    decisions.map((d) => ({ ...d, kind }))
  )
)(
  "$kind $state retained=$retained clears private records",
  async ({ kind, state, retained }) => {
    const f = await harness.fixture(kind);
    try {
      if (state !== "clean")
        await writeFile(join(f.dir, "draft.txt"), "fixture change\n");
      if (state === "unmerged") {
        git(f.dir, "add", "draft.txt");
        git(
          f.dir,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=t@t",
          "commit",
          "-qm",
          "unlanded"
        );
      }
      const head = git(f.dir, "rev-parse", "HEAD");
      const observed = await f.runner.call("workspace.observe", {
        session: f.session,
      });
      expect(observed.checkout?.unmerged).toBe(state === "unmerged");
      expect(Boolean(observed.checkout?.uncommittedFiles.length)).toBe(
        state === "uncommitted"
      );
      expect(existsSync(f.host)).toBe(true);
      expect(existsSync(f.binding)).toBe(true);
      expect(existsSync(f.receipt)).toBe(true);
      await f.runner.call("session.stop", { session: f.session, force: true });
      if (!retained)
        expect(
          await f.runner.call("workspace.release", {
            session: f.session,
            deleteBranch: true,
            originalBranch: f.branch,
          })
        ).toEqual({ removed: true });
      await f.runner.call("session.retire", {
        session: f.session,
        checkoutPending: false,
      });
      expect(existsSync(f.dir)).toBe(retained);
      const ref = spawnSync("git", [
        `--git-dir=${f.common}`,
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${f.branch}`,
      ]);
      expect([0, 1], ref.stderr?.toString()).toContain(ref.status);
      expect(ref.status === 0).toBe(retained);
      if (retained) expect(git(f.dir, "rev-parse", "HEAD")).toBe(head);
      expect({
        host: existsSync(f.host),
        binding: existsSync(f.binding),
        sidecars: await f.leftovers(),
        receipt: existsSync(f.receipt),
      }).toEqual({ host: false, binding: false, sidecars: [], receipt: false });
    } finally {
      await f.cleanup().catch(() => {});
    }
  }
);
it.each(["Local folder", "Local repository", "runner"] as Kind[])(
  "%s retains an existing user branch after release",
  async (kind) => {
    const f = await harness.fixture(kind, true);
    try {
      await f.runner.call("session.stop", { session: f.session, force: true });
      expect(
        await f.runner.call("workspace.release", {
          session: f.session,
          deleteBranch: false,
          originalBranch: f.branch,
        })
      ).toEqual({ removed: true });
      await f.runner.call("session.retire", {
        session: f.session,
        checkoutPending: false,
      });
      expect(existsSync(f.dir)).toBe(false);
      expect(
        git(f.common, "show-ref", "--verify", `refs/heads/${f.branch}`)
      ).toContain(`refs/heads/${f.branch}`);
      expect({
        host: existsSync(f.host),
        binding: existsSync(f.binding),
        sidecars: await f.leftovers(),
        receipt: existsSync(f.receipt),
      }).toEqual({ host: false, binding: false, sidecars: [], receipt: false });
    } finally {
      await f.cleanup().catch(() => {});
    }
  }
);
