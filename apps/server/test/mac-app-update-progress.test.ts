import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  MacAppUpdateBridge,
  macAppUpdateProgressPath,
} from "../src/mac-app-update-bridge.js";

const watcher = vi.hoisted(() => ({
  changed: (_event: string, _file: string) => {},
  close: vi.fn(),
  callbacks: new Map<string, (_event: string, _file: string) => void>(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: vi.fn((_dir, callback) => {
    if (!existsSync(_dir))
      throw Object.assign(new Error("not created yet"), { code: "ENOENT" });
    watcher.changed = callback;
    watcher.callbacks.set(_dir, callback);
    return { close: watcher.close, on: vi.fn() };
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
    expect(watcher.close).toHaveBeenCalled();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("attaches when native recovery first creates its directory and never replays cleared progress", () => {
  const parent = mkdtempSync(
    path.join(os.tmpdir(), "dispatch-progress-first-launch-")
  );
  try {
    const root = path.join(parent, "instance");
    const statePath = macAppUpdateProgressPath(root);
    expect(statePath).toBe(
      path.join(parent, "instance-recovery", "app-update-state.json")
    );
    const bridge = new MacAppUpdateBridge(vi.fn(), statePath);
    const close = bridge.watch();
    expect(bridge.snapshot().state).toBeNull();
    mkdirSync(path.dirname(statePath));
    watcher.callbacks.get(parent)!("rename", "instance-recovery");
    const state = {
      version: "2.0.3",
      phase: "installing",
      availableVersion: "2.0.4",
      checkedAt: null,
      error: null,
      automatic: true,
      progress: { step: "health", percent: null },
    };
    writeFileSync(statePath, JSON.stringify(state));
    watcher.callbacks.get(path.dirname(statePath))!(
      "rename",
      "app-update-state.json"
    );
    expect(bridge.snapshot().state).toEqual(state);
    unlinkSync(statePath);
    watcher.callbacks.get(path.dirname(statePath))!(
      "rename",
      "app-update-state.json"
    );
    // No fabricated completion while the menu is offline; a replacement server
    // must start without the stale step once native clears its terminal record.
    expect(
      new MacAppUpdateBridge(vi.fn(), statePath).snapshot().state
    ).toBeNull();
    close();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it("drops a lost download and lets terminal live reports beat stale disk progress", () => {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), "dispatch-progress-terminal-")
  );
  try {
    const statePath = path.join(directory, "app-update-state.json");
    const bridge = new MacAppUpdateBridge(vi.fn(), statePath);
    const closeWatch = bridge.watch();
    const detach = bridge.attach({ write: vi.fn(), end: vi.fn() });
    const downloading = {
      version: "2.0.3",
      phase: "downloading" as const,
      availableVersion: "2.0.4",
      checkedAt: null,
      error: null,
      automatic: true,
      progress: { step: "download" as const, percent: 42 },
    };
    bridge.report(downloading);
    detach();
    expect(bridge.snapshot().state).toBeNull();
    writeFileSync(statePath, JSON.stringify(downloading));
    expect(
      new MacAppUpdateBridge(vi.fn(), statePath).snapshot().state
    ).toBeNull();
    bridge.attach({ write: vi.fn(), end: vi.fn() });
    writeFileSync(
      statePath,
      JSON.stringify({
        ...downloading,
        phase: "installing",
        progress: { step: "backup", percent: null },
      })
    );
    const failed = {
      ...downloading,
      phase: "error" as const,
      error: "No space left",
      progress: null,
    };
    bridge.report(failed);
    expect(bridge.snapshot().state).toEqual(failed);
    watcher.callbacks.get(directory)!("rename", "app-update-state.json");
    expect(bridge.snapshot().state).toEqual(failed);
    closeWatch();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["committed", "rolledBack", "aborted", "recoveryRequired"])(
  "replays safe %s outcome and waits for its own handoff",
  (phase) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "dispatch-outcome-"));
    try {
      const statePath = path.join(directory, "app-update-state.json");
      const journal = {
        id: "transaction",
        phase,
        oldBuild: "100",
        targetBuild: "101",
        error: "Readiness failed",
        nonce: "secret",
        appPath: "/private/app",
      };
      writeFileSync(
        path.join(directory, "journal.json"),
        JSON.stringify(journal)
      );
      writeFileSync(
        path.join(directory, "service-handoff.json"),
        JSON.stringify({ transactionId: "previous", handled: true })
      );
      const publish = vi.fn();
      const bridge = new MacAppUpdateBridge(publish, statePath);
      expect(bridge.snapshot().recovery).toEqual({
        id: "transaction",
        phase,
        oldBuild: "100",
        targetBuild: "101",
        error: "Readiness failed",
        serviceRestored: false,
      });
      expect(JSON.stringify(bridge.snapshot())).not.toContain("secret");
      expect(JSON.stringify(bridge.snapshot())).not.toContain("/private");
      const close = bridge.watch();
      writeFileSync(
        path.join(directory, "service-handoff.json"),
        JSON.stringify({ transactionId: "transaction", handled: true })
      );
      watcher.callbacks.get(directory)!("rename", "service-handoff.json");
      expect(bridge.snapshot().recovery?.serviceRestored).toBe(true);
      expect(publish).toHaveBeenLastCalledWith({
        type: "mac_app.update_changed",
        update: bridge.snapshot(),
      });
      writeFileSync(
        path.join(directory, "journal.json"),
        '{"phase":"invented"}'
      );
      watcher.callbacks.get(directory)!("rename", "journal.json");
      expect(bridge.snapshot().recovery).toBeUndefined();
      close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
);
