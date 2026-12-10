import { expect, it } from "vitest";
import { parseEngineInventory } from "@dispatch/runner-protocol/engine-management";
import { hostEnginePorts } from "./helpers/engine-ports.js";

const { EngineManager } =
  await import("../src/agents/remote/engine-manager.js");
const { RunnerSnapshots } = await import("../src/runners/snapshots.js");

/** An `engine.list` row as a runner answers it: with its path and the reasons it can't act. */
const row = (version: string) => ({
  id: "codex",
  label: "Codex",
  path: "/usr/local/bin/codex",
  installed: true,
  signedIn: true,
  version,
  detail: "user@example.com",
  actions: ["update", "login", "login_cancel"],
  unsupported: { models: "Not reported by this CLI." },
});

/**
 * One idle tick of an enrolled runner: its connection's background sample
 * is pushed (parsed, then stored, as server.ts does), and the server's own
 * refresh reads the same inventory again.
 */
function tick(version: string) {
  const runnerId = "ubu";
  const answer = { entries: [row(version)] };
  const snapshots = new RunnerSnapshots(null);
  const manager = new EngineManager({
    ...hostEnginePorts,
    snapshots,
    engineActions: {
      calls: () => ({ call: async () => answer }),
    },
  } as never);
  const published: string[] = [];
  snapshots.onChange((_id, kind) => {
    if (kind === "engines") published.push(kind);
  });
  return {
    snapshots,
    published,
    async run() {
      const pushed = parseEngineInventory(answer.entries);
      expect(pushed).not.toBeNull();
      snapshots.set(runnerId, "engines", pushed);
      await manager.refresh({ runnerId });
    },
    change(next: string) {
      answer.entries = [row(next)];
    },
  };
}

it("publishes nothing when an idle tick rereads the same inventory", async () => {
  const runner = tick("0.98.0");
  await runner.run();
  expect(runner.published).toHaveLength(1);
  for (let i = 0; i < 3; i++) await runner.run();
  // Neither the push nor the server's read is a change.
  expect(runner.published).toHaveLength(1);
  expect(runner.snapshots.get("ubu", "engines")).toEqual([row("0.98.0")]);
});

it("publishes once when the inventory really changes", async () => {
  const runner = tick("0.98.0");
  await runner.run();
  runner.change("0.99.0");
  await runner.run();
  expect(runner.published).toHaveLength(2);
  await runner.run();
  expect(runner.published).toHaveLength(2);
});

it("leaves out a malformed path or reason list instead of refusing the push", () => {
  const [entry] = parseEngineInventory([
    { ...row("1.0.0"), path: 42, unsupported: { "bad key": 1 } },
  ])!;
  expect(entry).not.toHaveProperty("path");
  expect(entry).not.toHaveProperty("unsupported");
  expect(entry.version).toBe("1.0.0");
});
