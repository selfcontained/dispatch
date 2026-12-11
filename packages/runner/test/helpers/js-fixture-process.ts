import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import {
  realpathSync,
  copyFileSync,
  mkdirSync,
  renameSync,
  chmodSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { format } from "node:util";
import { pathToFileURL } from "node:url";
import ts from "typescript";
const fixtureChanges = new EventEmitter();
export const onFixtureChange = (listener: () => void) => {
  fixtureChanges.on("change", listener);
  return () => fixtureChanges.off("change", listener);
};
import { vi } from "vitest";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const nativeChildProcess =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process"
  );

/** Run a test's JavaScript CLI fixture against memory stdio and an isolated process facade. */
export function installJsFixtureProcesses(
  custom: {
    spawn?: (
      command: string,
      args: string[],
      options: childProcess.SpawnOptions
    ) => unknown;
  } = {}
) {
  const original =
    vi.mocked(childProcess.spawn).getMockImplementation() ??
    nativeChildProcess.spawn;
  const fixtureExit = Symbol("fixture-exit");
  const children = new Map<number, ReturnType<typeof makeChild>>();
  let nextPid = 900_000_000;
  function makeChild(
    file: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
    sourceOverride?: string,
    gated = false,
    onExit?: (code: number | null) => number | null
  ) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: ++nextPid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      fixtureSignal(event: string) {
        proc.emit(event);
      },
      kill(signal: NodeJS.Signals = "SIGTERM") {
        child.killed = true;
        if (proc.listenerCount(signal)) proc.emit(signal);
        else finish(null, signal);
        return true;
      },
      unref() {},
      ref() {},
    });
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const intervals = new Set<ReturnType<typeof setInterval>>();
    let running = true;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null = null
    ) => {
      if (!running) return;
      code = onExit?.(code) ?? code;
      running = false;
      child.exitCode = code;
      child.signalCode = signal;
      for (const timer of timers) clearTimeout(timer);
      for (const timer of intervals) clearInterval(timer);
      child.stdout.end();
      child.stderr.end();
      child.stdin.destroy();
      queueMicrotask(() => {
        child.emit("exit", code, signal);
        child.emit("close", code, signal);
      });
    };
    const maybeExit = () => {
      if (
        running &&
        !timers.size &&
        !intervals.size &&
        (!child.stdin.readableFlowing || child.stdin.readableEnded)
      )
        finish(
          Number((proc as unknown as { exitCode?: number }).exitCode ?? 0)
        );
    };
    const proc = Object.assign(new EventEmitter(), {
      env: { ...(options.env ?? process.env) },
      argv:
        file === "/tmp/scripted-fixture.cjs"
          ? [process.execPath, ...args]
          : [process.execPath, file, ...args],
      execPath: process.execPath,
      platform: process.platform,
      versions: process.versions,
      pid: child.pid,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      cwd: () => options.cwd ?? process.cwd(),
      exit: (code = 0) => {
        finish(code);
        throw fixtureExit;
      },
      nextTick: process.nextTick.bind(process),
      kill: (pid: number, signal: NodeJS.Signals = "SIGTERM") => {
        const target = children.get(Math.abs(pid));
        if (target) return target.kill(signal);
        throw Object.assign(new Error("No fixture process"), { code: "ESRCH" });
      },
    });
    for (const emitter of [child.stdin as EventEmitter, child as EventEmitter])
      for (const method of ["on", "once"] as const) {
        const register = emitter[method].bind(emitter);
        emitter[method] = ((
          event: string,
          listener: (...args: unknown[]) => void
        ) =>
          register(event, (...args: unknown[]) => {
            try {
              listener(...args);
            } catch (error) {
              if (error !== fixtureExit) throw error;
            }
          })) as never;
      }
    child.stdin.on("end", () => queueMicrotask(maybeExit));
    Object.assign(child, { stdio: [child.stdin, child.stdout, child.stderr] });
    children.set(child.pid, child);
    const later = (
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (running) {
          try {
            callback(...args);
          } catch (error) {
            if (error !== fixtureExit) throw error;
          }
        }
        maybeExit();
      }, ms);
      timers.add(timer);
      return timer;
    };
    const repeat = (
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = setInterval(() => {
        if (running) {
          try {
            callback(...args);
          } catch (error) {
            if (error !== fixtureExit) throw error;
          }
        }
      }, ms);
      intervals.add(timer);
      return timer;
    };
    const executeFixture = () => {
      let source = (sourceOverride ?? readFileSync(file, "utf8"))
        .replace(/^#![^\n]*\n/, "")
        .replaceAll(
          "import.meta.url",
          JSON.stringify(pathToFileURL(file).href)
        );
      // A fixture may create its own ESM-compatible require; keep it distinct from transpiled imports.
      if (/const require\s*=/.test(source))
        source = source.replace(/\brequire\b/g, "fixtureRequire");
      const code = ts.transpile(source, {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      });
      const load = createRequire(file);
      const requireFixture = (id: string) => {
        if (id === "node:process") return proc;
        if (id === "node:fs" || id === "fs") {
          const fs = load(id);
          const wrapped = { ...fs };
          const resolve = (value: unknown) =>
            typeof value === "string" && !path.isAbsolute(value)
              ? path.resolve(options.cwd ?? process.cwd(), value)
              : value;
          for (const key of [
            "readFileSync",
            "writeFileSync",
            "appendFileSync",
            "renameSync",
            "unlinkSync",
            "rmSync",
            "existsSync",
            "statSync",
            "lstatSync",
            "mkdirSync",
            "chmodSync",
            "readdirSync",
            "realpathSync",
            "openSync",
          ])
            wrapped[key] = (...args: unknown[]) => {
              args[0] = resolve(args[0]);
              if (key === "renameSync") args[1] = resolve(args[1]);
              const result = Reflect.apply(fs[key], fs, args);
              fixtureChanges.emit("change");
              return result;
            };
          wrapped.writeSync = (fd: number, data: string | Buffer) =>
            fd === 1 || fd === 2
              ? ((fd === 1 ? child.stdout : child.stderr).write(data),
                Buffer.byteLength(data))
              : fs.writeSync(fd, data);
          wrapped.closeSync = (fd: number) =>
            fd === 1 || fd === 2
              ? (fd === 1 ? child.stdout : child.stderr).end()
              : fs.closeSync(fd);
          return wrapped;
        }
        if (id === "node:child_process")
          return {
            ...load(id),
            spawn: (
              bin: string,
              argv: string[],
              opts: childProcess.SpawnOptions
            ) => {
              const nested = childProcess.spawn(bin, argv, {
                ...opts,
                env: opts.env ?? proc.env,
                cwd: opts.cwd ?? proc.cwd(),
              });
              if (opts.stdio?.[1] === "inherit")
                nested.stdout?.pipe(child.stdout, { end: false });
              if (opts.stdio?.[2] === "inherit")
                nested.stderr?.pipe(child.stderr, { end: false });
              return nested;
            },
          };
        if (id.startsWith(".") && id.endsWith(".js")) {
          const typed = path.resolve(
            path.dirname(file),
            id.slice(0, -3) + ".ts"
          );
          if (
            !existsSync(path.resolve(path.dirname(file), id)) &&
            existsSync(typed)
          ) {
            const module = { exports: {} };
            const code = ts.transpile(readFileSync(typed, "utf8"), {
              module: ts.ModuleKind.CommonJS,
              target: ts.ScriptTarget.ES2022,
              esModuleInterop: true,
            });
            new Function("require", "exports", "module", code)(
              load,
              module.exports,
              module
            );
            return module.exports;
          }
        }
        return load(id);
      };
      const AsyncFunction = Object.getPrototypeOf(
        async function () {}
      ).constructor;
      const execute = new AsyncFunction(
        "require",
        "exports",
        "module",
        "process",
        "console",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "__filename",
        "__dirname",
        code
      );
      Promise.resolve(
        execute(
          requireFixture,
          {},
          { exports: {} },
          proc,
          {
            log: (...x: unknown[]) => child.stdout.write(format(...x) + "\n"),
            error: (...x: unknown[]) => child.stderr.write(format(...x) + "\n"),
          },
          later,
          (timer: ReturnType<typeof setTimeout>) => {
            timers.delete(timer);
            clearTimeout(timer);
          },
          repeat,
          (timer: ReturnType<typeof setInterval>) => {
            intervals.delete(timer);
            clearInterval(timer);
          },
          file,
          path.dirname(file)
        )
      ).then(maybeExit, (error) => {
        if (error !== fixtureExit) {
          child.stderr.write(String(error));
          finish(1);
        }
      });
    };
    if (gated)
      child.stdin.once("data", (chunk) => {
        if (String(chunk).trim() === "start") {
          child.stdin.pause();
          executeFixture();
        } else finish(1);
      });
    else queueMicrotask(executeFixture);
    return child;
  }
  const spawn = vi.mocked(childProcess.spawn).mockImplementation(((
    command: string,
    args: string[] = [],
    options: childProcess.SpawnOptions = {}
  ) => {
    const intercepted = custom.spawn?.(command, args, options);
    if (intercepted) return intercepted as childProcess.ChildProcess;
    // Login-shell execution is a typed process boundary here. Native login tests
    // exercise the actual profile/staged-credential shell script separately.
    if (
      command === "/bin/sh" &&
      args[0] === "-c" &&
      args[1]?.startsWith('PATH="$PATH:$1"; shift;')
    ) {
      return makeChild(args[2]!, args.slice(4), {
        env: { ...options.env, PATH: `${options.env?.PATH ?? ""}:${args[3]}` },
        cwd: typeof options.cwd === "string" ? options.cwd : undefined,
      });
    }
    if (
      command === "/bin/sh" &&
      args[0] === "-c" &&
      args[1]?.includes('STAGE="$2"')
    ) {
      const target =
        options.env?.CODEX_HOME ??
        path.join(options.env?.HOME ?? "/nonexistent", ".codex");
      const stage = args[4]!;
      if (existsSync(path.join(target, "config.toml")))
        copyFileSync(
          path.join(target, "config.toml"),
          path.join(stage, "config.toml")
        );
      return makeChild(
        args[2]!,
        args.slice(5),
        {
          env: { ...options.env, CODEX_HOME: stage },
          cwd: typeof options.cwd === "string" ? options.cwd : undefined,
        },
        undefined,
        false,
        (code) => {
          if (code !== 0) return code;
          if (!existsSync(path.join(stage, "auth.json"))) return 3;
          mkdirSync(target, { recursive: true });
          copyFileSync(
            path.join(stage, "auth.json"),
            path.join(target, ".auth.json.runner")
          );
          chmodSync(path.join(target, ".auth.json.runner"), 0o600);
          renameSync(
            path.join(target, ".auth.json.runner"),
            path.join(target, "auth.json")
          );
          return 0;
        }
      );
    }
    if (
      command === process.execPath &&
      args.length === 1 &&
      args[0] === "--version"
    )
      return makeChild(
        "/tmp/scripted-fixture.cjs",
        [],
        { env: options.env },
        `console.log(${JSON.stringify(process.version)})`
      );
    const gated = args[2] === "runner-engine-update";
    if (gated) {
      command = args[3]!;
      args = args.slice(4);
    }
    if (/(?:^|\/)(?:node|bun)$/.test(command) && args[0] === "-e")
      return makeChild(
        "/tmp/scripted-fixture.cjs",
        args.slice(2),
        {
          env: options.env,
          cwd: typeof options.cwd === "string" ? options.cwd : undefined,
        },
        args[1],
        gated
      );
    const file = /(?:^|\/)(?:node|bun)$/.test(command) ? args[0] : command;
    const isFixture =
      (typeof file === "string" &&
        [
          "/tmp/",
          "/private/tmp/",
          tmpdir() + "/",
          realpathSync(tmpdir()) + "/",
        ].some((root) => file.startsWith(root))) ||
      Boolean(
        file?.includes("/e2e/fixtures/") || file?.includes("/test/fixtures/")
      );
    if (isFixture && file && existsSync(file)) {
      const source = readFileSync(file, "utf8");
      const interpreter = /^#!\/usr\/bin\/env ([^\s]+)\s*$/.exec(
        source.trim()
      )?.[1];
      if (interpreter && !["node", "bun"].includes(interpreter)) {
        const resolved = (options.env?.PATH ?? process.env.PATH ?? "")
          .split(path.delimiter)
          .map((dir) => path.join(dir, interpreter))
          .find(existsSync);
        if (resolved)
          return makeChild(
            file,
            args.slice(1),
            { env: options.env },
            readFileSync(resolved, "utf8")
          );
      }
    }
    if (
      isFixture &&
      file &&
      existsSync(file) &&
      (/\.(?:mjs|cjs|js|ts)$/.test(file) ||
        /^#![^\n]*(?:node|bun)/.test(readFileSync(file, "utf8").slice(0, 150)))
    )
      return makeChild(
        file,
        file === command ? args : args.slice(1),
        {
          env: options.env,
          cwd: typeof options.cwd === "string" ? options.cwd : undefined,
        },
        undefined,
        gated
      );
    const missing = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill() {
        return false;
      },
      unref() {},
    });
    queueMicrotask(() => {
      missing.stdout.end();
      missing.stderr.end();
      missing.emit(
        "error",
        Object.assign(
          new Error(`No fixture executable registered: ${command}`),
          { code: "ENOENT" }
        )
      );
      missing.emit("close", -2, null);
    });
    return missing;
  }) as typeof childProcess.spawn);
  const nativeKill = process.kill.bind(process);
  const kill = vi.spyOn(process, "kill").mockImplementation(((
    pid: number,
    signal?: NodeJS.Signals
  ) => {
    const child = children.get(Math.abs(pid));
    if (child) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw Object.assign(new Error("No fixture process"), { code: "ESRCH" });
      return signal === (0 as unknown) ? true : child.kill(signal);
    }
    return nativeKill(pid, signal);
  }) as typeof process.kill);
  return Object.assign(
    () => {
      for (const child of children.values())
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      spawn.mockImplementation(original);
      kill.mockRestore();
    },
    { children: () => [...children.values()] }
  );
}
