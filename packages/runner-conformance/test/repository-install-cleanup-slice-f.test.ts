import { rm } from "node:fs/promises";
import {
  applied,
  sessionFromWire,
  displayPath,
} from "@dispatch/runner-protocol/contract";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { nativeArchiveFixture } from "./helpers/repository-archive-native-slice-f.js";
import { git } from "./helpers/real-repository-slice-f.js";
const releaseAndRetire = async (
  f: Awaited<ReturnType<typeof nativeArchiveFixture>>
) => {
  await f.child.session.call("session.stop", {
    session: f.session,
    force: true,
  });
  expect(
    await f.child.session.call("workspace.release", {
      session: f.session,
      deleteBranch: true,
      originalBranch: "feature/archive",
    })
  ).toEqual({ removed: true });
  await f.child.session.call("session.retire", {
    session: f.session,
    checkoutPending: false,
  });
};
it("discards a real Local repository checkout while retaining its unpublished branch", async () => {
  const f = await nativeArchiveFixture();
  await writeFile(path.join(f.checkout, "unpublished.txt"), "committed work\n");
  await git(f.checkout, "add", "unpublished.txt");
  await git(
    f.checkout,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "unpublished"
  );
  const head = await git(f.checkout, "rev-parse", "HEAD");
  await f.child.session.call("session.discard", { session: f.session });
  expect(existsSync(f.checkout)).toBe(false);
  expect(await git(f.clone, "rev-parse", "feature/archive")).toBe(head);
  const reused = applied(
    await f.child.session.call("workspace.prepare", {
      session: sessionFromWire("agt_reuse_branch"),
      source: {
        repository: "https://github.com/fixture/archive",
        checkout: { kind: "branch", branch: "feature/archive" },
      },
      copyIgnored: [],
      installDependencies: false,
    })
  );
  expect(await git(displayPath(reused.path), "rev-parse", "HEAD")).toBe(head);
  expect(
    await readFile(
      path.join(displayPath(reused.path), "unpublished.txt"),
      "utf8"
    )
  ).toBe("committed work\n");
});

it.each(["done", "failed"] as const)(
  "runs a lockfile dependency step through the real Local child (%s)",
  async (install) => {
    const f = await nativeArchiveFixture({ install });
    expect(await readFile(path.join(f.home, "npm-invocations"), "utf8")).toBe(
      "install\n"
    );
    expect(
      await readFile(path.join(f.checkout, ".dependency-step"), "utf8")
    ).toBe("local install\n");
    expect(f.steps).toContainEqual(
      expect.objectContaining({ phase: "dependencies", status: install })
    );
    if (install === "failed")
      expect(f.steps.find((s) => s.status === "failed")?.detail).toContain(
        "exitCode=7"
      );
    await f.child.session.call("session.discard", { session: f.session });
    expect(existsSync(f.checkout)).toBe(false);
    expect(
      (await git(f.clone, "branch", "--list", "feature/archive")).trim()
    ).toBe("feature/archive");
    expect(existsSync(path.join(f.hosts, String(f.session)))).toBe(false);
    expect(
      existsSync(
        path.join(
          f.hosts,
          ".bindings",
          createHash("sha256").update(String(f.session)).digest("hex") + ".json"
        )
      )
    ).toBe(false);
  }
);

it.each(["discard", "archive"] as const)(
  "removes clean and dirty installed checkouts without orphaned host/binding files (%s)",
  async (action) => {
    for (const dirty of [false, true]) {
      const f = await nativeArchiveFixture({ install: "done" });
      if (dirty)
        await writeFile(path.join(f.checkout, "draft.txt"), "dirty draft");
      if (action === "discard")
        await f.child.session.call("session.discard", { session: f.session });
      else {
        await releaseAndRetire(f);
      }
      expect(existsSync(f.checkout)).toBe(false);
      expect(existsSync(path.join(f.hosts, String(f.session)))).toBe(false);
      expect(
        existsSync(
          path.join(
            f.hosts,
            ".bindings",
            createHash("sha256").update(String(f.session)).digest("hex") +
              ".json"
          )
        )
      ).toBe(false);
      expect(
        (await git(f.clone, "branch", "--list", "feature/archive")).trim()
      ).toBe(action === "discard" ? "feature/archive" : "");
    }
  }
);

it.each(["discard", "archive"] as const)(
  "cleans a repository-only launch after the real install command times out (%s)",
  async (action) => {
    const f = await nativeArchiveFixture({
      install: "timeout",
      pickBranches: true,
    });
    expect(await readFile(path.join(f.home, "npm-invocations"), "utf8")).toBe(
      "install\n"
    );
    expect(f.steps).toContainEqual(
      expect.objectContaining({
        phase: "dependencies",
        status: "failed",
        detail: expect.stringContaining("timeoutMs=1000"),
      })
    );
    expect(f.steps.at(-1)?.phase).toBe("ready");
    const pid = Number(
      await readFile(path.join(f.checkout, ".dependency-pid"), "utf8")
    );
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => {
      expect(() => process.kill(pid, 0)).toThrowError(
        expect.objectContaining({ code: "ESRCH" })
      );
    });
    if (action === "discard")
      await f.child.session.call("session.discard", { session: f.session });
    else {
      await releaseAndRetire(f);
    }
    expect(existsSync(f.checkout)).toBe(false);
    expect(existsSync(path.join(f.hosts, String(f.session)))).toBe(false);
    expect(
      existsSync(
        path.join(
          f.hosts,
          ".bindings",
          createHash("sha256").update(String(f.session)).digest("hex") + ".json"
        )
      )
    ).toBe(false);
    expect(
      (await git(f.clone, "branch", "--list", "feature/archive")).trim()
    ).toBe(action === "discard" ? "feature/archive" : "");
  }
);

it.each(["discard", "release"] as const)(
  "cleans a worktree interrupted before binding: %s",
  async (action) => {
    const f = await nativeArchiveFixture({ interrupt: true });
    expect(existsSync(f.checkout)).toBe(true);
    if (action === "discard")
      await f.child.session.call("session.discard", { session: f.session });
    else await releaseAndRetire(f);
    expect(existsSync(f.checkout)).toBe(false);
    expect(existsSync(path.join(f.hosts, String(f.session)))).toBe(false);
    expect(
      existsSync(
        path.join(
          f.hosts,
          ".bindings",
          createHash("sha256").update(String(f.session)).digest("hex") + ".json"
        )
      )
    ).toBe(false);
    expect(
      (await git(f.clone, "branch", "--list", "feature/archive")).trim()
    ).toBe(action === "discard" ? "feature/archive" : "");
  }
);

it("reimports an owned checkout after old host/binding metadata disappeared", async () => {
  const f = await nativeArchiveFixture();
  await rm(path.join(f.hosts, String(f.session)), {
    recursive: true,
    force: true,
  });
  await rm(
    path.join(
      f.hosts,
      ".bindings",
      createHash("sha256").update(String(f.session)).digest("hex") + ".json"
    )
  );
  expect(
    (
      await f.child.current()!.importBindings(
        [
          {
            session: String(f.session),
            path: f.checkout,
            iconRoot: f.checkout,
            currentPath: null,
            worktree: { path: f.checkout, branch: f.branch, base: "main" },
          },
        ],
        5000
      )
    ).invalid
  ).toBe(0);
  await releaseAndRetire(f);
  expect(existsSync(f.checkout)).toBe(false);
  expect(await git(f.clone, "branch", "--list", f.branch)).toBe("");
});
