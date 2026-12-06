import { startInProcessCheckoutRunner } from "./helpers/inprocess-checkout-runner.js";
import type { CheckoutTestCommand } from "@dispatch/runner-host/testing";
/** Real checkout guards/bindings/fence in-process; command outcomes are explicit test inputs.
 * OS cancellation ownership is retained in checkout-child-commands.native.test.ts. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  sessionFromWire as sessionOf,
  type Runner,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";
import { requestCheckoutCommand } from "../src/agents/checkout-commands.js";
import { runLifecycleHook } from "../src/agents/lifecycle-hooks.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import type { AgentRecord } from "../src/agents/types.js";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

let repo: string;
let other: string;
let running: Awaited<ReturnType<typeof startInProcessCheckoutRunner>>;
let session: Runner;
let fence: { freeze(): Promise<void>; thaw(): Promise<void> };
const runs: string[] = [];
const execute = vi.fn<CheckoutTestCommand>();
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

beforeAll(async () => {
  repo = temp("child-commands-repo-");
  other = temp("child-commands-other-");
  await manifest(repo, {});
  await manifest(other, {});
  execute.mockImplementation(async (input) => {
    expect(input.directory).toBe(repo);
    expect(input.env.DISPATCH_AGENT_ID).toBe(bound);
    expect(input.maxOutput).toBeNull();
    expect(input.argv).toEqual([
      "sh",
      "-c",
      'printf %200000s "" | tr " " x; printf "$DISPATCH_AGENT_ID" >&2',
    ]);
    return { exitCode: 0, stdout: "x".repeat(200_000), stderr: bound };
  });
  running = await startInProcessCheckoutRunner({
    agents: [agent(bound)],
    execute,
  });
  const peer = running.session;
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
    freeze: () => running.freeze(),
    thaw: () => running.thaw(),
  };
});

afterEach(async () => {
  runs.length = 0;
  await fence.thaw();
  vi.restoreAllMocks();
});

afterAll(async () => {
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

it("forwards cancellation to one command without starting another execution", async () => {
  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  execute.mockImplementationOnce(async (input) => {
    expect(input.argv).toEqual(["fixture", "wait"]);
    expect(input.signal).toBe(abort.signal);
    started.resolve();
    return new Promise((_, reject) =>
      input.signal!.addEventListener(
        "abort",
        () =>
          reject(
            new RunnerCallError({
              code: "cancelled",
              message: "Checkout command cancelled.",
            })
          ),
        { once: true }
      )
    );
  });
  const before = execute.mock.calls.length;
  const pending = tool(agent(bound), ["fixture", "wait"], abort.signal);
  void pending.catch(() => {});
  await started.promise;
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  expect(execute.mock.calls.length - before).toBe(1);
});

it("reports a timed-out stop hook once through the selected checkout", async () => {
  const launch = temp("child-commands-hook-");
  await manifest(launch, { hooks: { stop: { command: ["fixture", "stop"] } } });
  const executeHook = vi.fn<CheckoutTestCommand>(async (input) => {
    expect(input.directory).toBe(launch);
    expect(input.argv).toEqual(["fixture", "stop"]);
    expect(input.timeoutMs).toBe(15_000);
    throw new RunnerCallError({
      code: "timeout",
      message: "Checkout command timed out.",
    });
  });
  const hook = await startInProcessCheckoutRunner({
    agents: [agent("agt_hook", launch)],
    execute: executeHook,
  });
  const warn = vi.fn();
  try {
    await runLifecycleHook(
      "stop",
      { ...agent("agt_hook", launch), worktreePath: launch },
      { info: vi.fn(), warn } as unknown as FastifyBaseLogger,
      { child: () => hook.session }
    );
    expect(executeHook).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          code: "timeout",
          message: "Checkout command timed out.",
        }),
      }),
      expect.any(String)
    );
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
