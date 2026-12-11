import { randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  RunnerCallError,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";
import {
  clearEngineVersionCache,
  compareVersions,
  engineVersion,
  findEngineBin,
} from "./engine-availability.js";
import type { Installation } from "./engine-updates.js";

type Snapshot = Res<"engine.operation">;
type Child = { pid: number; identity: string; deadline: number };
export type UpdateRecord = {
  expired?: boolean;
  requestId: string;
  snapshot: Snapshot;
  before: string | null;
  probePath: string;
  child?: Child;
  launched: boolean;
  outputPrefix?: string;
  timedOut?: boolean;
};
export interface UpdateJournal {
  load(): Promise<UpdateRecord[]>;
  save(records: UpdateRecord[]): Promise<void>;
}
export interface UpdateRuntime {
  now(): number;
  version(bin: string): Promise<string | null>;
  identity(pid: number): Promise<string | null>;
  kill(child: Child): Promise<void>;
  output(id: string): Promise<string>;
  removeOutput(id: string): Promise<void>;
  truncateOutput?(id: string): Promise<void>;
  run(
    command: NonNullable<Installation["run"]>,
    id: string,
    timeoutMs: number,
    spawned: (child: Child) => Promise<void>
  ): Promise<number>;
}
const fail = (
  code: "busy" | "unsupported" | "not_found" | "unknown_outcome",
  message: string
) => new RunnerCallError({ code, message });

/** The private journal is replaced atomically and synced before a command is released. */
export function fileUpdateJournal(root: string): UpdateJournal {
  const file = path.join(root, "operations.json");
  return {
    async load() {
      try {
        return JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    async save(records) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}`;
      const fd = await open(temporary, "wx", 0o600);
      try {
        await fd.writeFile(JSON.stringify(records));
        await fd.sync();
      } finally {
        await fd.close();
      }
      await rename(temporary, file);
      const dir = await open(root, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    },
  };
}
const execute = promisify(execFile);
/** ps state changes while a process runs; only its birth label identifies it. */
export function psProcessIdentity(output: string): string | null {
  const fields = /^(.*?)\s+(\S+)$/.exec(output.trim());
  return !fields || fields[2]!.startsWith("Z") ? null : fields[1]!;
}
export function fileUpdateRuntime(root: string): UpdateRuntime {
  const outputPath = (id: string) => path.join(root, `${id}.output`);
  const runtime: UpdateRuntime = {
    now: Date.now,
    async version(bin) {
      clearEngineVersionCache();
      return engineVersion((await findEngineBin(bin)) ?? bin);
    },
    async identity(pid) {
      try {
        if (process.platform === "linux") {
          const stat = await readFile(`/proc/${pid}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          if (fields[0] === "Z") return null;
          return `${(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()}:${fields[19]}`;
        }
        const { stdout } = await execute(
          "/bin/ps",
          ["-p", String(pid), "-o", "lstart=", "-o", "stat="],
          { timeout: 2000 }
        );
        return psProcessIdentity(stdout);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" ||
          (error as { code?: number }).code === 1
        )
          return null;
        throw error;
      }
    },
    async kill(child) {
      if ((await runtime.identity(child.pid)) !== child.identity)
        throw new Error("Updater process identity is uncertain.");
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    },
    async output(id) {
      try {
        const file = await open(outputPath(id), "r");
        try {
          const size = (await file.stat()).size;
          const bytes = Buffer.alloc(Math.min(size, 64_000));
          const { bytesRead } = await file.read(
            bytes,
            0,
            bytes.length,
            Math.max(0, size - bytes.length)
          );
          return bytes.subarray(0, bytesRead).toString();
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw error;
      }
    },
    async truncateOutput(id) {
      const file = await open(outputPath(id), "a");
      try {
        await file.truncate(0);
      } finally {
        await file.close();
      }
    },
    async removeOutput(id) {
      await rm(outputPath(id), { force: true });
    },
    async run(command, id, timeoutMs, spawned) {
      if (process.platform === "win32")
        throw fail(
          "unsupported",
          "Automatic updates require POSIX. Update manually on Windows."
        );
      await mkdir(root, { recursive: true, mode: 0o700 });
      const log = await open(outputPath(id), "a", 0o600);
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          'IFS= read -r start || exit 1; [ "$start" = start ] || exit 1; exec "$@" </dev/null',
          "runner-engine-update",
          command.executable,
          ...command.args,
        ],
        {
          env: { ...process.env, ...command.env },
          detached: true,
          stdio: ["pipe", log.fd, log.fd],
        }
      );
      await log.close();
      child.stdin!.on("error", () => {});
      const ended = new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? 1));
      });
      void ended.catch(() => {});
      try {
        if (!child.pid) return await ended;
        const identity = await runtime.identity(child.pid);
        if (!identity) throw new Error("Updater identity is unavailable.");
        await spawned({
          pid: child.pid,
          identity,
          deadline: runtime.now() + timeoutMs,
        });
        child.stdin!.end("start\n");
      } catch (error) {
        child.stdin!.destroy();
        child.kill("SIGKILL");
        await ended.catch(() => {});
        throw error;
      }
      return ended;
    },
  };
  return runtime;
}

