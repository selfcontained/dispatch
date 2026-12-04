import {
  applied,
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
/*
 * The local adapter's mutations honour the app's update fence. The app's own
 * local runner process (supervisor and fence, `startLocalRunnerProcess`)
 * runs the real child; it is frozen, then disconnected from the app's
 * session. While the fence is wanted, a mutation the child cannot take is
 * `fenced` here too and never reaches the in-process port; reads still
 * answer. Thawed, mutations are made again.
 */
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
const embeddedBuild = { version: "1.0.0-fixture", revision: "a".repeat(40) };
import {
  sessionFilesWorkload,
  workspaceWorkload,
} from "../../runner/src/workload/agents/checkout-worker.js";
import { withSessionFileBlob } from "../../runner-client/src/session-files.js";
import { runnerDirectory } from "../../runner-host/src/runners/directory.js";
import {
  startLocalRunnerProcess,
  type LocalRunnerProcess,
} from "../../runner-host/src/runners/local.js";
import { controllerPlacement } from "../../runner-host/src/runners/placement.js";

const entry = fileURLToPath(
  new URL("./fixtures/local-runner-entry.ts", import.meta.url)
);
const bun = process.versions.bun
  ? process.execPath
  : (process.env.BUN_BINARY ?? "bun");

const agentId = "agt_fence1";
const session = sessionFromWire(agentId);
let root: string;
let repo: string;
let worktree: string;
let local: LocalRunnerProcess;
let readies = 0;

const row = (worktreePath: string | null = null) => ({
  id: agentId,
  cwd: repo,
  worktreePath,
  workspacePath: null,
  placement: controllerPlacement(),
});
const adapter = (worktreePath: string | null = null) =>
  runnerDirectory({ child: () => local.runner }, row(worktreePath)).for(
    controllerPlacement()
  );

const outcome = (run: () => Promise<unknown>) =>
  run().then(
    () => "made",
    (error: { code?: string }) => error.code ?? "failed"
  );

/** Each mutation the adapter serves, and what it would have changed. */
const mutations = (digest: string, identity: string) => ({
  "checkout.write": () =>
    adapter()
      .call("checkout.write", {
        target: { session, checkout: "current" },
        path: "fenced.txt",
        data: "x",
        expectedDigest: null,
      })
      .then(applied),
  "checkout.exec (file digest)": () =>
    adapter()
      .call("checkout.exec", {
        target: { session },
        guard: { path: "a.txt", digest },
        argv: ["touch", "exec-ran.txt"],
        env: {},
        timeoutMs: 5000,
        maxOutput: null,
        shell: "direct",
      })
      .then(applied),
  "checkout.exec (resolved root)": () =>
    adapter()
      .call("checkout.exec", {
        target: { session, checkout: "launch" },
        guard: { root: pathFromWire(repo), identity },
        argv: ["touch", "exec-ran.txt"],
        env: {},
        timeoutMs: 5000,
        maxOutput: null,
        shell: "direct",
      })
      .then(applied),
  // Admission also precedes wire validation for a malformed request.
  "checkout.exec (malformed)": () =>
    adapter()
      .call("checkout.exec", {
        target: { session, checkout: "current" },
        command: ["touch", "exec-ran.txt"],
        stdin: null,
        timeoutMs: 5_000,
        env: {},
        maxOutputBytes: 1_000,
      } as unknown as Req<"checkout.exec">)
      .then(applied),
  "workspace.select": () =>
    adapter().call("workspace.select", {
      session,
      path: pathFromWire(join(root, "elsewhere")),
    }),
  "workspace.release": () =>
    adapter(worktree).call("workspace.release", {
      session,
      deleteBranch: false,
      originalBranch: null,
    }),
  "files.put": () =>
    withSessionFileBlob(
      {
        path: join(root, "upload.txt"),
        purpose: "prompt",
        // A local transfer hands over the path; it never reads these ports.
        async digest() {
          throw new Error("Unexpected fixture digest read");
        },
        async source() {
          throw new Error("Unexpected fixture source read");
        },
      },
      (blob) =>
        adapter()
          .call("files.put", {
            session,
            name: "upload.txt",
            size: 0,
            digest: "",
            blob,
          })
          .then(applied)
    ),
});

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "update-fence-")));
  repo = join(root, "repo");
  worktree = join(root, "worktree");
  await mkdir(repo);
  await mkdir(join(root, "elsewhere"));
  await mkdir(worktree);
  execFileSync("git", ["init", "-q", repo]);
  await writeFile(join(repo, "a.txt"), "a");
  await writeFile(join(root, "upload.txt"), "u");
  await mkdir(join(root, "state"));
  const ready = new Promise<void>((resolve) => {
    const started = startLocalRunnerProcess({
      stateRoot: join(root, "state"),
      filesRoot: join(root, "state"),
      build: {
        version: embeddedBuild.version,
        revision: embeddedBuild.revision,
      },
      log: { info() {}, warn() {} },
      command: [bun, entry, "local-runner"],
      onReady: () => {
        readies += 1;
        resolve();
      },
    });
    if (!started)
      throw new Error("Local runner fixture requires a built-in registration");
    local = started;
  });
  await ready;
  applied(
    await local.runner.call("workspace.prepare", {
      session,
      source: { directory: pathFromWire(repo) },
      copyIgnored: [],
      installDependencies: false,
    })
  );
}, 60_000);

afterAll(async () => {
  await local?.stop();
  await rm(root, { recursive: true, force: true });
});

describe("mutations while the app's update fence is wanted", () => {
  it("are refused by a frozen child, and here while it is away; reads answer", async () => {
    const here = [
      vi.spyOn(workspaceWorkload, "release"),
      vi.spyOn(sessionFilesWorkload, "put"),
    ];
    try {
      const manifest = await adapter().call("checkout.read", {
        target: { session, checkout: "current" },
        mode: "command-manifest",
        encoding: "utf8",
        maxBytes: null,
        path: "a.txt",
      });
      const dir = await stat(repo, { bigint: true });
      expect(manifest?.digest).toBeTruthy();
      const requests = mutations(manifest!.digest!, `${dir.dev}:${dir.ino}`);
      await local.freeze();
      expect(local.frozen).toBe(true);
      // Reachable and frozen: the child refuses.
      for (const [op, run] of Object.entries(requests))
        expect(await outcome(run), op).toBe("fenced");
      // Disconnected operations are unavailable while the updater keeps its fence.
      local.runner.setEndpoint(null);
      for (const [op, run] of Object.entries(requests))
        expect(await outcome(run), op).toBe("unavailable");
      for (const spy of here) expect(spy).not.toHaveBeenCalled();
      await expect(stat(join(repo, "exec-ran.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        adapter().call("path.resolve", { path: repo, git: false })
      ).rejects.toMatchObject({ code: "unavailable" });
      await local.thaw();
      expect(local.frozen).toBe(false);
      expect(await outcome(requests["checkout.write"])).toBe("unavailable");
    } finally {
      for (const spy of here) spy.mockRestore();
    }
  }, 60_000);
});
