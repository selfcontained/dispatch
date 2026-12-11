import {
  applied,
  displayPath,
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { checkoutWorkload } from "./helpers/checkout-workload.js";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { BindingStore } from "../../runner/src/local/bindings.js";
import { bindingFromRow } from "../../runner-host/src/runners/local-bindings.js";
import { runnerDirectory } from "../../runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../runner-host/src/runners/placement.js";
import {
  ownedCheckoutFixture,
  fixtureOwnerMarker,
  decodeFixtureOwners,
} from "./helpers/owned-checkout-fixture.js";
import { startInProcessRunner as startTestLocalRunner } from "./helpers/inprocess-runner.js";
let fixture: Awaited<ReturnType<typeof ownedCheckoutFixture>>,
  child: ReturnType<typeof startTestLocalRunner>,
  state: string;
beforeAll(async () => {
  // The fixture gets an unwrapped instance; the spy below observes the adapter's.
  fixture = await ownedCheckoutFixture(checkoutWorkload);
  state = path.join(fixture.root, "local");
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
const names = [
  "worktree",
  "no-worktree",
  "moved-repository",
  "moved-subfolder",
  "gone-worktree",
  "non-repository",
] as const;
it.each(names.flatMap((name) => [[name, "child"]] as const))(
  "pins current/launch behavior before owned (%s, %s)",
  async (name, mode) => {
    const row = fixture.rows.find((r) => r.name === name)!;
    const agent = {
      ...row,
      placement: controllerPlacement(),
      launchCwd: row.cwd,
    };
    const runner = runnerDirectory(
      mode === "child" ? { child: () => child.session } : {},
      agent
    ).for(controllerPlacement());
    const read = async (checkout: "current" | "launch") =>
      fixtureOwnerMarker(
        await runner
          .call("checkout.read", {
            target: { session: sessionFromWire(row.id), checkout },
            path: ".agents/owners.json",
            encoding: "utf8",
            maxBytes: null,
          })
          .then(decodeFixtureOwners)
          .catch(() => null)
      );

    const disk = await readFile(
      path.join(row.home, ".agents/owners.json"),
      "utf8"
    ).catch(() => null);
    expect(
      fixtureOwnerMarker(
        disk
          ? JSON.parse(disk).rules.flatMap(
              (rule: { personas: string[] }) => rule.personas
            )
          : []
      )
    ).toEqual(row.expected);
    const current = row.workspacePath ? { "moved-owner": 1 } : row.expected;
    expect(await read("current")).toEqual(current);
    expect(await read("launch")).toEqual(row.expected);
  }
);
it("keeps imported roots through receiptless resume and child recycle", async () => {
  for (const row of fixture.rows) {
    expect(
      applied(
        await child.session.call("workspace.resume", {
          session: sessionFromWire(row.id),
        })
      )
    ).toBeNull();
    expect(
      displayPath(
        (
          await child.session.call("workspace.describe", {
            session: sessionFromWire(row.id),
          })
        ).checkoutRoot!
      )
    ).toBe(row.home);
  }
  await child.stop();
  child = startTestLocalRunner(state);
  await child.ready();
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
  for (const row of fixture.rows)
    expect(
      displayPath(
        (
          await child.session.call("workspace.describe", {
            session: sessionFromWire(row.id),
          })
        ).checkoutRoot!
      )
    ).toBe(row.home);
});
it("keeps a prepared worktree's root when its receipt resumes after a workspace move", async () => {
  const session = sessionFromWire("agt_prepared");
  const prepared = applied(
    await child.session.call("workspace.prepare", {
      session,
      source: { directory: pathFromWire(fixture.repo) },
      worktree: {
        name: "owned-resume",
        branch: "owned-resume",
        base: "main",
        create: true,
      },
      copyIgnored: [],
      installDependencies: false,
    })
  );
  const mainRoot = displayPath(prepared.worktree!.path);
  await child.session.call("workspace.select", {
    session,
    path: pathFromWire(fixture.moved),
  });
  const resumed = applied(
    await child.session.call("workspace.resume", { session })
  );
  expect(resumed?.worktree?.path).toBe(mainRoot);
  const binding = await new BindingStore(state).get("agt_prepared");
  expect(binding?.checkout.path).toBe(mainRoot);
  expect(binding?.currentPath).toBe(fixture.moved);
});

it.each([true, false])(
  "preserves workspace release across a child recycle (prepared: %s)",
  async (prepared) => {
    const session = sessionFromWire(
      prepared ? "agt_receiptrecycle" : "agt_noreceiptrecycle"
    );
    if (prepared) {
      applied(
        await child.session.call("workspace.prepare", {
          session,
          source: { directory: pathFromWire(fixture.repo) },
          worktree: {
            name: "receipt-recycle",
            branch: "receipt-recycle",
            base: "main",
            create: true,
          },
          copyIgnored: [],
          installDependencies: false,
        })
      );
    } else {
      await new BindingStore(state).import([
        {
          session,
          path: fixture.repo,
          currentPath: null,
          worktree: null,
        },
      ]);
    }
    await child.stop();
    child = startTestLocalRunner(state);
    await child.ready();
    const resumed = applied(
      await child.session.call("workspace.resume", { session })
    );
    if (prepared) expect(resumed?.worktree?.branch).toBe("receipt-recycle");
    else expect(resumed).toBeNull();
    expect(
      await child.session.call("workspace.release", {
        session,
        originalBranch: null,
        deleteBranch: false,
      })
    ).toEqual({ removed: prepared });
  }
);

it.each(names)(
  "reads owned through the real child and identical in-process port: %s",
  async (name) => {
    const row = fixture.rows.find((r) => r.name === name)!;

    const reply = await child.session
      .call("checkout.read", {
        target: { session: sessionFromWire(row.id), checkout: "owned" },
        path: ".agents/owners.json",
        encoding: "utf8",
        maxBytes: null,
      })
      .then(decodeFixtureOwners)
      .catch(() => null);
    expect(fixtureOwnerMarker(reply)).toEqual(row.expected);
    expect(
      fixtureOwnerMarker(
        await fixture
          .direct(row)
          .then(decodeFixtureOwners)
          .catch(() => null)
      )
    ).toEqual(row.expected);
  }
);

it.each(names.flatMap((name) => [[name, "child"]] as const))(
  "reads owned through the adapter (%s, %s)",
  async (name, mode) => {
    const row = fixture.rows.find((r) => r.name === name)!;
    const agent = {
      ...row,
      placement: controllerPlacement(),
      launchCwd: row.cwd,
    };
    const runner = runnerDirectory(
      mode === "child" ? { child: () => child.session } : {},
      agent
    ).for(controllerPlacement());
    const calls = vi.spyOn(child.session, "call");
    try {
      const result = await runner
        .call("checkout.read", {
          target: { session: sessionFromWire(row.id), checkout: "owned" },
          path: ".agents/owners.json",
          encoding: "utf8",
          maxBytes: null,
        })
        .then(decodeFixtureOwners)
        .catch(() => null);
      expect(fixtureOwnerMarker(result)).toEqual(row.expected);
      expect(
        calls.mock.calls
          .filter(([op]) => op === "checkout.read")
          .map(([, input]) => input)
      ).toEqual([
        {
          target: { session: sessionFromWire(row.id), checkout: "owned" },
          path: ".agents/owners.json",
          encoding: "utf8",
          maxBytes: null,
        },
      ]);
    } finally {
      calls.mockRestore();
    }
  }
);

it("keeps the child binding authoritative when the controller records a different path", async () => {
  const home = path.join(fixture.root, "legacy-notes "),
    stale = path.join(fixture.root, "legacy-notes"),
    id = "agt_stale";
  for (const [dir, owner] of [
    [home, "main-owner"],
    [stale, "stale-owner"],
  ]) {
    await mkdir(path.join(dir, ".agents"), { recursive: true });
    await writeFile(
      path.join(dir, ".agents/owners.json"),
      JSON.stringify({
        version: 1,
        rules: [{ paths: ["src/**"], personas: [owner] }],
      })
    );
  }
  // A pre-fix binding is deliberately retained even after a correct row arrives.
  const store = new BindingStore(state);
  await store.import([
    { session: id, path: stale, currentPath: null, worktree: null },
  ]);
  await store.import([
    { session: id, path: home, currentPath: null, worktree: null },
  ]);
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
  const calls = vi.spyOn(child.session, "call");
  const agent = {
    id,
    cwd: home,
    worktreePath: null,
    workspacePath: null,
    placement: controllerPlacement(),
  };
  try {
    const result = await runnerDirectory({ child: () => child.session }, agent)
      .for(controllerPlacement())
      .call("checkout.read", {
        target: { session: sessionFromWire(id), checkout: "owned" },
        path: ".agents/owners.json",
        encoding: "utf8",
        maxBytes: null,
      });
    expect(fixtureOwnerMarker(decodeFixtureOwners(result))).toEqual({
      "stale-owner": 1,
    });
    expect(
      calls.mock.calls.filter(([op]) => op === "checkout.read")
    ).toHaveLength(1);
    expect(
      calls.mock.calls.filter(([op]) => op === "workspace.describe")
    ).toHaveLength(0);
  } finally {
    calls.mockRestore();
  }
});