/** Runner-owned lifecycle. Deadlines are enforced again on startup after an outage. */
export class RunnerEngineUpdates {
  private records: UpdateRecord[] = [];
  private queue = Promise.resolve();
  private initialized?: Promise<void>;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;
  private executing = new Set<string>();
  constructor(
    private readonly journal: UpdateJournal,
    private readonly runtime: UpdateRuntime,
    private readonly inspect: (
      engine: string,
      action: "install" | "update"
    ) => Promise<Installation>
  ) {}
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(
      () => {},
      () => {}
    );
    return result;
  }
  private expired(row: UpdateRecord) {
    return (
      row.expired ||
      Boolean(
        row.snapshot.finishedAt &&
        !row.snapshot.retryBlocked &&
        this.runtime.now() - Date.parse(row.snapshot.finishedAt) > 10 * 60_000
      )
    );
  }
  private save() {
    for (const row of this.records)
      if (
        row.snapshot.finishedAt &&
        !row.snapshot.retryBlocked &&
        this.runtime.now() - Date.parse(row.snapshot.finishedAt) > 10 * 60_000
      ) {
        row.expired = true;
        row.snapshot.output = "";
        row.snapshot.message = "Engine operation result is no longer retained.";
      }
    return this.journal.save(this.records);
  }
  initialize(): Promise<void> {
    return (this.initialized ??= this.exclusive(async () => {
      this.records = await this.journal.load();
      for (const row of this.records)
        if (row.snapshot.status === "running") {
          await this.reconcile(row);
          if (
            row.snapshot.status === "running" &&
            this.runtime.truncateOutput
          ) {
            row.outputPrefix = row.snapshot.output;
            await this.save();
            await this.runtime.truncateOutput(row.snapshot.operationId);
          }
        }
    }));
  }
  private arm(row: UpdateRecord) {
    const id = row.snapshot.operationId;
    clearTimeout(this.timers.get(id));
    if (!row.child || this.closed) return;
    const timer = setTimeout(
      () => {
        void this.exclusive(async () => {
          if (
            row.snapshot.status === "running" ||
            (row.child && row.snapshot.retryBlocked)
          )
            await this.reconcile(row);
        }).catch(() => {});
      },
      Math.max(1, row.child.deadline - this.runtime.now())
    );
    timer.unref?.();
    this.timers.set(id, timer);
  }
  private async tail(row: UpdateRecord) {
    const output = await this.runtime.output(row.snapshot.operationId);
    if (output)
      row.snapshot.output = ((row.outputPrefix ?? "") + output).slice(-64_000);
    row.snapshot.updatedAt = new Date(this.runtime.now()).toISOString();
  }
  private async terminal(
    row: UpdateRecord,
    success: boolean | null,
    message?: string
  ) {
    await this.tail(row);
    const s = row.snapshot;
    s.status =
      success === null ? "interrupted" : success ? "succeeded" : "failed";
    s.phase = success === null ? s.phase : "complete";
    s.retryBlocked = success === null;
    s.message =
      message ??
      (success
        ? "Update completed. Installed version verified."
        : "Update failed. Review the output before retrying.");
    s.finishedAt = s.updatedAt;
    await this.save();
    clearTimeout(this.timers.get(s.operationId));
    this.timers.delete(s.operationId);
    if (success !== null) await this.runtime.removeOutput(s.operationId);
  }
  private async verified(
    row: UpdateRecord,
    exitSuccess = true,
    failureMessage?: string
  ) {
    const version = await this.runtime.version(row.probePath);
    const success = Boolean(
      exitSuccess &&
      version &&
      (row.snapshot.action === "install" ||
        (row.before && compareVersions(version, row.before) > 0))
    );
    await this.terminal(
      row,
      success,
      success
        ? `${row.snapshot.action === "install" ? "Install" : "Update"} completed. Verified installed version ${version}.`
        : (failureMessage ??
            (exitSuccess
              ? "Update command completed, but a newer installed version could not be verified. Recheck status before retrying."
              : undefined))
    );
  }
  private async reconcile(row: UpdateRecord) {
    try {
      if (!row.child && this.executing.has(row.snapshot.operationId)) {
        await this.tail(row);
        await this.save();
        return;
      }
      if (!row.child) {
        if (!row.launched)
          await this.terminal(
            row,
            false,
            "Update was interrupted before it started. Try again."
          );
        else
          await this.verified(
            row,
            true,
            "Update was interrupted between steps. Try again."
          );
        return;
      }
      const identity = await this.runtime.identity(row.child.pid);
      if (identity === row.child.identity) {
        if (row.child.deadline <= this.runtime.now()) {
          row.timedOut = true;
          await this.runtime.kill(row.child);
          await this.terminal(
            row,
            (await this.runtime.identity(row.child.pid)) === null
              ? false
              : null,
            "Update timed out. Review the output before retrying."
          );
        } else {
          row.snapshot.status = "running";
          row.snapshot.finishedAt = null;
          await this.tail(row);
          await this.save();
          this.arm(row);
        }
      } else if (identity === null) {
        if (this.executing.has(row.snapshot.operationId)) {
          await this.tail(row);
          await this.save();
          return;
        }
        if (row.timedOut) {
          await this.terminal(
            row,
            false,
            "Update timed out. Review the output before retrying."
          );
          return;
        }
        if (row.snapshot.phase === "refreshing")
          await this.verified(
            row,
            false,
            "Update was interrupted during refresh. Try again."
          );
        else await this.verified(row);
      } else
        await this.terminal(
          row,
          null,
          "Updater identity is uncertain. Verify the installed version before retrying."
        );
    } catch {
      await this.terminal(
        row,
        null,
        "Update outcome is uncertain. Verify the installed version before retrying."
      );
    }
  }
  async start(request: Req<"engine.update">, action: "install" | "update") {
    await this.initialize();
    return this.exclusive(async () => {
      const prior = this.records.find(
        (row) => row.requestId === request.requestId
      );
      if (prior) {
        if (this.expired(prior)) {
          await this.save();
          throw fail(
            "unknown_outcome",
            "Engine operation result is no longer retained. This request will not execute again."
          );
        }
        if (
          prior.snapshot.engineId !== request.engine ||
          prior.snapshot.action !== action
        )
          throw fail(
            "unsupported",
            "Request ID already belongs to a different engine operation."
          );
        return { operationId: prior.snapshot.operationId };
      }
      if (
        this.records.some(
          (row) =>
            row.snapshot.status === "running" || row.snapshot.retryBlocked
        )
      )
        throw fail(
          "busy",
          "An engine update is running or its prior outcome is uncertain."
        );
      if (this.records.length >= 100_000)
        throw fail("busy", "Engine update request-id safety ceiling reached.");
      const installation = await this.inspect(request.engine, action);
      if (!installation.canUpdate || !installation.run)
        throw fail("unsupported", installation.reason);
      const now = new Date(this.runtime.now()).toISOString();
      const row: UpdateRecord = {
        requestId: request.requestId,
        before: await this.runtime.version(
          installation.probePath ?? installation.realPath ?? request.engine
        ),
        probePath:
          installation.probePath ?? installation.realPath ?? request.engine,
        launched: false,
        snapshot: {
          operationId: randomUUID(),
          engineId: request.engine as Snapshot["engineId"],
          action,
          status: "running",
          phase: "starting",
          message: "Starting verified installation update.",
          output: "",
          startedAt: now,
          updatedAt: now,
          finishedAt: null,
          retryBlocked: true,
        },
      };
      this.records.push(row);
      try {
        await this.save();
      } catch (error) {
        this.records.pop();
        throw error;
      }
      void this.execute(row, installation.run).catch(() => {});
      return { operationId: row.snapshot.operationId };
    });
  }
  private async execute(
    row: UpdateRecord,
    command: NonNullable<Installation["run"]>
  ) {
    this.executing.add(row.snapshot.operationId);
    try {
      const run = async (
        step: typeof command,
        phase: "refreshing" | "updating",
        timeout: number
      ) => {
        if (this.closed || row.snapshot.status !== "running") return false;
        await this.exclusive(async () => {
          row.child = undefined;
          row.snapshot.phase = phase;
          row.snapshot.message =
            phase === "refreshing"
              ? "Refreshing package metadata…"
              : "Updating the selected installation…";
          await this.save();
        });
        return (
          (await this.runtime.run(
            step,
            row.snapshot.operationId,
            timeout,
            (child) =>
              this.exclusive(async () => {
                row.child = child;
                row.launched = true;
                await this.save();
                this.arm(row);
              })
          )) === 0
        );
      };
      const refreshed =
        !command.refresh || (await run(command.refresh, "refreshing", 60_000));
      const success = refreshed && (await run(command, "updating", 120_000));
      await this.exclusive(async () => {
        if (this.closed || row.snapshot.status !== "running") return;
        await this.verified(row, success);
      });
    } catch (error) {
      await this.exclusive(async () => {
        if (!this.closed && row.snapshot.status === "running")
          await this.terminal(row, false, `Update failed: ${String(error)}`);
      });
    } finally {
      this.executing.delete(row.snapshot.operationId);
    }
  }
  async blocked(): Promise<boolean> {
    await this.initialize();
    return this.exclusive(async () => {
      for (const row of this.records)
        if (row.snapshot.status === "running" || row.snapshot.retryBlocked)
          await this.reconcile(row);
      return this.records.some(
        (row) => row.snapshot.status === "running" || row.snapshot.retryBlocked
      );
    });
  }
  async operation(request: Req<"engine.operation">): Promise<Snapshot> {
    await this.initialize();
    return this.exclusive(async () => {
      const row = this.records.find(
        (row) => row.snapshot.operationId === request.operationId
      );
      if (row && this.expired(row)) {
        await this.save();
        throw fail(
          "unknown_outcome",
          "Engine operation result is no longer retained."
        );
      }
      if (!row) throw fail("not_found", "Engine operation not found.");
      if (
        row.snapshot.status === "running" ||
        (row.child && row.snapshot.retryBlocked)
      )
        await this.reconcile(row);
      return structuredClone(row.snapshot);
    });
  }
  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
