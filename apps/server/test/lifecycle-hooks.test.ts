import {
  operationOutcome,
  type OpName,
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
import type { Pool } from "pg";
import {
  executeArchive,
  previewArchive,
  type ArchiveDeps,
} from "./helpers/archive.js";
import { realpathSync, renameSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestCheckoutCommand } from "../src/agents/checkout-commands.js";
import { runLifecycleHook as runHook } from "../src/agents/lifecycle-hooks.js";
import { type EnrolledFixture as RemoteRunnerService } from "./helpers/runner-host-public.js";
import type { AgentRecord } from "../src/agents/types.js";
import {
  controllerPlacement,
  placementForRunner,
} from "./helpers/runner-host-public.js";

vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

import type { CheckoutTestCommand } from "@dispatch/runner-host/testing";
const executeHook = vi.fn<CheckoutTestCommand>();
beforeEach(() => {
  executeHook.mockReset().mockImplementation(async (input) => {
    const script = input.argv.join(" ");
    if (input.argv.length === 1 && input.argv[0] === "true")
      return { exitCode: 0, stdout: "", stderr: "" };
    if (script === "sh -c echo reason >&2; exit 3")
      return { exitCode: 3, stdout: "", stderr: "  reason\n" };
    const effects: Record<
      string,
      { file: string; content: string; append?: boolean }
    > = {
      'sh -c echo "$DISPATCH_AGENT_ID" > stopped': {
        file: "stopped",
        content: String(input.env.DISPATCH_AGENT_ID) + "\n",
      },
      "sh -c echo x >> stopped": {
        file: "stopped",
        content: "x\n",
        append: true,
      },
      'sh -c echo "$DISPATCH_AGENT_ID" >> invoked': {
        file: "invoked",
        content: String(input.env.DISPATCH_AGENT_ID) + "\n",
        append: true,
      },
      "sh -c echo edited >> invoked": {
        file: "invoked",
        content: "edited\n",
        append: true,
      },
      'sh -c echo "$DISPATCH_AGENT_ID" > archived': {
        file: "archived",
        content: String(input.env.DISPATCH_AGENT_ID) + "\n",
      },
      "sh -c printf x >> invoked": {
        file: "invoked",
        content: "x",
        append: true,
      },
    };
    const effect = effects[script];
    if (!effect) throw new Error("Unscripted hook command: " + script);
    await writeFile(path.join(input.directory, effect.file), effect.content, {
      flag: effect.append ? "a" : "w",
    });
    return { exitCode: 0, stdout: "", stderr: "" };
  });
});
const hookAgents = new Map<string, AgentRecord>();
function runLifecycleHook(...args: Parameters<typeof runHook>) {
  const [hook, agent, log, runners, fence] = args;
  hookAgents.set(agent.id, agent);
  const fixture = testCheckoutRunners(agent, { execute: executeHook });
  const selected = runners.child?.();
  return runHook(
    hook,
    agent,
    log,
    {
      ...fixture,
      ...runners,
      child: !selected ? fixture.child : () => selected,
    },
    fence
  );
}

const logger = {
  info: () => {},
  warn: () => {},
} as unknown as import("fastify").FastifyBaseLogger;

async function repoWithStopHook(dir: string): Promise<void> {
  await mkdir(path.join(dir, ".dispatch"), { recursive: true });
  await writeFile(
    path.join(dir, ".dispatch", "tools.json"),
    JSON.stringify({
      hooks: {
        stop: { command: ["sh", "-c", 'echo "$DISPATCH_AGENT_ID" > stopped'] },
      },
    })
  );
}

describe("runLifecycleHook", () => {
  let root: string;

  beforeEach(async () => {
    vi.mocked(readFile).mockClear();
    hookAgents.clear();
    root = await mkdtemp(path.join(os.tmpdir(), "dispatch-hooks-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each(["effective", "launch", "moved"] as const)(
    "bounds native %s checkout commands as main did: hooks 15s, repo tools never",
    async (selection) => {
      const checkout = {
        id: "agt_hook",
        cwd: root,
        workspacePath: path.join(root, "moved"),
        worktreePath: null,
      };
      const dir = selection === "launch" ? root : checkout.workspacePath;
      await repoWithStopHook(dir);
      const runners = testCheckoutRunners(checkout, { execute: executeHook });
      const agent = { ...checkout, placement: controllerPlacement() };
      const target = {
        checkout: selection,
        path: ".dispatch/tools.json",
      } as const;
      const read = await requestCheckoutCommand(runners, agent, {
        ...target,
        kind: "read",
      });
      const state = read!.state;
      const peer = runners.child!()!;
      const sent = vi.spyOn(peer, "call");
      const observed = { child: () => ({ ...peer, call: sent }) };
      try {
        const result = await requestCheckoutCommand(observed, agent, {
          ...target,
          kind: "run",
          state,
          argv: ["true"],
        });
        expect(result).toMatchObject({ exitCode: 0 });
        expect(sent).toHaveBeenCalledWith(
          "checkout.exec",
          expect.objectContaining({
            timeoutMs: selection === "effective" ? null : 15000,
          }),
          expect.anything()
        );
      } finally {
        sent.mockRestore();
      }
    }
  );

  it("logs a stop-hook timeout without failing stop, preserving its 15s request bound", async () => {
    await repoWithStopHook(root);
    executeHook.mockImplementationOnce(async (input) => {
      expect(input.timeoutMs).toBe(15000);
      throw new RunnerCallError({
        code: "timeout",
        message: "Checkout command timed out.",
      });
    });
    const warn = vi.fn();
    await runLifecycleHook(
      "stop",
      {
        id: "agt_hook",
        placement: controllerPlacement(),
        cwd: root,
        worktreePath: null,
        workspacePath: null,
      } as AgentRecord,
      { ...logger, warn } as unknown as typeof logger,
      {}
    );
    expect(executeHook).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: "Checkout command timed out.",
        }),
      }),
      expect.any(String)
    );
  });

  it("runs the stop hook in the launch checkout and the moved workspace", async () => {
    const launch = path.join(root, "launch");
    const moved = path.join(root, "moved");
    await repoWithStopHook(launch);
    await repoWithStopHook(moved);

    await runLifecycleHook(
      "stop",
      {
        id: "agt_hook",
        placement: controllerPlacement(),
        cwd: launch,
        worktreePath: launch,
        workspacePath: moved,
      } as AgentRecord,
      logger,
      {}
    );

    await expect(readFile(path.join(launch, "stopped"), "utf8")).resolves.toBe(
      "agt_hook\n"
    );
    await expect(readFile(path.join(moved, "stopped"), "utf8")).resolves.toBe(
      "agt_hook\n"
    );
  });

  it("runs once when the agent never moved", async () => {
    const launch = path.join(root, "launch");
    await repoWithStopHook(launch);
    await writeFile(
      path.join(launch, ".dispatch", "tools.json"),
      JSON.stringify({
        hooks: { stop: { command: ["sh", "-c", "echo x >> stopped"] } },
      })
    );

    await runLifecycleHook(
      "stop",
      {
        id: "agt_hook",
        placement: controllerPlacement(),
        cwd: launch,
        worktreePath: null,
        workspacePath: null,
      } as AgentRecord,
      logger,
      {}
    );

    await expect(readFile(path.join(launch, "stopped"), "utf8")).resolves.toBe(
      "x\n"
    );
  });

  // These unit tests exercise native hook I/O and identity guards in external
  // folders. Ownership decisions are supplied at the Runner boundary; real
  // imported/prepared ownership is covered by the real-child archive suites.
  let fixtureReadError: Error | undefined;
  let movedOffline = false;
  let execObserver: ((input: unknown) => void) | undefined;
  const ownershipFixture = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    async call(op: string, request: unknown, options: unknown) {
      return operationOutcome(op as OpName, async () => {
        if (op === "checkout.read" && fixtureReadError)
          throw new RunnerCallError({
            code: "failed",
            message: fixtureReadError.message,
            details: { source: "bound-file-read" },
          });
        if (
          op === "checkout.read" &&
          movedOffline &&
          (request as { target: { checkout?: string } }).target.checkout ===
            "moved"
        )
          throw new RunnerCallError({
            code: "unavailable",
            message: "offline",
          });
        if (op === "checkout.exec") execObserver?.(request);
        if (op === "workspace.observe")
          return {
            ownership: "external",
            owner: null,
            borrowers: [],
            checkout: null,
          };
        return testCheckoutRunners(
          (id) =>
            id
              ? (hookAgents.get(id) ?? { ...localArchiveAgent(), id })
              : undefined,
          { execute: executeHook }
        ).child!()!.call(op as never, request as never, options as never);
      }) as never;
    },
  } as unknown as Runner;
  const nativeRunners = { child: () => ownershipFixture };
  function localArchiveAgent(): AgentRecord {
    return {
      id: "agt_hook",
      placement: controllerPlacement(),
      cwd: root,
      worktreePath: null,
      workspacePath: null,
    } as AgentRecord;
  }

  async function previewLocalArchive() {
    return previewArchive(
      {
        pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
        getRequiredAgent: async () => localArchiveAgent(),
        localRunnerChild: () => ownershipFixture,
      },
      localArchiveAgent().id,
      vi.fn()
    );
  }

  const archiveManifest = JSON.stringify({
    hooks: {
      archive: {
        command: ["sh", "-c", 'echo "$DISPATCH_AGENT_ID" >> invoked'],
        description: "Clean up",
      },
    },
  });

  // The OS FIFO read has a separate native witness. Application handling of
  // runner-supplied bytes is covered by the regular/enrolled manifest cases.

  it.each([false, true])(
    "executes the current regular-file archive hook after preview (edited %s)",
    async (edited) => {
      const manifest = path.join(root, ".dispatch/tools.json");
      await mkdir(path.dirname(manifest));
      await writeFile(manifest, archiveManifest);
      expect((await previewLocalArchive()).cleanupDescriptions).toEqual([
        "Clean up",
      ]);
      if (edited)
        await writeFile(
          manifest,
          JSON.stringify({
            hooks: {
              archive: {
                description: "Edited",
                command: ["sh", "-c", "echo edited >> invoked"],
              },
            },
          })
        );
      await runLifecycleHook(
        "archive",
        localArchiveAgent(),
        logger,
        nativeRunners
      );
      expect(await readFile(path.join(root, "invoked"), "utf8")).toBe(
        edited ? "edited\n" : "agt_hook\n"
      );
    }
  );

  it("runs the resolved archive command once after an unrelated manifest edit", async () => {
    const manifest = path.join(root, ".dispatch/tools.json");
    await mkdir(path.dirname(manifest));
    await writeFile(manifest, archiveManifest);
    let calls = 0;
    await runLifecycleHook(
      "archive",
      localArchiveAgent(),
      logger,
      nativeRunners,
      async (request) => {
        if (++calls === 3)
          await writeFile(
            manifest,
            JSON.stringify({ ...JSON.parse(archiveManifest), tools: [] })
          );
        return request();
      }
    );
    expect(await readFile(path.join(root, "invoked"), "utf8")).toBe(
      "agt_hook\n"
    );
  });

  it("rejects a replacement directory at the same path before spawning an archive command", async () => {
    const selected = path.join(root, "selected");
    await mkdir(path.join(selected, ".dispatch"), { recursive: true });
    await writeFile(
      path.join(selected, ".dispatch/tools.json"),
      archiveManifest
    );
    let calls = 0;
    const parked = path.join(root, "parked");
    await expect(
      runLifecycleHook(
        "archive",
        { ...localArchiveAgent(), cwd: selected },
        logger,
        nativeRunners,
        async (request) => {
          if (++calls === 3) {
            await rename(selected, parked);
            await mkdir(selected);
          }
          return request();
        }
      )
    ).rejects.toMatchObject({ code: "stale" });
    for (const dir of [selected, parked])
      await expect(readFile(path.join(dir, "invoked"))).rejects.toMatchObject({
        code: "ENOENT",
      });
  });

  it("forwards the observed root identity when an alias changes before execution", async () => {
    const selected = path.join(root, "selected");
    const original = path.join(root, "original");
    await mkdir(path.join(original, ".dispatch"), { recursive: true });
    await writeFile(
      path.join(original, ".dispatch/tools.json"),
      archiveManifest
    );
    await symlink(original, selected);
    const replacement = path.join(root, "replacement");
    const next = path.join(root, "next");
    await mkdir(replacement);
    await symlink(replacement, next);
    let launchDirectory: string | undefined;
    const observed = new Error("Observed spawn");
    execObserver = (input) => {
      const guard = (input as { guard: { root: string } }).guard;
      renameSync(next, selected);
      launchDirectory = guard.root;
      throw observed;
    };
    try {
      await expect(
        runLifecycleHook(
          "archive",
          { ...localArchiveAgent(), cwd: selected },
          logger,
          nativeRunners
        )
      ).rejects.toThrow(observed.message);
      expect(launchDirectory).toBe(selected);
    } finally {
      execObserver = undefined;
    }
  });

  it("treats a manifest read failure without syscall metadata as absent", async () => {
    const failure = Object.assign(new RangeError("File is too large"), {
      code: "ERR_FS_FILE_TOO_LARGE",
    });
    fixtureReadError = failure;
    expect((await previewLocalArchive()).cleanupDescriptions).toEqual([]);
    fixtureReadError = failure;
    await expect(
      runLifecycleHook("archive", localArchiveAgent(), logger, nativeRunners)
    ).resolves.toBeUndefined();
    fixtureReadError = undefined;
  });

  it("propagates transport failures carrying syscall metadata", async () => {
    const failure = new RunnerCallError({
      code: "failed",
      message: "Binding lookup failed",
      details: { syscall: "read" },
    });
    const child = {
      connection: { epoch: 1 },
      call: vi.fn().mockRejectedValue(failure),
    } as unknown as Runner;
    await expect(
      runLifecycleHook("archive", localArchiveAgent(), logger, {
        child: () => child,
      })
    ).rejects.toBe(failure);
  });

  it("retains invalid archive definitions while treating native file errors as absent", async () => {
    const manifest = path.join(root, ".dispatch/tools.json");
    await mkdir(manifest, { recursive: true });
    await expect(
      runLifecycleHook("archive", localArchiveAgent(), logger, nativeRunners)
    ).resolves.toBeUndefined();
    await rm(manifest, { recursive: true });
    await writeFile(
      manifest,
      JSON.stringify({ hooks: { archive: { command: [] } } })
    );
    await expect(
      runLifecycleHook("archive", localArchiveAgent(), logger, nativeRunners)
    ).rejects.toThrow('Hook "archive" must include a non-empty command array.');
  });

  it("uses the launch checkout's archive hook for an older worktree", async () => {
    const launch = path.join(root, "launch");
    const worktree = path.join(root, "worktree");
    await repoWithStopHook(worktree);
    await mkdir(path.join(launch, ".dispatch"), { recursive: true });
    await writeFile(
      path.join(launch, ".dispatch", "tools.json"),
      JSON.stringify({
        hooks: {
          archive: {
            command: ["sh", "-c", 'echo "$DISPATCH_AGENT_ID" > archived'],
          },
        },
      })
    );

    await runLifecycleHook(
      "archive",
      {
        id: "agt_hook",
        cwd: worktree,
        placement: controllerPlacement(),
        launchCwd: launch,
        worktreePath: worktree,
      } as AgentRecord,
      logger,
      nativeRunners
    );

    await expect(readFile(path.join(launch, "archived"), "utf8")).resolves.toBe(
      "agt_hook\n"
    );
  });

  it("preserves the failing archive command error including trimmed stderr", async () => {
    await mkdir(path.join(root, ".dispatch"), { recursive: true });
    const command = ["sh", "-c", "echo reason >&2; exit 3"];
    await writeFile(
      path.join(root, ".dispatch", "tools.json"),
      JSON.stringify({ hooks: { archive: { command } } })
    );
    await expect(
      runLifecycleHook(
        "archive",
        {
          id: "fixture",
          cwd: root,
          placement: controllerPlacement(),
        } as AgentRecord,
        logger,
        nativeRunners
      )
    ).rejects.toThrow(
      "Command failed (sh -c echo reason >&2; exit 3), exitCode=3, stderr=reason"
    );
  });

  it("previews and executes the enrolled runner's resolved command once in its session checkout", async () => {
    const directory = "/workload/owned";
    const agent = {
      id: "enrolled",
      cwd: directory,
      placement: placementForRunner("runner-a"),
    } as AgentRecord;
    const call = vi.fn(async (op: string, input: { mode?: string }) => {
      return operationOutcome(op as OpName, async () => {
        if (op === "checkout.read" && input.mode === "command-manifest")
          return null;
        if (op === "checkout.read" && fixtureReadError)
          throw new RunnerCallError({
            code: "failed",
            message: fixtureReadError.message,
            details: { source: "bound-file-read" },
          });
        if (
          op === "checkout.read" &&
          movedOffline &&
          (request as { target: { checkout?: string } }).target.checkout ===
            "moved"
        )
          throw new RunnerCallError({
            code: "unavailable",
            message: "offline",
          });
        if (op === "checkout.exec") execObserver?.(request);
        if (op === "workspace.observe")
          return {
            ownership: "owned",
            owner: "enrolled",
            borrowers: [],
            checkout: null,
          };
        if (op === "checkout.read")
          return {
            data: archiveManifest,
            root: directory,
            rootIdentity: "native-id",
          };
        if (op === "workspace.release") return { removed: true };
        if (op === "checkout.exec")
          return { exitCode: 0, stdout: "", stderr: "" };
        throw new Error(op);
      }) as never;
    });
    const remote = {
      connectionEpoch: () => 1,
      call: (_runner: string, op: string, input: { mode?: string }) =>
        call(op, input),
    } as unknown as RemoteRunnerService;
    const preview = await previewArchive(
      {
        remote,
        pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
        getRequiredAgent: async () => agent,
      },
      agent.id,
      vi.fn()
    );
    expect(preview.cleanupDescriptions).toEqual(["Clean up"]);
    expect(call.mock.calls.map(([op]) => op)).toEqual([
      "workspace.observe",
      "checkout.read",
    ]);
    const onComplete = vi.fn();
    const onError = vi.fn();
    await executeArchive(
      {
        remote,
        pool: { query: async () => ({ rows: [] }) },
        logger: { ...logger, error: vi.fn() },
        getRequiredAgent: async () => agent,
        getAgent: async () => agent,
        runtime: { stop: vi.fn(), clearDeliveryState: vi.fn() },
        beginStopStream: vi.fn(),
        settleStream: vi.fn(),
        setArchivePhase: vi.fn(),
      } as unknown as ArchiveDeps,
      agent.id,
      { onPhaseChange: vi.fn(), onComplete, onError }
    );
    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith([agent.id]);
    expect(call.mock.calls.map(([op]) => op)).toEqual([
      "workspace.observe",
      "checkout.read",
      "checkout.read", // stop manifest, launch
      "checkout.read", // stop manifest, moved
      "workspace.observe",
      "checkout.read",
      "checkout.exec",
      "workspace.observe",
      "workspace.release",
      "session.retire",
    ]);
    expect(call).toHaveBeenCalledWith(
      "checkout.exec",
      expect.objectContaining({
        target: { session: agent.id, checkout: "launch" },
        guard: { root: directory, identity: "native-id" },
        timeoutMs: 60000,
        env: { DISPATCH_AGENT_ID: agent.id },
      })
    );
  });

  it("records launch completion when the real moved archive hook fails", async () => {
    const agent = {
      ...localArchiveAgent(),
      status: "archiving" as const,
      workspacePath: path.join(root, "moved"),
    };
    hookAgents.set(agent.id, agent);
    await mkdir(path.join(root, ".dispatch"));
    await mkdir(path.join(agent.workspacePath, ".dispatch"), {
      recursive: true,
    });
    await writeFile(path.join(root, ".dispatch/tools.json"), archiveManifest);
    await writeFile(
      path.join(agent.workspacePath, ".dispatch/tools.json"),
      archiveManifest
    );
    execObserver = (request) => {
      if (
        (request as { target: { checkout: string } }).target.checkout ===
        "moved"
      )
        throw new Error("moved cleanup failed");
    };
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [],
      rowCount: 1,
    }));
    try {
      await executeArchive(
        {
          pool: { query },
          logger: { ...logger, error: vi.fn() },
          localRunnerChild: () => ownershipFixture,
          getRequiredAgent: async () => agent,
          getAgent: async () => agent,
          runtime: { stop: vi.fn(), clearDeliveryState: vi.fn() },
          beginStopStream: vi.fn(),
          settleStream: vi.fn(async () => 0),
          setArchivePhase: vi.fn(),
          setAgentStatus: vi.fn(),
        } as unknown as ArchiveDeps,
        agent.id,
        { onPhaseChange: vi.fn(), onComplete: vi.fn(), onError: vi.fn() }
      );
      const insert = query.mock.calls.find(([sql]) =>
        sql.includes("INSERT INTO pending_archive_cleanups")
      );
      expect(insert?.[1]?.[5]).toBe("archive-launch-complete");
      expect(await readFile(path.join(root, "invoked"), "utf8")).toBe(
        "agt_hook\n"
      );
    } finally {
      execObserver = undefined;
    }
  });

  it("resumes after a disconnect between checkouts without running the acknowledged command twice", async () => {
    const agent = {
      ...localArchiveAgent(),
      workspacePath: path.join(root, "moved"),
    };
    await mkdir(path.join(root, ".dispatch"));
    await mkdir(path.join(agent.workspacePath, ".dispatch"), {
      recursive: true,
    });
    await writeFile(path.join(root, ".dispatch/tools.json"), archiveManifest);
    await writeFile(
      path.join(agent.workspacePath, ".dispatch/tools.json"),
      archiveManifest
    );
    movedOffline = true;
    try {
      const runners = {
        ...nativeRunners,
        recordArchivePhase: async (phase: AgentRecord["archivePhase"]) => {
          agent.archivePhase = phase;
        },
      };
      await expect(
        runLifecycleHook("archive", agent, logger, runners)
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(agent.archivePhase).toBe("archive-launch-complete");
      movedOffline = false;
      await runLifecycleHook("archive", agent, logger, runners);
      expect(await readFile(path.join(root, "invoked"), "utf8")).toBe(
        "agt_hook\n"
      );
      expect(
        await readFile(path.join(agent.workspacePath, "invoked"), "utf8")
      ).toBe("agt_hook\n");
      expect(agent.archivePhase).toBe("archive-hooks-complete");
      agent.archivePhase = "archive-hook-running";
      await expect(
        runLifecycleHook("archive", agent, logger, runners)
      ).rejects.toMatchObject({ code: "unknown_outcome" });
    } finally {
      movedOffline = false;
    }
  });

  it("previews configured cascade cleanup without running hooks", async () => {
    const plain = path.join(root, "plain");
    const configured = path.join(root, "configured");
    await repoWithStopHook(plain);
    await mkdir(path.join(configured, ".dispatch"), { recursive: true });
    const description =
      "Permanently deletes the owned isolated dev database and logs.";
    await writeFile(
      path.join(configured, ".dispatch", "tools.json"),
      JSON.stringify({
        hooks: {
          archive: {
            command: ["sh", "-c", "echo wiped > archived"],
            description,
          },
        },
      })
    );
    const agents = new Map<string, AgentRecord>([
      [
        "parent",
        {
          id: "parent",
          placement: controllerPlacement(),
          cwd: plain,
        } as AgentRecord,
      ],
      [
        "child",
        {
          id: "child",
          placement: controllerPlacement(),
          cwd: plain,
          worktreePath: plain,
          launchCwd: configured,
        } as AgentRecord,
      ],
    ]);
    for (const [id, row] of agents) hookAgents.set(id, row);
    const getRequiredAgent = vi.fn(async (id: string) => agents.get(id)!);
    const pool = {
      query: vi.fn(async (_sql: string, [id]: [string]) => ({
        rows: id === "parent" ? [{ id: "child" }] : [],
      })),
    } as unknown as Pool;

    await expect(
      previewArchive(
        { pool, getRequiredAgent, localRunnerChild: () => ownershipFixture },
        "parent",
        vi.fn()
      )
    ).resolves.toEqual({
      worktreeStatus: null,
      subAgentCount: 1,
      cleanupDescriptions: [description],
    });
    await expect(
      readFile(path.join(configured, "archived"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("puts each of a hook's runner requests through the fence retry", async () => {
  const refused = new Set(["read", "run"]);
  const kinds: string[] = [];
  const call = vi.fn(async (_runner, op, input) => {
    return operationOutcome(op as OpName, async () => {
      const kind = op === "checkout.read" ? "read" : "run";
      kinds.push(input.target.checkout + " " + kind);
      if (refused.delete(kind)) throw new Error("fenced");
      if (kind === "read")
        return {
          data: JSON.stringify({ hooks: { stop: { command: ["true"] } } }),
          digest: "a".repeat(64),
        };
      return { exitCode: 0, stderr: "", stdout: "", truncated: false };
    }) as never;
  });
  await runLifecycleHook(
    "stop",
    {
      id: "session",
      cwd: "/machine/work",
      placement: placementForRunner("machine"),
    } as AgentRecord,
    logger,
    {
      remote: { call } as unknown as RemoteRunnerService,
    },
    (request) => request().catch(request)
  );
  expect(kinds).toEqual([
    "launch read",
    "launch read",
    "launch run",
    "launch run",
    "moved read",
    "moved run",
  ]);
});

it("reports a runner hook failure and still runs the moved checkout on each teardown attempt", async () => {
  const warn = vi.fn();
  const call = vi.fn(async (_runner, op, input) => {
    return operationOutcome(op as OpName, async () => {
      const checkout = input.target.checkout;
      if (op === "checkout.read")
        return {
          data: JSON.stringify({
            hooks: { stop: { command: ["cleanup", checkout] } },
          }),
          digest: "a".repeat(64),
        };
      return {
        exitCode: checkout === "launch" ? 23 : 0,
        stderr: "cleanup failed",
        stdout: "",
        truncated: false,
      };
    }) as never;
  });
  const remote = { call } as unknown as RemoteRunnerService;
  const agent = {
    id: "session",
    cwd: "/machine/work",
    placement: placementForRunner("machine"),
  } as AgentRecord;
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      runLifecycleHook("stop", agent, { ...logger, warn }, { remote })
    ).resolves.toBeUndefined();
  }
  expect(
    call.mock.calls.map(([, op, input]) => [
      input.target.checkout,
      op === "checkout.read" ? "read" : "run",
    ])
  ).toEqual([
    ["launch", "read"],
    ["launch", "run"],
    ["moved", "read"],
    ["moved", "run"],
    ["launch", "read"],
    ["launch", "run"],
    ["moved", "read"],
    ["moved", "run"],
  ]);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      checkout: "launch",
      exitCode: 23,
      stderr: "cleanup failed",
    }),
    expect.any(String)
  );
});

it("runs a retained launch folder's archive hook through the in-process runner and rejects a replaced folder", async () => {
  const { startInProcessCheckoutRunner } =
    await import("./helpers/inprocess-checkout-runner.js");
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "archive-launch-child-"))
  );
  const launch = path.join(root, "launch");
  const worktree = path.join(root, "worktree");
  await mkdir(path.join(launch, ".dispatch"), { recursive: true });
  await mkdir(worktree);
  await writeFile(
    path.join(launch, ".dispatch/tools.json"),
    JSON.stringify({
      hooks: { archive: { command: ["sh", "-c", "printf x >> invoked"] } },
    })
  );
  const agent = {
    id: "legacy_archive",
    cwd: worktree,
    worktreePath: worktree,
    launchCwd: launch,
    workspacePath: null,
    placement: controllerPlacement(),
  } as AgentRecord;
  const child = await startInProcessCheckoutRunner({
    agents: [agent],
    execute: executeHook,
  });
  try {
    await child.session.call("workspace.describe", {
      session: agent.id as never,
    });
    const runners = { child: () => child.session };
    await runHook("archive", agent, logger, runners);
    expect(await readFile(path.join(launch, "invoked"), "utf8")).toBe("x");
    const parked = path.join(root, "parked");
    let requests = 0;
    await expect(
      runHook("archive", agent, logger, runners, async (request) => {
        if (++requests === 4) {
          await rename(launch, parked);
          await mkdir(launch);
        }
        return request();
      })
    ).rejects.toMatchObject({ code: "stale" });
    expect(await readFile(path.join(parked, "invoked"), "utf8")).toBe("x");
    await expect(readFile(path.join(launch, "invoked"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await child.stop();
    await rm(root, { recursive: true, force: true });
  }
});
