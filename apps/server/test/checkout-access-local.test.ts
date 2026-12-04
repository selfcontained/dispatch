import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { BindingStore } from "../../../packages/runner/src/local/bindings.js";
import { bindingFromRow } from "../../../packages/runner-host/src/runners/local-bindings.js";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../../packages/runner-host/src/runners/placement.js";
import { checkoutWorkload } from "./helpers/checkout-workload.js";
import { ownedCheckoutFixture } from "./helpers/owned-checkout-fixture.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";
let fixture: Awaited<ReturnType<typeof ownedCheckoutFixture>>;
let child: ReturnType<typeof startTestLocalRunner>;
let state: string;
beforeAll(async () => {
  fixture = await ownedCheckoutFixture(checkoutWorkload);
  state = path.join(fixture.root, "local-access");
  const store = new BindingStore(state);
  for (const row of fixture.rows) {
    await store.import([bindingFromRow({ ...row, workspacePath: null })]);
    if (row.workspacePath) await store.select(row.id, row.workspacePath);
  }
  await fixture.finalizeGone();
  child = startTestLocalRunner(state);
  await child.ready();
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
});
afterAll(async () => {
  await child?.stop();
  await fixture?.close();
});
const cases = [
  "worktree",
  "no-worktree",
  "moved-repository",
  "moved-subfolder",
  "gone-worktree",
  "non-repository",
] as const;
it.each(cases.flatMap((name) => [[name, "child"]] as const))(
  "matches main's owned F_OK root (%s, %s)",
  async (name, mode) => {
    const row = fixture.rows.find((row) => row.name === name)!;
    const file = ".agents/owners.json";
    const expected = await access(path.join(row.home, file))
      .then(() => true)
      .catch((error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });

    const calls = vi.spyOn(child.session, "call");
    try {
      const result = await runnerDirectory(
        mode === "child" ? { child: () => child.session } : {},
        { ...row, launchCwd: row.cwd, placement: controllerPlacement() }
      )
        .for(controllerPlacement())
        .call("checkout.access", {
          target: { session: sessionFromWire(row.id), checkout: "owned" },
          path: file,
        });
      expect(result).toBe(expected);

      if (mode === "child")
        expect(
          calls.mock.calls
            .filter(([op]) => op === "checkout.access")
            .map(([, input]) => input)
        ).toEqual([
          {
            target: { session: sessionFromWire(row.id), checkout: "owned" },
            path: file,
          },
        ]);
    } finally {
      calls.mockRestore();
    }
  }
);
it.each(["child"] as const)(
  "preserves native F_OK error details through %s",
  async (mode) => {
    const row = fixture.rows[0]!,
      file = ".agents/owners.json/child";
    const expected = await access(path.join(row.home, file))
      .then(() => null)
      .catch((error) => error as NodeJS.ErrnoException);

    await expect(
      runnerDirectory(mode === "child" ? { child: () => child.session } : {}, {
        ...row,
        placement: controllerPlacement(),
      })
        .for(controllerPlacement())
        .call("checkout.access", {
          target: { session: sessionFromWire(row.id), checkout: "owned" },
          path: file,
        })
    ).rejects.toMatchObject({
      code: "failed",
      message: expected!.message,
      details: {
        code: expected!.code,
        path: expected!.path,
        syscall: expected!.syscall,
      },
    });
  }
);
it("reports an unavailable read without retry after a child loses an accepted access call", async () => {
  const row = fixture.rows[0]!,
    root = path.join(fixture.root, "lost-access"),
    marker = path.join(fixture.root, "access-accepted");
  await new BindingStore(root).import([
    bindingFromRow({ ...row, workspacePath: null }),
  ]);
  const lost = startTestLocalRunner(root, {
    backoffMs: 60000,
    env: { RUNNER_FIXTURE_NATIVE_PAUSE: marker },
  });
  const calls = vi.spyOn(lost.session, "call");
  try {
    await lost.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5000) }
    );
    const pending = runnerDirectory(
      { child: () => lost.session },
      { ...row, placement: controllerPlacement() }
    )
      .for(controllerPlacement())
      .call(
        "checkout.access",
        {
          target: { session: sessionFromWire(row.id), checkout: "owned" },
          path: ".agents/owners.json",
        },
        { signal: AbortSignal.timeout(5000) }
      );
    await vi.waitFor(
      async () =>
        expect(await readFile(marker, "utf8")).toBe("checkout.access\n"),
      { timeout: 5000 }
    );

    process.kill(lost.current()!.pid, "SIGKILL");
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    expect(
      calls.mock.calls.filter(([op]) => op === "checkout.access")
    ).toHaveLength(1);
  } finally {
    calls.mockRestore();

    await lost.stop();
  }
});
