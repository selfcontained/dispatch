import {
  applied,
  displayPath,
  pathFromWire,
  RunnerCallError,
  sessionFromWire,
  type CallName,
  type Runner,
  type Req,
} from "@dispatch/runner-protocol/contract";
/*
 * Strict delivery through a real child: interrupted repeat-safe calls report
 * unavailable, other lost acknowledgements remain unknown_outcome. The
 * controller never executes workload operations to recover a lost child.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createRunnerDirectory } from "@dispatch/runner-host";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
const directory = createRunnerDirectory({
  privateState: {} as never,
  engines: {} as never,
});
const { runnerDirectory, withSessionFileBlob } = directory;
const controllerPlacement = () => directory.placementForRunner("local");
async function putFixtureFile(
  runner: Pick<Runner, "call">,
  session: Req<"files.put">["session"],
  file: string,
  name: string,
  purpose: "prompt"
) {
  const bytes = await readFile(file);
  return withSessionFileBlob(
    {
      path: file,
      purpose,
      digest: async () => createHash("sha256").update(bytes).digest("hex"),
      source: async () => ({
        size: bytes.length,
        open: () => Readable.from([bytes]),
        read: async () => bytes,
      }),
    },
    async (blob) =>
      applied(
        await runner.call("files.put", {
          session,
          name,
          blob,
          size: 0,
          digest: "",
        })
      ).path
  );
}
import {
  sessionFor,
  startTestLocalRunner,
  type TestLocalRunner,
} from "./helpers/local-runner-child.js";

/** Longer than any answer here takes; shorter than the restart backoff. */
const NO_WAIT_MS = 2_500;
const RESTART_BACKOFF_MS = 5_000;

const agentId = "agt_childloss1";
const session = sessionFromWire(agentId);
let root: string;
let repo: string;
let moved: string;
let child: TestLocalRunner;

const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });

const row = (workspacePath: string | null = null) => ({
  id: agentId,
  cwd: repo,
  worktreePath: null,
  workspacePath,
  placement: controllerPlacement(),
});

const adapter = (
  runner: () => Runner | undefined,
  workspacePath: string | null = null
) =>
  runnerDirectory({ child: runner }, row(workspacePath)).for(
    controllerPlacement()
  );

/** An answer as the caller sees it; `computedAt` is when, not what. */
const outcome = (run: () => Promise<unknown>) =>
  run().then(
    (value) => ({
      value:
        value && typeof value === "object" && "computedAt" in value
          ? { ...value, computedAt: "<when>" }
          : value,
    }),
    (error: { code?: string; message?: string }) => ({
      error: error.code ?? error.message,
    })
  );

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "child-loss-")));
  repo = join(root, "repo");
  // A folder outside the checkout: `set_workspace` there is a move.
  moved = join(root, "elsewhere");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(moved);
  await writeFile(join(moved, "b.ts"), "export const b = 1;\n");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "T");
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, "src", "b.ts"), "export const b = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  // A remote, so branch reads answer rather than fail.
  execFileSync("git", ["init", "-q", "--bare", join(root, "origin.git")]);
  git("remote", "add", "origin", join(root, "origin.git"));
  git("push", "-q", "origin", "main");
  await writeFile(join(repo, "a.txt"), "one\ntwo\n");
  await mkdir(join(root, "state"));
  child = startTestLocalRunner(join(root, "state"), {
    backoffMs: RESTART_BACKOFF_MS,
    // The child kills itself at these points once each marker exists.
    env: {
      RUNNER_DIE_BEFORE_RELEASE: join(root, "die-before"),
      RUNNER_DIE_AFTER_RELEASE: join(root, "die-after"),
    },
  });
  await child.ready();
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
  // The child holds the session's folder, as every local launch is bound.
  applied(
    await child.session.call("workspace.prepare", {
      session,
      source: { directory: pathFromWire(repo) },
      copyIgnored: [],
      installDependencies: false,
    })
  );
}, 60_000);

afterAll(async () => {
  await child?.stop();
  await rm(root, { recursive: true, force: true });
});

// A fault sequence owns its supervisor: reconnect callbacks from an earlier
// deliberately killed carrier must not race the next sequence's SIGSTOP.
beforeEach(async () => {
  await child.stop();
  child = startTestLocalRunner(join(root, "state"), {
    backoffMs: RESTART_BACKOFF_MS,
    env: {
      RUNNER_DIE_BEFORE_RELEASE: join(root, "die-before"),
      RUNNER_DIE_AFTER_RELEASE: join(root, "die-after"),
    },
  });
  await child.ready();
});

