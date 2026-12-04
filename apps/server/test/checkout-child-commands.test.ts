import { startPublicRunner } from "./helpers/public-runner.js";
import type { RunnerLifecycle } from "@dispatch/runner-host";
/*
 * T14: a local agent's repo tools and stop hooks run Dispatch → Runners →
 * the local runner session → the child's socket → the core → the workload,
 * when the child holds the session's checkout; otherwise in process with the
 * same workload. The child here is the real socket server, core handlers,
 * binding store, fence and workload, in this process; commands are real
 * child processes.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  runnerIdFromWire,
  sessionFromWire as sessionOf,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { requestCheckoutCommand } from "../src/agents/checkout-commands.js";
import { runLifecycleHook } from "../src/agents/lifecycle-hooks.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import type { AgentRecord } from "../src/agents/types.js";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

let repo: string;
let other: string;
let running: Awaited<ReturnType<typeof startPublicRunner>>;
let session: NonNullable<ReturnType<RunnerLifecycle["connection"]>>;
let fence: { freeze(): Promise<void>; thaw(): Promise<void> };
const runs: string[] = [];
const pids: number[] = [];
const bound = "agt_bound";

const agent = (id: string, cwd = repo) =>
  ({
    id,
    cwd,
    worktreePath: null,
    workspacePath: null,
    placement: controllerPlacement(),
  }) as AgentRecord;
const runners = { child: (): Runner => session };
const tools = {
  checkout: "effective",
  path: ".dispatch/tools.json",
} as const;

async function manifest(dir: string, body: object) {
  await mkdir(path.join(dir, ".dispatch"), { recursive: true });
  await writeFile(
    path.join(dir, ".dispatch", "tools.json"),
    JSON.stringify(body)
  );
}

async function tool(record: AgentRecord, argv: string[], signal?: AbortSignal) {
  const file = await requestCheckoutCommand(runners, record, {
    ...tools,
    kind: "read",
  });
  return requestCheckoutCommand(
    runners,
    record,
    { ...tools, kind: "run", state: file!.state, argv },
    signal
  );
}

const alive = (pid: number) => {
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    return /^[^Z]/.test(stat);
  } catch {
    return false;
  }
};

beforeAll(async () => {
  repo = temp("child-commands-repo-");
  other = temp("child-commands-other-");
  await manifest(repo, {});
  await manifest(other, {});
  running = await startPublicRunner({
    env: { HOME: temp("commands-home-"), PATH: process.env.PATH! },
    agents: [agent(bound)],
  });
  const peer = running.lifecycle.connection()!;
  const call = peer.call.bind(peer);
  session = {
    ...peer,
    call: async (op, input, options) => {
      let code: string | undefined;
      try {
        return await call(op, input, options);
      } catch (error) {
        code = (error as { code?: string }).code;
        throw error;
      } finally {
        if (
          op.startsWith("checkout.") &&
          (input as any).target?.session === bound &&
          !["fenced", "not_found"].includes(code!)
        )
          runs.push(op);
      }
    },
  };
  fence = {
    freeze: () => running.lifecycle.writers.freeze(),
    thaw: () => running.lifecycle.writers.thaw(),
  };
});

afterEach(async () => {
  runs.length = 0;
  await fence.thaw();
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const pid of pids)
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  await running?.stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

it("refuses an oversized command manifest through the connected child", async () => {
  const pathName = path.join(repo, tools.path);
  const content = " ".repeat(32 * 1024 * 1024) + JSON.stringify({ tools: [] });
  await writeFile(pathName, content);
  try {
    await expect(
      session.call("checkout.read", {
        target: { session: sessionOf(bound), checkout: "current" },
        mode: "command-manifest",
        encoding: "utf8",
        maxBytes: null,
        path: tools.path,
      })
    ).rejects.toMatchObject({ code: "too_large" });
  } finally {
    await manifest(repo, {});
  }
});

it("runs a bound session's repo tool in the child, uncapped, with its agent id", async () => {
  const result = await tool(agent(bound), [
    "sh",
    "-c",
    'printf %200000s "" | tr " " x; printf "$DISPATCH_AGENT_ID" >&2',
  ]);
  expect(runs).toEqual(["checkout.read", "checkout.exec"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toHaveLength(200_000);
  expect(result.stderr).toBe(bound);
  expect(result).not.toHaveProperty("truncated");
});

it("reports an unbound session instead of running a controller tool", async () => {
  await expect(
    tool(agent("agt_unbound", other), ["pwd"])
  ).rejects.toMatchObject({ code: "not_found" });
  expect(runs).toEqual([]);
});

it("answers stale through the child when the manifest changed after the read", async () => {
  const record = agent(bound);
  const file = await requestCheckoutCommand(runners, record, {
    ...tools,
    kind: "read",
  });
  await manifest(repo, { changed: true });
  try {
    await expect(
      requestCheckoutCommand(runners, record, {
        ...tools,
        kind: "run",
        state: file!.state,
        argv: ["true"],
      })
    ).rejects.toMatchObject({ code: "stale" });
  } finally {
    await manifest(repo, {});
  }
});

it("leaves a cancelled tool's process running, as main did", async () => {
  const abort = new AbortController();
  const pidFile = path.join(repo, "tool.pid");
  const call = tool(
    agent(bound),
    ["sh", "-c", 'sleep 60 & echo "$!" > tool.pid; wait'],
    abort.signal
  ).catch((error: unknown) => error);
  let pid = 0;
  await vi.waitFor(async () => {
    pid = Number(await readFile(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
  });
  pids.push(pid);
  abort.abort();
  await expect(call).resolves.toMatchObject({ code: "cancelled" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(alive(pid)).toBe(true);
  await rm(pidFile, { force: true });
});

it("kills only a timed-out stop hook in the child, leaving what it started", async () => {
  const launch = temp("child-commands-hook-");
  await manifest(launch, {
    hooks: {
      stop: {
        command: [
          "sh",
          "-c",
          "sleep 60 >/dev/null 2>&1 & echo $! > child.pid; wait",
        ],
      },
    },
  });
  const hookRuns: string[] = [];
  const hook = await startPublicRunner({
    env: { HOME: temp("commands-hook-home-"), PATH: process.env.PATH! },
    agents: [agent("agt_hook", launch)],
  });
  const peer = hook.lifecycle.connection()!;
  const child = {
    ...peer,
    call: async (op: any, input: any, options: any) => {
      if (op === "checkout.exec") hookRuns.push(op);
      const result = await peer.call(
        op,
        op === "checkout.exec" ? { ...input, timeoutMs: 300 } : input,
        options
      );
      if (op === "checkout.read" && result !== null) hookRuns.push(op);
      return result;
    },
  };
  const realSetTimeout = globalThis.setTimeout;
  const warn = vi.fn();
  try {
    await runLifecycleHook(
      "stop",
      { ...agent("agt_hook", launch), worktreePath: launch },
      { info: vi.fn(), warn } as unknown as FastifyBaseLogger,
      { child: () => child }
    );
    expect(hookRuns).toEqual(["checkout.read", "checkout.exec"]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          code: "timeout",
          message: "Checkout command timed out.",
        }),
      }),
      expect.any(String)
    );
    const pid = Number(await readFile(path.join(launch, "child.pid"), "utf8"));
    pids.push(pid);
    await new Promise((resolve) => realSetTimeout(resolve, 200));
    expect(alive(pid)).toBe(true);
  } finally {
    await hook.stop();
  }
});

it("refuses a command with fenced while the child is frozen; reads still serve", async () => {
  const record = agent(bound);
  const file = await requestCheckoutCommand(runners, record, {
    ...tools,
    kind: "read",
  });
  await fence.freeze();
  await expect(
    requestCheckoutCommand(runners, record, {
      ...tools,
      kind: "run",
      state: file!.state,
      argv: ["true"],
    })
  ).rejects.toMatchObject({ code: "fenced" });
  expect(runs).toEqual(["checkout.read"]);
  await expect(
    session.call("checkout.read", {
      target: { session: sessionOf(bound), checkout: "current" },
      path: ".dispatch/tools.json",
      encoding: "utf8",
      maxBytes: null,
    })
  ).resolves.toMatchObject({ data: "{}" });
});
