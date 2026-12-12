import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";
import {
  applied,
  pathFromWire,
  displayPath,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { BindingStore } from "../src/local/bindings.js";
import { WriteFence } from "../src/local/fence.js";
import { serveSocket } from "../src/local/socket-server.js";
import { workspaceHandlers } from "../src/core/workspace.js";
import { runInProcessCli } from "./helpers/inprocess-cli.js";
import {
  runCheckoutWorker,
  workspaceWorkload,
} from "../src/workload/agents/checkout-worker.js";

it.each(["local", "managed"] as const)(
  "%s resumes an interrupted launch after its pushed base is deleted, then reuses the checkout",
  async (lane) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "deleted-base-resume-"))
    );
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    let connection: LocalSocketConnection | undefined;
    let close = () => {};
    const output = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const repo = join(root, "repo");
      git(root, "init", "-b", "main", repo);
      git(
        repo,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "base"
      );
      const origin = join(root, "origin.git");
      git(root, "clone", "--bare", repo, origin);
      git(repo, "remote", "add", "origin", origin);
      git(repo, "branch", "parent");
      git(repo, "push", "origin", "main", "parent");
      const state = join(root, "state");
      const store = new BindingStore(state);
      let attempts = 0;
      let startupOutput = "";
      const socket = join(root, "r.sock");
      const nonce = randomBytes(8).toString("hex");
      const server = await serveSocket(
        socket,
        nonce,
        {
          calls: workspaceHandlers(state, store, {
            ...workspaceWorkload,
            async create(spec, at) {
              if (++attempts === 1)
                throw new Error("interrupted before creation");
              if (lane === "local") return workspaceWorkload.create(spec, at);
              await mkdir(at);
              const result = await runInProcessCli(
                () =>
                  runCheckoutWorker(["workspace.create"], {
                    launchProbes: {} as never,
                  }),
                JSON.stringify([{ ...spec, at }])
              );
              startupOutput += result.stderr;
              const reply = JSON.parse(result.stdout);
              if (reply.error) throw new Error(reply.error.message);
              return reply.data;
            },
          }),
        },
        new WriteFence(false)
      );
      close = () => server.close();
      connection = await LocalSocketConnection.connect({ socket, nonce });
      const session = sessionFromWire("recover");
      await expect(
        connection
          .call("workspace.prepare", {
            session,
            source: { directory: pathFromWire(repo) },
            worktree: {
              name: "Recovery",
              branch: "child",
              base: "parent",
              create: true,
            },
            copyIgnored: [],
            installDependencies: false,
          })
          .then(applied)
      ).rejects.toThrow("interrupted before creation");
      git(repo, "push", "origin", ":parent");
      git(repo, "branch", "-D", "parent");
      const resumed = applied(
        await connection.call("workspace.resume", { session })
      );
      expect(resumed?.branch).toBe("child");
      const checkout = displayPath(resumed!.path);
      expect(git(checkout, "rev-parse", "HEAD")).toBe(
        git(repo, "rev-parse", "origin/main")
      );
      if (lane === "local") {
        expect(git(checkout, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(
          "origin/main"
        );
      }
      expect(
        startupOutput +
          output.mock.calls.map(([value]) => String(value)).join("")
      ).toContain(
        "Base branch parent is missing on origin; using origin/main."
      );
      expect(
        applied(await connection.call("workspace.resume", { session }))?.path
      ).toEqual(resumed!.path);
      expect(attempts).toBe(2);
    } finally {
      connection?.close();
      close();
      output.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }
);