/**
 * Run `call` on a child that is stopped before it reads the request and
 * killed before it answers; then wait for its replacement.
 */
async function interrupted(call: () => Promise<unknown>, sent?: Promise<void>) {
  const before = child.pids.length;
  const pid = child.current()!.pid;
  process.kill(pid, "SIGSTOP");
  const pending = outcome(call);
  // Upload setup is asynchronous. Wait for its actual transport handoff,
  // rather than killing a later child before the request reaches this socket.
  try {
    await (sent
      ? Promise.race([
          sent,
          delay(2000).then(() => {
            throw new Error("The upload never reached its transport.");
          }),
        ])
      : delay(150));
  } catch (error) {
    process.kill(pid, "SIGKILL");
    throw error;
  }
  const killedAt = performance.now();
  process.kill(pid, "SIGKILL");
  const answer = await pending;
  const ms = performance.now() - killedAt;
  await child.ready(before);
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
  return { answer, ms };
}

const target = { session, checkout: "current" as const };
const reads: Array<[CallName, (at: object) => object]> = [
  ["checkout.list", (at) => ({ target: at, path: "" })],
  ["checkout.preview", (at) => ({ target: at, path: "a.txt" })],
  ["checkout.index", (at) => ({ target: at, generation: "g1" })],
  [
    "checkout.read",
    (at) => ({ target: at, path: "a.txt", encoding: "utf8", maxBytes: null }),
  ],
  [
    "checkout.stats",
    (at) => ({ target: at, base: "main", uncommitted: true, exclude: [] }),
  ],
  [
    "checkout.diff",
    (at) => ({
      target: at,
      base: "main",
      uncommitted: true,
      whitespace: "show",
      exclude: [],
    }),
  ],
  ["checkout.changes", (at) => ({ target: at, base: "main" })],
  [
    "checkout.defaultFiles",
    (at) => ({ target: at, dirs: [".agents"], wait: false }),
  ],
];

describe("a read whose child dies mid-call", () => {
  it.each(reads)(
    "%s for the session reports connection loss and works after the child returns",
    async (op, request) => {
      const run = () =>
        adapter(() => child.session).call(op, request(target) as never);

      const healthy = await outcome(run);
      expect(healthy).not.toHaveProperty("error");
      // The healthy answer is the child's: nothing ran here.

      const { answer, ms } = await interrupted(run);
      expect(answer).toEqual({ error: "unavailable" });
      expect(await outcome(run)).toEqual(healthy);

      expect(ms).toBeLessThan(NO_WAIT_MS);
    },
    30_000
  );

  it.each(reads)(
    "%s for a folder reports connection loss and works after the child returns",
    async (op, request) => {
      const at = { path: pathFromWire(repo) };
      const run = () =>
        adapter(() => child.session).call(op, request(at) as never);

      const healthy = await outcome(run);
      expect(healthy).not.toHaveProperty("error");
      // The healthy answer is the child's: nothing ran here.

      const { answer, ms } = await interrupted(run);
      expect(answer).toEqual({ error: "unavailable" });
      expect(await outcome(run)).toEqual(healthy);

      expect(ms).toBeLessThan(NO_WAIT_MS);
    },
    30_000
  );

  it.each([
    ["git.context", { target }],
    ["git.branches", { target: { path: "" } }],
    ["git.defaultBranch", { target: { path: "" } }],
  ] as const)(
    "%s reports connection loss and works after the child returns",
    async (op, base) => {
      const request =
        "path" in base.target ? { target: { path: pathFromWire(repo) } } : base;
      const run = () =>
        adapter(() => child.session).call(op, request as Req<typeof op>);

      const healthy = await outcome(run);
      expect(healthy).not.toHaveProperty("error");
      // The healthy answer is the child's: nothing ran here.

      const { answer, ms } = await interrupted(run);
      expect(answer).toEqual({ error: "unavailable" });
      expect(await outcome(run)).toEqual(healthy);

      expect(ms).toBeLessThan(NO_WAIT_MS);
    },
    30_000
  );

  it("path.resolve reports connection loss and works after the child returns", async () => {
    const run = () =>
      adapter(() => child.session).call("path.resolve", {
        path: repo,
        projectRoot: true,
      });

    const healthy = await outcome(run);

    const { answer, ms } = await interrupted(run);
    expect(answer).toEqual({ error: "unavailable" });
    expect(await outcome(run)).toEqual(healthy);

    expect(ms).toBeLessThan(NO_WAIT_MS);
  }, 30_000);

  it.each(["inspect", "complete", "remoteHeads"] as const)(
    "serves launch-form %s in the child and reports connection loss until the child returns",
    async (operation) => {
      const target = adapter(() => child.session);
      const run = () => {
        if (operation === "inspect")
          return target.call("path.resolve", { path: repo, automatic: true });
        if (operation === "complete")
          return target.call("path.complete", {
            prefix: repo + "/",
            limit: 20,
          });
        return target.call("git.remoteHeads", { path: repo });
      };

      const healthy = await outcome(run);
      expect(healthy).not.toHaveProperty("error");

      const { answer, ms } = await interrupted(run);
      expect(answer).toEqual({ error: "unavailable" });
      expect(await outcome(run)).toEqual(healthy);

      expect(ms).toBeLessThan(NO_WAIT_MS);
    },
    30_000
  );

  it("reads the moved folder the child would, after set_workspace", async () => {
    // The move goes through the adapter to the child, as `set_workspace` does;
    // the row then records it.
    const selected = await adapter(() => child.session).call(
      "workspace.select",
      { session, path: pathFromWire(moved) }
    );
    expect(selected).toMatchObject({ path: moved, moved: true });
    const request = { target, path: "" } as Req<"checkout.list">;
    const run = () =>
      adapter(() => child.session, moved).call("checkout.list", request);

    const healthy = await outcome(run);
    expect(JSON.stringify(healthy)).toContain("b.ts");

    const { answer } = await interrupted(run);
    expect(answer).toEqual({ error: "unavailable" });
    expect(await outcome(run)).toEqual(healthy);
    // Here, from the folder the row records: the one the child read.

    await adapter(() => child.session, moved).call("workspace.select", {
      session,
      path: null,
    });
  }, 30_000);
});

