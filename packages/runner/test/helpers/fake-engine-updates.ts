import {
  RunnerEngineUpdates,
  type UpdateJournal,
  type UpdateRecord,
  type UpdateRuntime,
} from "../../src/workload/agents/engine-update-operations.js";
import type { Installation } from "../../src/workload/agents/engine-updates.js";
export function fakeEngineUpdates() {
  let now = Date.parse("2026-01-01T00:00:00Z"),
    version: string | null = "1.0.0",
    records: UpdateRecord[] = [],
    pid = 100;
  let spawned = Promise.withResolvers<void>();
  let done = Promise.withResolvers<void>();
  const children = new Map<number, string>();
  const commands: Array<{
    command: NonNullable<Installation["run"]>;
    result: ReturnType<typeof Promise.withResolvers<number>>;
    pid: number;
  }> = [];
  const output = new Map<string, string>();
  const journal: UpdateJournal = {
    load: async () => structuredClone(records),
    save: async (rows) => {
      records = structuredClone(rows);
      if (records.at(-1)?.snapshot.status !== "running") done.resolve();
    },
  };
  const runtime: UpdateRuntime = {
    now: () => now,
    version: async () => version,
    identity: async (pid) => children.get(pid) ?? null,
    kill: async (child) => {
      children.delete(child.pid);
      commands.find((c) => c.pid === child.pid)?.result.resolve(1);
    },
    output: async (id) => output.get(id) ?? "",
    removeOutput: async (id) => {
      output.delete(id);
    },
    run: async (command, id, timeout, save) => {
      const result = Promise.withResolvers<number>(),
        child = {
          pid: ++pid,
          identity: `birth-${pid}`,
          deadline: now + timeout,
        };
      commands.push({ command, result, pid });
      children.set(pid, child.identity);
      await save(child);
      spawned.resolve();
      return result.promise;
    },
  };
  let installation: Installation = {
    realPath: "/fixture/engine",
    probePath: "/fixture/engine",
    source: "npm",
    canUpdate: true,
    reason: "",
    command: "fixture",
    latestKey: "fixture",
    target: "fixture",
    run: { executable: "/fixture/update", args: [] },
  };
  const hosts: RunnerEngineUpdates[] = [];
  const create = () => {
    const host = new RunnerEngineUpdates(
      journal,
      runtime,
      async () => installation
    );
    hosts.push(host);
    return host;
  };
  return {
    create,
    journal,
    runtime,
    commands,
    children,
    output,
    get records() {
      return records;
    },
    get spawned() {
      return spawned.promise;
    },
    get done() {
      return done.promise;
    },
    setInstallation: (value: Installation) => {
      installation = value;
    },
    setVersion: (value: string | null) => {
      version = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    resetSignals() {
      spawned = Promise.withResolvers<void>();
      done = Promise.withResolvers<void>();
    },
    finish(value = 0, newVersion = "2.0.0") {
      version = newVersion;
      const child = commands.at(-1)!;
      children.delete(child.pid);
      child.result.resolve(value);
    },
    close() {
      for (const host of hosts) host.close();
    },
  };
}
