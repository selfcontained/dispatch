import { startInProcessCheckoutRunner } from "./helpers/inprocess-checkout-runner.js";
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
/*
 * T09: checkout reads for a local agent go Dispatch → Runners → the local
 * typed in-process Runner → the core → the workload. Every application read
 * is compared byte for byte through two independent fixture bindings.
 * Carrier framing is covered by the runner-client transport tests.
 */
import { memoryChannel } from "./helpers/fake-runner.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RunnerCallError,
  runnerIdFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { CheckoutQuery, CheckoutView } from "@dispatch/runner-protocol";
import {
  inspectAgentCheckout,
  readAgentStats,
  readAgentView,
  sessionRunner,
  target,
} from "./helpers/public-checkout-runner.js";

import { controllerPlacement } from "./helpers/runner-host-public.js";
import { runnerDirectory } from "./helpers/runner-host-public.js";
import { detectAgentIcon, readAgentIcon } from "../src/agents/checkout-icon.js";
import { pathFromWire } from "@dispatch/runner-protocol/contract";
import type { AgentRecord } from "../src/agents/types.js";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });

let repo: string;
let moved: string;
let running: Awaited<ReturnType<typeof startInProcessCheckoutRunner>>;
let session: Awaited<
  ReturnType<typeof startInProcessCheckoutRunner>
>["session"];
let fence: { freeze(): Promise<void>; thaw(): Promise<void> };
let childRuns = 0;
const bound = "agt_bound";
const PNG_OLD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PNG_NEW = Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6, 7]);

const agent = (id: string, extra: Partial<AgentRecord> = {}) =>
  ({
    id,
    cwd: repo,
    worktreePath: null,
    workspacePath: null,
    baseBranch: "main",
    placement: controllerPlacement(),
    gitContext: null,
    ...extra,
  }) as AgentRecord;

const noCommands = {
  requestSession: () => {
    throw new Error("not used");
  },
};
const runners = () => ({
  local: noCommands,
  child: (): Runner => session,
});