describe("a child that is not running", () => {
  it.each(reads)("%s reports unavailable immediately", async (op, request) => {
    const down = sessionFor(null);
    try {
      const started = performance.now();
      const answer = await outcome(() =>
        adapter(() => down).call(op, request(target) as never)
      );
      expect(performance.now() - started).toBeLessThan(NO_WAIT_MS);
      expect(answer).toEqual(
        await outcome(() =>
          adapter(() => undefined).call(op, request(target) as never)
        )
      );
    } finally {
      down.close();
    }
  });
});

describe("a mutation whose child dies mid-call", () => {
  it("checkout.write is not made again: the caller gets the lost reply", async () => {
    const file = "written.txt";
    const request = {
      target,
      path: file,
      data: "x",
      expectedDigest: null,
    } as Req<"checkout.write">;
    // Bind the gate's answer for this child before it is stopped.
    await adapter(() => child.session).call("checkout.read", {
      target,
      path: "a.txt",
      encoding: "utf8",
      maxBytes: null,
    });

    const { answer } = await interrupted(() =>
      adapter(() => child.session)
        .call("checkout.write", request)
        .then(applied)
    );
    expect(answer).toEqual({ error: "unknown_outcome" });

    // A write that did land: the same request by hand answers its guard.
    applied(await adapter(() => child.session).call("checkout.write", request));
    expect(
      await outcome(() =>
        adapter(() => child.session)
          .call("checkout.write", request)
          .then(applied)
      )
    ).toEqual({ error: "stale" });
    await rm(join(repo, file), { force: true });
  }, 30_000);

  it("files.put whose reply is lost is a clean error, and the file is as it was", async () => {
    const file = join(root, "upload.txt");
    await writeFile(file, "bytes");
    const putSessionFile = putFixtureFile;
    await adapter(() => child.session).call("checkout.read", {
      target,
      path: "a.txt",
      encoding: "utf8",
      maxBytes: null,
    });
    let handoff!: () => void;
    const sent = new Promise<void>((resolve) => {
      handoff = resolve;
    });
    const originalSend = child.session.sendBlob.bind(child.session);
    const send = vi
      .spyOn(child.session, "sendBlob")
      .mockImplementation((...args) => {
        const pending = originalSend(...args);
        handoff();
        return pending;
      });
    try {
      const { answer } = await interrupted(
        () =>
          putSessionFile(
            adapter(() => child.session),
            session,
            file,
            "upload.txt",
            "prompt"
          ),
        sent
      );
      expect(answer).toEqual({ error: "unknown_outcome" });
      expect(await readFile(file, "utf8")).toBe("bytes");
    } finally {
      send.mockRestore();
    }
  }, 30_000);
});

