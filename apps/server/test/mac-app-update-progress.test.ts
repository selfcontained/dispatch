import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { MacAppUpdateBridge } from "../src/mac-app-update-bridge.js";

const watcher = vi.hoisted(() => ({
  changed: (_event: string, _file: string) => {},
  close: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: vi.fn((_dir, callback) => {
    watcher.changed = callback;
    return { close: watcher.close };
  }),
}));

it("replays native progress on startup, pushes atomic replacements, retains it on disconnect", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "dispatch-progress-"));
  try {
    const statePath = path.join(directory, "app-update-state.json");
    const state = {
      version: "2.0.3",
      phase: "installing",
      availableVersion: "2.0.4",
      checkedAt: null,
      error: null,
      automatic: true,
      progress: { step: "backup", percent: null },
    };
    writeFileSync(statePath, JSON.stringify(state));
    const publish = vi.fn();
    const bridge = new MacAppUpdateBridge(publish, statePath);
    expect(bridge.snapshot()).toEqual({ connected: false, state });
    const closeWatch = bridge.watch();
    const detach = bridge.attach({ write: vi.fn(), end: vi.fn() });
    const next = { ...state, progress: { step: "health", percent: null } };
    writeFileSync(statePath, JSON.stringify(next));
    watcher.changed("rename", "app-update-state.json");
    expect(publish).toHaveBeenLastCalledWith({
      type: "mac_app.update_changed",
      update: { connected: true, state: next },
    });
    bridge.report(state as Parameters<MacAppUpdateBridge["report"]>[0]);
    expect(bridge.snapshot().state).toEqual(next);
    detach();
    expect(bridge.snapshot()).toEqual({ connected: false, state: next });
    writeFileSync(statePath, '{"progress":{"percent":999}}');
    watcher.changed("rename", "app-update-state.json");
    expect(bridge.snapshot().state).toEqual(next);
    closeWatch();
    expect(watcher.close).toHaveBeenCalledOnce();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
