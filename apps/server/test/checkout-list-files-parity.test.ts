import {
  applied,
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
/*
 * A local agent's checkout file listing (`listFiles`, owner reviews' and
 * personas' reads) answers as main's in-process `inspectCheckout` does, with
 * no child, and through a real child that serves it.
 */
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inspectAgentCheckout } from "./helpers/public-checkout-runner.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
import type { AgentRecord } from "../src/agents/types.js";
import { startPublicRunner } from "./helpers/public-runner.js";

const agentId = "agt_listfiles1";
let root: string;
let repo: string;
let moved: string;
let child: Awaited<ReturnType<typeof startPublicRunner>>;

const agent = (workspacePath: string | null = null) =>
  ({
    id: agentId,
    cwd: repo,
    worktreePath: null,
    workspacePath,
    placement: controllerPlacement(),
  }) as unknown as AgentRecord;

/** Main: the agent's own folder, read in process. */
const recorded: Record<string, string[]> = {
  ".agents/personas": ["review.md"],
  src: ["b.ts", "link.txt"],
  "src/deep": [],
  missing: [],
  ".git": ["HEAD", "config", "description"],
  notes: ["c.md"],
};
const main = async (_dir: string, path: string) =>
  path === ".git"
    ? {
        error: [
          "Error",
          "Expected a repository-relative worktree file path",
          null,
        ],
      }
    : { reply: { kind: "listFiles", names: recorded[path] } };

const now = (
  path: string,
  runners?: Parameters<typeof inspectAgentCheckout>[2],
  workspacePath: string | null = null
) =>
  inspectAgentCheckout(
    agent(workspacePath),
    { kind: "listFiles", path },
    runners
  ).then(
    (reply) => ({ reply }),
    (error: Error & { status?: number; statusCode?: number }) => ({
      error: [error.constructor.name, error.message, error.status ?? null],
    })
  );

/** Valid folders, answered by main's in-process read. */
/** The runners the manager passes: its own, with the child. */
const viaChild = {
  local: undefined,
  child: () => child.lifecycle.connection()!,
};

const paths = [".agents/personas", "src", "src/deep", "missing", ".git"];
/** Not a checkout folder: refused before any read, as today. */
const invalid = ["", "../outside", "src/../a", "./src"];

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "list-files-")));
  repo = join(root, "repo");
  moved = join(root, "elsewhere");
  await mkdir(join(repo, ".agents", "personas"), { recursive: true });
  await mkdir(join(repo, "src", "deep"), { recursive: true });
  await mkdir(moved);
  execFileSync("git", ["init", "-q", repo]);
  await writeFile(join(repo, "a.txt"), "a");
  await writeFile(join(repo, ".hidden"), "h");
  await writeFile(join(repo, ".agents", "personas", "review.md"), "r");
  await writeFile(join(repo, "src", "b.ts"), "b");
  await symlink(join(repo, "a.txt"), join(repo, "src", "link.txt"));
  await symlink(join(repo, "nowhere"), join(repo, "src", "dangling.txt"));
  await mkdir(join(moved, "notes"));
  await writeFile(join(moved, "notes", "c.md"), "c");
  await mkdir(join(root, "state"));
  child = await startPublicRunner({
    stateRoot: join(root, "state"),
    env: { HOME: root, PATH: process.env.PATH! },
  });
  applied(
    await child.lifecycle.connection()!.call("workspace.prepare", {
      session: sessionFromWire(agentId),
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

describe("listFiles for a local agent", () => {
  it.each(paths)("%j answers as main's, from a real child", async (path) => {
    expect(await now(path, viaChild)).toEqual(await main(repo, path));
  });

  it("lists the moved workspace, as main lists the agent's current folder", async () => {
    await child.lifecycle.connection()!.call("workspace.select", {
      session: sessionFromWire(agentId),
      path: pathFromWire(moved),
    });
    expect(await now("notes", viaChild, moved)).toEqual(
      await main(moved, "notes")
    );
    expect(await now("notes", viaChild, moved)).toEqual(
      await main(moved, "notes")
    );
  });

  it.each(invalid)(
    "%j is refused as an invalid query, as today",
    async (path) => {
      for (const runners of [undefined, viaChild])
        expect(await now(path, runners)).toEqual({
          error: ["AgentError", "Invalid checkout query.", null],
        });
    }
  );
});

describe("listFiles through the agent's runner", () => {
  it("is served by a healthy child: nothing runs here", async () => {
    await child.lifecycle.connection()!.call("workspace.select", {
      session: sessionFromWire(agentId),
      path: null,
    });

    expect(await now("src", viaChild)).toEqual(await main(repo, "src"));
  });
});