describe("workspace.release whose reply is lost", () => {
  // Each fault gets a fresh supervisor/session, rather than inheriting pending
  // reconnects from the preceding sequence of deliberately killed carriers.
  beforeEach(async () => {
    await child.stop();
    child = startTestLocalRunner(join(root, "state"), {
      backoffMs: RESTART_BACKOFF_MS,
      env: {
        RUNNER_DIE_BEFORE_RELEASE: join(root, "die-before"),
        RUNNER_DIE_AFTER_RELEASE: join(root, "die-after"),
      },
    });
    await child.ready();
  });
  let owned = "";
  let worktree: string;
  const release = () =>
    runnerDirectory(
      { child: () => child.session },
      {
        id: owned,
        cwd: repo,
        worktreePath: worktree,
        workspacePath: null,
        placement: controllerPlacement(),
      }
    )
      .for(controllerPlacement())
      .call("workspace.release", {
        session: sessionFromWire(owned),
        deleteBranch: false,
        originalBranch: null,
      });

  async function prepareWorktree(name: string) {
    owned = `agt_childloss${name}`;
    const prepared = applied(
      await child.session.call("workspace.prepare", {
        session: sessionFromWire(owned),
        source: { directory: pathFromWire(repo) },
        worktree: { name, branch: `child-loss-${name}`, create: true },
        copyIgnored: [],
        installDependencies: false,
      })
    );
    worktree = displayPath(prepared.worktree!.path);
  }

  it("reports unavailable until the next idempotent release", async () => {
    await prepareWorktree("after");

    await writeFile(join(root, "die-after"), "");
    const answer = await outcome(release);
    expect(existsSync(join(root, "die-after"))).toBe(false);
    expect(existsSync(worktree)).toBe(false); // Removal completed before the lost reply.
    await child.stop();
    child = startTestLocalRunner(join(root, "state"), {
      backoffMs: RESTART_BACKOFF_MS,
    });
    await child.ready();
    // The controller never infers ownership from a path after a lost reply.
    expect(answer).toEqual({ error: "unavailable" });
    expect(await release()).toEqual({ removed: true });
    expect(existsSync(worktree)).toBe(false);
  }, 60_000);
  it("recovers a release after its child crashes before deletion", async () => {
    await prepareWorktree("before");
    const marker = join(root, "die-before");
    await writeFile(marker, "");
    const answer = await outcome(release);
    expect(answer).toEqual({ error: "unavailable" });
    expect(existsSync(marker)).toBe(false); // The child reached the fault, not a not-sent failure.
    expect(existsSync(worktree)).toBe(true);
    await child.stop(); // Cancel backoff; recovery below uses a fresh supervisor.
    child = startTestLocalRunner(join(root, "state"), {
      backoffMs: RESTART_BACKOFF_MS,
    });
    await child.ready();
    expect(existsSync(worktree)).toBe(true); // No controller-side deletion during the outage.
    expect(await release()).toEqual({ removed: true });
    expect(existsSync(worktree)).toBe(false);
  }, 30_000);
});

describe("checkout.watch when the child cannot open it", () => {
  it("reports unavailable and opens at the child after it returns", async () => {
    const down = sessionFor(null);
    try {
      await expect(
        adapter(() => down).open("checkout.watch", { target })
      ).rejects.toMatchObject({ code: "unavailable" });
      down.setEndpoint(child.endpoint());
      await down.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      const { channel } = await adapter(() => down).open("checkout.watch", {
        target,
      });
      let pulses = 0;
      channel.onData(() => pulses++);
      await writeFile(join(repo, "watched.txt"), "1");
      await vi.waitFor(() => expect(pulses).toBeGreaterThan(0), {
        timeout: 5000,
      });
      channel.close();
    } finally {
      down.close();
      await rm(join(repo, "watched.txt"), { force: true });
    }
  });
});

describe("a read the child answers", () => {
  it("keeps a timeout the child answers with: a read's own result, not missed", async () => {
    const timedOut = {
      connection: { state: "ready", epoch: 9, onChange: () => () => {} },
      call: vi.fn(async (op: string) => {
        if (op === "workspace.describe")
          return { path: repo, checkoutRoot: repo, moved: false };
        throw new RunnerCallError({
          code: "timeout",
          message: "git timed out",
        });
      }),
    } as unknown as Runner;

    for (const op of ["checkout.read", "checkout.write"] as const)
      expect(
        await outcome(() =>
          adapter(() => timedOut).call(op, {
            target,
            path: "a.txt",
            ...(op === "checkout.read"
              ? { encoding: "utf8", maxBytes: null }
              : { data: "x", expectedDigest: null }),
          } as never)
        ),
        op
      ).toEqual({ error: "timeout" });
  });
});
