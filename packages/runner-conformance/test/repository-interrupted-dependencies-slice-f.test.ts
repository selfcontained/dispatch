import { applied, displayPath } from "@dispatch/runner-protocol/contract";
import { existsSync } from "node:fs";
import { writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { it, expect } from "vitest";
import { nativeInterruptedFixture } from "./helpers/repository-interrupted-native-slice-f.js";
import { git } from "./helpers/real-repository-slice-f.js";
it.each([false, true])(
  "releases a repository whose child died during installation (existing branch=%s)",
  async (existingBranch) => {
    const f = await nativeInterruptedFixture({
      interrupt: true,
      existingBranch,
    });
    expect(
      (await f.child.session.call("session.alive", { session: f.session }))
        .state
    ).toBe("gone");
    expect(existsSync(f.checkout)).toBe(true);
    await f.child.session.call("session.stop", {
      session: f.session,
      force: true,
    });
    expect(
      await f.child.session.call("workspace.release", {
        session: f.session,
        deleteBranch: !existingBranch,
        originalBranch: f.branch,
      })
    ).toEqual({ removed: true });
    await f.child.session.call("session.retire", {
      session: f.session,
      checkoutPending: false,
    });
    expect(existsSync(f.checkout)).toBe(false);
    expect(existsSync(path.join(f.hosts, String(f.session)))).toBe(false);
    expect(existsSync(f.hookLog)).toBe(false);
    expect(await git(f.clone, "worktree", "list", "--porcelain")).not.toContain(
      `worktree ${f.checkout}\n`
    );
    expect(await readFile(f.installLog, "utf8")).toBe("install\n");
    expect(await git(f.clone, "branch", "--list", f.branch)).toBe(
      existingBranch ? "main" : ""
    );
  }
);
it("resumes the same incomplete repository worktree and reruns dependency preparation", async () => {
  const f = await nativeInterruptedFixture({ interrupt: true });
  await writeFile(f.allowInstall, "");
  const resumed = applied(
    await f.child.session.call("workspace.resume", {
      session: f.session,
    })
  );
  expect(resumed && displayPath(resumed.path)).toBe(f.checkout);
  expect(resumed?.worktree?.branch).toBe(f.branch);
  expect(await readFile(path.join(f.checkout, "installed"), "utf8")).toBe(
    "yes"
  );
  expect(await readFile(f.installLog, "utf8")).toBe("install\ninstall\n");
  await f.child.session.call("session.discard", { session: f.session });
});

it.each(["keep", "pending"] as const)(
  "retains pending preparation evidence for %s",
  async (mode) => {
    const f = await nativeInterruptedFixture({ interrupt: true });
    if (mode === "keep")
      await f.child.session.call("session.retire", {
        session: f.session,
        checkoutPending: true,
      });
    else await f.child.stop();
    expect(existsSync(f.checkout)).toBe(true);
    expect(
      existsSync(path.join(f.hosts, String(f.session), "workspace-preparation"))
    ).toBe(true);
  }
);