beforeAll(async () => {
  repo = temp("child-reads-repo-");
  git(repo, "init", "-q", "-b", "main");
  await mkdir(path.join(repo, "src"));
  await writeFile(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(path.join(repo, ".gitignore"), "ignored/\n");
  await writeFile(path.join(repo, "pixel.png"), PNG_OLD);
  await mkdir(path.join(repo, ".agents", "personas"), { recursive: true });
  await writeFile(
    path.join(repo, ".agents", "personas", "critic.md"),
    "---\nname: Critic\n---\nReview it.\n"
  );
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const origin = temp("child-reads-origin-");
  git(origin, "init", "-q", "--bare", "-b", "main");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "checkout", "-q", "-b", "work");
  await writeFile(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
  await writeFile(path.join(repo, "pixel.png"), PNG_NEW);
  await mkdir(path.join(repo, "src", "__tests__"));
  await writeFile(path.join(repo, "src", "__tests__", "a.test.ts"), "t\n");
  await writeFile(path.join(repo, "src", "b.spec.ts"), "s\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "work");
  await writeFile(path.join(repo, "notes.md"), "untracked\n");
  await mkdir(path.join(repo, "ignored"));
  await writeFile(path.join(repo, "ignored", "x"), "x\n");
  await symlink(path.join(repo, "src"), path.join(repo, "linked"));
  moved = temp("child-reads-moved-");

  running = await startInProcessCheckoutRunner({
    agents: [agent(bound)],
  });
  const peer = running.session;
  session = {
    ...peer,
    call: async (op, input, options) => {
      if (op.startsWith("checkout.") || op.startsWith("git.")) childRuns++;
      return peer.call(op, input, options);
    },
    open: async (op, input, options) => {
      childRuns++;
      return peer.open(op, input, options);
    },
  };
  fence = {
    freeze: () => running.freeze(),
    thaw: () => running.thaw(),
  };
});

afterAll(async () => {
  await running?.stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const views: Array<[string, CheckoutView]> = [
  ["root listing", { kind: "directory", path: "" }],
  ["nested listing", { kind: "directory", path: "src" }],
  ["preview", { kind: "preview", path: "src/a.ts" }],
  ["index", { kind: "index", generation: "g1" }],
  ["stats", { kind: "stats", baseBranch: "main", includeUncommitted: true }],
  [
    "committed stats",
    { kind: "stats", baseBranch: "main", includeUncommitted: false },
  ],
  [
    "diff",
    {
      kind: "diff",
      baseBranch: "main",
      includeUncommitted: true,
      ignoreWhitespace: false,
    },
  ],
  [
    "file diff",
    {
      kind: "fileDiff",
      path: "src/a.ts",
      baseBranch: "main",
      includeUncommitted: true,
      ignoreWhitespace: true,
    },
  ],
  [
    "file diff not in the diff",
    {
      kind: "fileDiff",
      path: "nothing.ts",
      baseBranch: "main",
      includeUncommitted: true,
      ignoreWhitespace: false,
    },
  ],
];

/** The outcome of a read, as a comparable string: value or error. */
async function outcome(read: () => Promise<unknown>) {
  try {
    // The time a computation ran is its only field that may differ.
    return JSON.stringify({ value: await read() }).replace(
      /"computedAt":\d+/g,
      '"computedAt":0'
    );
  } catch (error) {
    const e = error as Error & { statusCode?: number; status?: number };
    return JSON.stringify({
      error: e.constructor.name,
      message: e.message,
      status: e.statusCode ?? e.status ?? null,
    });
  }
}

describe("checkout reads through the local runner child", () => {
  it.each(views)("%s matches the in-process read exactly", async (_, view) => {
    const before = childRuns;
    const viaChild = await outcome(() =>
      readAgentView(agent(bound), view, runners(), "main")
    );
    expect(childRuns).toBe(before + 1);
    const inProcess = await outcome(() =>
      readAgentView(
        agent(bound),
        view,
        testCheckoutRunners(agent(bound)),
        "main"
      )
    );
    expect(viaChild).toBe(inProcess);
  });

  it.each<[string, CheckoutView]>([
    ["a missing file", { kind: "preview", path: "gone.ts" }],
    ["a linked directory", { kind: "directory", path: "linked" }],
    ["a directory preview", { kind: "preview", path: "src" }],
  ])("answers %s with main's error", async (_, view) => {
    const viaChild = await outcome(() =>
      readAgentView(agent(bound), view, runners(), "main")
    );
    expect(viaChild).toBe(
      await outcome(() =>
        readAgentView(
          agent(bound),
          view,
          testCheckoutRunners(agent(bound)),
          "main"
        )
      )
    );
    expect(JSON.parse(viaChild).error).toBe("WorkspaceError");
  });

  it.each<[string, CheckoutQuery]>([
    ["read", { kind: "readFile", path: "src/a.ts" }],
    ["read missing", { kind: "readFile", path: "src/none.ts" }],
    ["read a directory", { kind: "readFile", path: "src" }],
    ["changes", { kind: "changes", baseBranch: "main" }],
    ["changes with no base", { kind: "changes", baseBranch: null }],
  ])("inspection %s matches the in-process read", async (_, query) => {
    const before = childRuns;
    const viaChild = await outcome(() =>
      inspectAgentCheckout(agent(bound), query, runners())
    );
    expect(childRuns).toBe(before + 1);
    expect(viaChild).toBe(
      await outcome(() =>
        inspectAgentCheckout(
          agent(bound),
          query,
          testCheckoutRunners(agent(bound))
        )
      )
    );
  });

  it("diff stats for the refresher match the in-process computation", async () => {
    const viaChild = await readAgentStats(
      bound,
      agent(bound),
      runners(),
      "main"
    );
    const inProcess = await readAgentStats(
      bound,
      agent(bound),
      testCheckoutRunners(agent(bound)),
      "main"
    );
    expect(viaChild.kind).toBe("success");
    const strip = (c: typeof viaChild) =>
      JSON.stringify({ ...c, stats: c.stats && { ...c.stats, computedAt: 0 } });
    expect(strip(viaChild)).toBe(strip(inProcess));
    // a.ts, pixel.png, notes.md and the untracked link; the two test files
    // are left out.
    expect(viaChild.stats?.excludingTests).toEqual({
      files: 4,
      added: 3,
      deleted: 2,
    });
  });

  it("uses the child binding when the controller row has no workspace", async () => {
    const row = agent(bound, { cwd: null as never });
    expect(
      await outcome(() => readAgentView(row, views[0]![1], runners()))
    ).toBe(
      await outcome(() => readAgentView(agent(bound), views[0]![1], runners()))
    );
  });

  it("serves reads while frozen, with Git's optional index refresh off", async () => {
    await fence.freeze();
    try {
      const before = childRuns;
      await readAgentView(agent(bound), views[4]![1], runners(), "main");
      expect(childRuns).toBe(before + 1);
    } finally {
      await fence.thaw();
    }
  });

  it("preserves a large diff reply without truncation", async () => {
    const big = path.join(repo, "big.txt");
    await writeFile(big, "x".repeat(900 * 1024) + "\n");
    try {
      const view: CheckoutView = {
        kind: "fileDiff",
        path: "big.txt",
        baseBranch: "main",
        includeUncommitted: true,
        ignoreWhitespace: false,
      };
      const viaChild = await outcome(() =>
        readAgentView(agent(bound), view, runners(), "main")
      );
      expect(viaChild.length).toBeGreaterThan(900 * 1024);
      expect(viaChild).toBe(
        await outcome(() =>
          readAgentView(
            agent(bound),
            view,
            testCheckoutRunners(agent(bound)),
            "main"
          )
        )
      );
    } finally {
      rmSync(big);
    }
  });

  it.each<[string, CheckoutView]>([
    [
      "new image",
      {
        kind: "image",
        path: "pixel.png",
        side: "new",
        baseBranch: "main",
        includeUncommitted: true,
      },
    ],
    [
      "old image",
      {
        kind: "image",
        path: "pixel.png",
        side: "old",
        baseBranch: "main",
        includeUncommitted: false,
      },
    ],
    [
      "missing image",
      {
        kind: "image",
        path: "none.png",
        side: "new",
        baseBranch: "main",
        includeUncommitted: true,
      },
    ],
  ])("%s matches main's in-process read", async (_, view) => {
    const before = childRuns;
    const viaChild = await outcome(() =>
      readAgentView(agent(bound), view, runners(), "main")
    );
    expect(childRuns).toBe(before + 1);
    expect(viaChild).toBe(
      await outcome(() =>
        readAgentView(
          agent(bound),
          view,
          testCheckoutRunners(agent(bound)),
          "main"
        )
      )
    );
  });

  it("image bytes are the file's bytes", async () => {
    const view = {
      kind: "image",
      path: "pixel.png",
      side: "new",
      baseBranch: "main",
      includeUncommitted: true,
    } as const;
    const bytes = await readAgentView(agent(bound), view, runners(), "main");
    expect(Buffer.from(bytes as string, "base64")).toEqual(PNG_NEW);
  });

  it("default-branch files match main's in-process read", async () => {
    const query: CheckoutQuery = {
      kind: "defaultBranchFiles",
      directories: [".agents/personas"],
      waitForRefresh: true,
    };
    const before = childRuns;
    const viaChild = await inspectAgentCheckout(agent(bound), query, runners());
    expect(childRuns).toBe(before + 1);
    expect(viaChild).toMatchObject({
      kind: "defaultBranchFiles",
      hasOrigin: true,
      files: [
        {
          path: ".agents/personas/critic.md",
          content: "---\nname: Critic\n---\nReview it.\n",
        },
      ],
    });
    expect(JSON.stringify(viaChild)).toBe(
      JSON.stringify(
        await inspectAgentCheckout(
          agent(bound),
          query,
          testCheckoutRunners(agent(bound))
        )
      )
    );
  });

  it("forwards explicit watch pulses and closes the memory carrier", async () => {
    const memory = memoryChannel();
    running.fixture.stream("checkout.watch", (input) => {
      expect(input).toEqual({
        target: { session: bound, checkout: "current" },
      });
      return { info: {}, channel: memory.client };
    });
    const before = childRuns;
    const { channel } = await sessionRunner(runners(), agent(bound)).open(
      "checkout.watch",
      { target: target(agent(bound)) }
    );
    expect(childRuns).toBe(before + 1);
    let pulses = 0;
    let notify!: () => void;
    channel.onData(() => {
      pulses++;
      notify();
    });
    const next = () =>
      new Promise<void>((resolve) => {
        notify = resolve;
      });
    const first = next();
    memory.incoming.write(JSON.stringify({ changed: true }) + "\n");
    await first;
    expect(pulses).toBe(1);
    const second = next();
    memory.incoming.write(JSON.stringify({ changed: true }) + "\n");
    await second;
    expect(pulses).toBe(2);
    const closed = new Promise<void>((resolve) =>
      memory.client.once("close", resolve)
    );
    channel.close();
    await closed;
    expect(memory.client.destroyed).toBe(true);
  });

  it("reports unavailable when the child cannot be reached", async () => {
    const closed = {
      connection: { state: "unavailable", epoch: 0, onChange: () => () => {} },
      call: async () => {
        throw new RunnerCallError({ code: "unavailable", message: "closed" });
      },
    } as unknown as Runner;
    for (const [, view] of views) {
      const result = JSON.parse(
        await outcome(() =>
          readAgentView(agent(bound), view, { child: () => closed }, "main")
        )
      );
      expect(result).toMatchObject({ error: "AgentError", status: 503 });
    }
  });

  describe("a folder before any session exists (T15c)", () => {
    const local = (child: Runner | undefined) =>
      runnerDirectory({ child: () => child }).for(controllerPlacement());
    let folder: string;
    beforeAll(async () => {
      folder = temp("child-reads-icon-");
      await mkdir(path.join(folder, "assets"));
      await writeFile(path.join(folder, "assets", "logo.png"), PNG_NEW);
    });
    const at = () => ({ path: pathFromWire(folder) });
    const icon = async (runner: Runner) => {
      const found = await detectAgentIcon(runner, at());
      return {
        found,
        bytes: found ? await readAgentIcon(runner, at(), found) : null,
      };
    };

    it("reads the icon in the child, as the in-process read does", async () => {
      const before = childRuns;
      const viaChild = await icon(local(session));
      expect(childRuns).toBeGreaterThan(before);
      expect(await icon(local(undefined))).toEqual({
        found: null,
        bytes: null,
      });
      expect(viaChild.found).toBe("assets/logo.png");
      expect(viaChild.bytes).toEqual(PNG_NEW);
    });

    it("keeps a refusal the child answered with", async () => {
      const refusing = {
        connection: { state: "ready", epoch: 1 },
        call: async () => {
          throw new RunnerCallError({ code: "forbidden", message: "no" });
        },
      } as unknown as Runner;
      await expect(
        local(refusing).call("checkout.read", {
          target: at(),
          path: "assets/logo.png",
          encoding: "base64",
          maxBytes: null,
        })
      ).rejects.toMatchObject({ code: "forbidden" });
    });
  });
});
