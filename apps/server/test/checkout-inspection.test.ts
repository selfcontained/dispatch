import { testCheckoutRunners } from "./helpers/checkout-runner.js";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { inspectCheckout } from "./helpers/checkout-inspection.js";
import * as baseRefHelpers from "../../../packages/runner/src/workload/shared/git/base-ref.js";
import {
  inspectAgentCheckout,
  readAgentStats,
  readAgentView,
} from "./helpers/checkout-runner.js";
import { agentComparisonBase } from "../src/agents/effective-base.js";
import type { AgentRecord } from "../src/agents/types.js";
import type { DiffResponse } from "@dispatch/shared";
import {
  archiveObservation,
  archiveRunner,
} from "./helpers/archive-checkout.js";
import {
  controllerPlacement,
  placementForRunner,
} from "./helpers/runner-host-public.js";
import {
  pathFromWire,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { archiveCheckout } from "./helpers/archive.js";
import { type EnrolledFixture as RemoteRunnerService } from "./helpers/runner-host-public.js";

let scratch: string;
let fixture: string;
let repo: string;
let checkout: string;
let bin: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function put(root: string, file: string, content: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

beforeAll(() => {
  scratch = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "dispatch-checkout-inspection-"))
  );
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeEach(() => {
  fixture = mkdtempSync(path.join(scratch, "repo-"));
  repo = path.join(fixture, "origin");
  checkout = path.join(fixture, "linked worktree");
  bin = path.join(fixture, "bin");
  mkdirSync(bin);
  mkdirSync(repo);
  vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Checkout test");
  git(repo, "config", "commit.gpgsign", "false");
  put(repo, "rename source.txt", "rename");
  put(repo, "cancel.txt", "original");
  put(repo, "deleted.txt", "delete");
  put(repo, "unstaged.txt", "before");
  put(repo, ".gitignore", "ignore.me\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  git(repo, "worktree", "add", "-b", "feature", checkout);
  git(repo, "remote", "add", "origin", repo);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

// On origin/main, agentDiffTarget and resolveReviewBase both start with
// agent.baseBranch when stored. Git prefers origin/<branch> over <branch>.
describe("local existing-branch comparison", () => {
  it.each([
    { name: "ahead with edits", pushed: true, ahead: true, dirty: true },
    { name: "fully pushed", pushed: true },
    { name: "local-only with edits", dirty: true },
    {
      name: "PR head with edits",
      pushed: true,
      ahead: true,
      dirty: true,
      pr: true,
    },
    {
      name: "plain checkout with a stored base",
      pushed: true,
      ahead: true,
      dirty: true,
      plain: true,
    },
    {
      name: "plain checkout with only an upstream",
      pushed: true,
      ahead: true,
      dirty: true,
      plain: true,
      implicit: true,
    },
    {
      name: "plain local-only checkout with no stored base",
      ahead: true,
      dirty: true,
      plain: true,
      implicit: true,
    },
    {
      name: "plain PR head with an upstream and no stored base",
      pushed: true,
      ahead: true,
      dirty: true,
      pr: true,
      plain: true,
      implicit: true,
    },
  ])("$name", async ({ pushed, ahead, dirty, pr, plain, implicit }) => {
    const origin = path.join(fixture, "bare-origin");
    git(fixture, "init", "--bare", origin);
    git(repo, "remote", "set-url", "origin", origin);
    git(repo, "push", "origin", "main");
    if (plain) {
      git(repo, "worktree", "remove", checkout);
      git(repo, "switch", "feature");
    }
    const cwd = plain ? repo : checkout;
    put(cwd, "branch.txt", "branch work\n");
    git(cwd, "add", "branch.txt");
    git(cwd, "commit", "-m", "existing branch work");
    if (pushed) git(cwd, "push", "-u", "origin", "feature");
    if (ahead) {
      put(cwd, "ahead.txt", "unpushed work\n");
      git(cwd, "add", "ahead.txt");
      git(cwd, "commit", "-m", "additional branch work");
    }
    if (dirty) put(cwd, "unstaged.txt", "working tree edit\n");
    if (pr) {
      writeFileSync(
        path.join(bin, "gh"),
        `#!/bin/sh
cat <<'JSON'
{"number":1,"url":"https://example.invalid/pr/1","title":"Test PR","state":"OPEN","isDraft":false,"headRefName":"feature","baseRefName":"main"}
JSON
`
      );
    }

    const agent = {
      id: "agt_local",
      cwd,
      worktreePath: plain ? null : cwd,
      worktreeBranch: plain ? null : "feature",
      baseBranch: implicit ? null : "feature",
    };
    const expectedRef = pushed
      ? "origin/feature"
      : implicit
        ? "origin/main"
        : "feature";
    const expectedCommitted =
      implicit && !pushed
        ? ["ahead.txt", "branch.txt"]
        : ahead && pushed
          ? ["ahead.txt"]
          : [];
    const expectedFiles = dirty
      ? [...expectedCommitted, "unstaged.txt"]
      : expectedCommitted;
    const expectedSha = git(cwd, "rev-parse", expectedRef);

    for (const includeUncommitted of [true, false]) {
      const expected = includeUncommitted ? expectedFiles : expectedCommitted;
      const view = { baseBranch: null, includeUncommitted };
      const diff = (await readAgentView(
        agent,
        {
          kind: "diff",
          ...view,
          ignoreWhitespace: false,
        },
        testCheckoutRunners(agent)
      )) as DiffResponse;
      expect(diff.baseRef).toBe(expectedSha);
      expect(diff.files.map((file) => file.path).sort()).toEqual(expected);
      expect(
        await readAgentView(
          agent,
          { kind: "stats", ...view },
          testCheckoutRunners(agent)
        )
      ).toMatchObject({
        files: expected.length,
      });
    }
    expect(
      await readAgentStats(agent.id, agent, testCheckoutRunners(agent))
    ).toMatchObject({
      kind: "success",
      stats: { files: expectedFiles.length },
    });
    expect(
      await inspectAgentCheckout(
        agent as AgentRecord,
        {
          kind: "changes",
          baseBranch: await agentComparisonBase(agent, "review"),
        },
        testCheckoutRunners(agent as AgentRecord)
      )
    ).toMatchObject(
      implicit && pr
        ? {
            baseRef: "origin/main",
            files: [...expectedFiles, "branch.txt"].sort(),
          }
        : { baseRef: expectedRef, files: expectedFiles }
    );
  });
});

describe("native executor base", () => {
  const agent = () => ({
    id: "agt_local",
    cwd: checkout,
    worktreePath: null,
    baseBranch: null,
    workspacePath: null,
  });

  it("refuses a native owner review when no base can be resolved", async () => {
    git(checkout, "fetch", "origin", "main");
    const resolve = vi
      .spyOn(baseRefHelpers, "resolveBaseRef")
      .mockResolvedValue(null);
    const query = { kind: "changes", baseBranch: "unlisted" } as const;
    try {
      await expect(
        inspectAgentCheckout(
          agent() as AgentRecord,
          query,
          testCheckoutRunners(agent() as AgentRecord)
        )
      ).rejects.toThrow("Could not resolve checkout base");
      await expect(inspectCheckout(checkout, query)).rejects.toThrow(
        "Could not resolve checkout base"
      );
    } finally {
      resolve.mockRestore();
    }
  });

  it("lists an untracked nested repository for a native owner review like main", async () => {
    put(checkout, "inner/work.txt", "nested work");
    git(path.join(checkout, "inner"), "init", "-q");
    const reply = await inspectAgentCheckout(
      agent() as AgentRecord,
      {
        kind: "changes",
        baseBranch: "main",
      },
      testCheckoutRunners(agent() as AgentRecord)
    );
    expect(reply).toMatchObject({ kind: "changes" });
    expect(reply.kind === "changes" && reply.files).toContain("inner/");
  });

  it("ignores a recorded runner base and falls back like main", async () => {
    git(repo, "branch", "trunk");
    git(checkout, "fetch", "origin", "trunk");
    git(checkout, "config", "branch.feature.runnerReviewBase", "trunk");
    const query = { kind: "changes", baseBranch: null } as const;
    // A runner checkout still consults the recorded base when sent none.
    expect(await inspectCheckout(checkout, query)).toMatchObject({
      baseRef: "origin/trunk",
    });
    // No PR, no upstream: origin/main, as main's local owner review did.
    expect(
      await inspectCheckout(checkout, query, { recordedBase: false })
    ).toMatchObject({ baseRef: "origin/main" });
    expect(
      await inspectAgentCheckout(
        agent() as never,
        query,
        testCheckoutRunners(agent() as never)
      )
    ).toMatchObject({
      baseRef: "origin/main",
    });
  });
});

/** App policy sees a scripted public observation; package tests cover filesystem removal. */
function localSession(
  row: {
    id: string;
    worktreePath: string;
    worktreeBranch: string;
    baseBranch: string;
  },
  state: "clean" | "dirty" | "unmerged" | "changed"
) {
  const observation = {
    ownership: "owned" as const,
    owner: row.id,
    borrowers: [],
    checkout: {
      path: pathFromWire(row.worktreePath),
      branch: row.worktreeBranch,
      stateId: "0".repeat(64),
      unmerged: state === "unmerged",
      changedFiles: state === "unmerged" ? ["draft.txt"] : [],
      uncommittedFiles:
        state === "dirty" || state === "changed" ? ["?? draft.txt"] : [],
    },
  };
  const release = vi.fn(async () => ({ removed: true }));
  const child = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    call: async (op: string) => {
      if (op === "workspace.observe") return observation;
      if (op === "workspace.release") return release();
      throw new Error(`Unexpected fixture call ${op}`);
    },
  } as unknown as Runner;
  return Object.assign(
    archiveRunner(
      { child: () => child },
      { ...row, cwd: repo },
      controllerPlacement()
    ),
    { release }
  );
}

async function observeThrough(runner: Runner, id: string) {
  return archiveObservation(
    await runner.call("workspace.observe", { session: sessionFromWire(id) })
  );
}

async function releaseThrough(
  runner: Runner,
  row: { id: string; worktreeBranch: string; baseBranch: string }
) {
  const { removed } = await runner.call("workspace.release", {
    session: sessionFromWire(row.id),
    deleteBranch: row.worktreeBranch !== row.baseBranch,
    originalBranch: row.worktreeBranch,
  });
  return removed ? ("released" as const) : ("retained" as const);
}

describe("archive checkout parity", () => {
  it.each(
    (["auto", "keep", "force"] as const).flatMap((mode) =>
      (["clean", "dirty", "unmerged", "changed"] as const).flatMap((state) =>
        (["local", "runner"] as const).map((placement) => ({
          mode,
          state,
          placement,
        }))
      )
    )
  )(
    "$placement $mode with a $state checkout",
    async ({ mode, state, placement }) => {
      const logger = { warn: vi.fn() } as unknown as FastifyBaseLogger;
      const agent = {
        id: "agent-fixture",
        cwd: repo,
        worktreePath: checkout,
        worktreeBranch: "feature",
        baseBranch: "main",
      };
      if (state !== "clean") put(checkout, "draft.txt", state);
      if (state === "unmerged") {
        git(checkout, "add", "draft.txt");
        git(checkout, "commit", "-m", "Unmerged change");
      }
      const runner = localSession(agent, state);
      const observation = await observeThrough(runner, agent.id);
      expect(observation.checkout).toBeTruthy();
      let expectedState = state === "changed" ? "1".repeat(64) : null;
      const pool = {
        query: async (sql: string, params: unknown[]) => {
          if (sql.includes("SELECT archive_checkout_state"))
            return { rows: [{ archive_checkout_state: expectedState }] };
          if (sql.includes("SET archive_checkout_state"))
            expectedState = params[1] as string;
          return { rows: [] };
        },
      } as unknown as Pool;
      const shouldRelease =
        mode === "force" || (mode === "auto" && state === "clean");
      if (placement === "local") {
        await archiveCheckout(pool, logger, agent, mode, true, {}, runner);
      } else {
        const remote = {
          connectionEpoch: () => 1,
          call: async (_id: string, op: string) =>
            op === "workspace.observe"
              ? observation
              : {
                  removed: (await releaseThrough(runner, agent)) === "released",
                },
        } as unknown as RemoteRunnerService;
        const placed = { ...agent, placement: placementForRunner("test") };
        const enrolled = archiveRunner(
          { remote },
          placed,
          placementForRunner("test")
        );
        expect(
          (
            await archiveCheckout(
              pool,
              logger,
              placed,
              mode,
              true,
              {},
              enrolled
            )
          ).kind
        ).toBe(shouldRelease ? "released" : "kept");
      }
      expect(runner.release).toHaveBeenCalledTimes(shouldRelease ? 1 : 0);
    }
  );
});
