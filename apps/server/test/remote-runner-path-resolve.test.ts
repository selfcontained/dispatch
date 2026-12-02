import { streamHelper } from "./helpers/stream-helper.js";
import { embeddedBuild } from "../src/agents/build-identity.js";
import { gitSha, packageVersion } from "../src/generated/runtime-assets.js";
/*
 * The Linux runner's path.resolve (a launch folder an agent on this runner
 * names, D7): resolved by a worker the supervisor starts under the
 * workload's own uid/gid (setpriv, no new privileges, no capabilities) in
 * its login environment, so `~` is the workload's HOME and every stat and
 * realpath has only the workload's access. No session binding is read.
 */
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  configureEnrolledRunner,
  reportIdentity,
  dial,
  spawnWorker,
  bound,
  passwdShell,
} from "./helpers/enrolled-runner-mocks.js";

import { createSessionCore } from "@dispatch/runner/cli";
import { runRemoteRunner } from "../../../packages/runner/src/workload/agents/remote/runner.js";

const resolved = {
  resolvedPath: "/fixture/src/app",
  canonicalPath: "/srv/app",
  exists: true,
  isDirectory: true,
  isGitRepo: false,
  privacyRestricted: false,
  projectRoot: null,
  git: null,
};

let root: string;
let config: string;

beforeEach(async () => {
  vi.resetAllMocks();
  bound.calls = 0;
  root = await mkdtemp(path.join(os.tmpdir(), "dispatch-runner-path-"));
  config = await configureEnrolledRunner(root, resolved);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const resolve = (id: number, input: object, op = "path.resolve") =>
  Buffer.from(JSON.stringify({ id, op, input }) + "\n");
it("resolves a folder as the workload, never as the supervisor", async () => {
  const socket = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    destroy: vi.fn(),
    writableLength: 0,
    destroyed: false,
  });
  const end = new Error("end simulated runner");
  dial.mockReturnValueOnce(socket).mockImplementation(() => {
    throw end;
  });
  const running = runRemoteRunner(config, {
    build: embeddedBuild,
    healthBuild: { version: packageVersion, revision: gitSha },
    streamHelper,
    updateLayout: {
      config,
      installed: path.join(root, "dispatch"),
      staging: path.join(root, "staging"),
      state: path.join(root, "update-state"),
    },
    updateIdentity: null,
    createSessions: createSessionCore,
  }).catch((error) => error);
  try {
    await vi.waitFor(() => expect(dial).toHaveBeenCalledTimes(1));
    socket.emit("secureConnect");

    const request = { path: "~/src/../app", projectRoot: true };
    socket.emit("data", resolve(1, request));
    await vi.waitFor(() =>
      expect(
        socket.write.mock.calls.some(
          ([line]) =>
            String(line).includes('"id":1') && String(line).includes("/srv/app")
        )
      ).toBe(true)
    );
    expect(spawnWorker).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnWorker.mock.calls[0]!;
    expect(command).toBe("/usr/bin/setpriv");
    expect(args.slice(0, 8)).toEqual([
      "--reuid=1000",
      "--regid=1001",
      "--init-groups",
      "--no-new-privs",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--bounding-set=-all",
      "--",
    ]);
    // A login as the workload, whose HOME is its own: `~` is resolved there.
    expect(args.slice(-2)).toEqual(["runner-worker", "path.resolve"]);
    expect(options.env.HOME).toBe(root);
    // The worker reads the request as the agent sent it; the runner, not
    // Dispatch, expands `~` and resolves `..` and links.
    expect(
      JSON.parse((spawnWorker as unknown as { input: string }).input)
    ).toEqual(request);
    for (const [op, query] of [
      ["path.complete", { prefix: "~/s", limit: 20 }],
      ["git.remoteHeads", { path: "~/src" }],
    ] as const) {
      socket.emit("data", resolve(op === "path.complete" ? 2 : 3, query, op));
      await vi.waitFor(() =>
        expect(
          socket.write.mock.calls.some(([line]) =>
            String(line).includes(`"id":${op === "path.complete" ? 2 : 3}`)
          )
        ).toBe(true)
      );
      const [executable, argv, settings] = spawnWorker.mock.lastCall!;
      expect(executable).toEqual(command);
      expect(argv.slice(0, -1)).toEqual(args.slice(0, -1));
      expect(argv.at(-1)).toBe(op);
      expect(settings.env.HOME).toBe(root);
      expect(
        JSON.parse((spawnWorker as unknown as { input: string }).input)
      ).toEqual(query);
    }
    // No session binding chooses or narrows the folder.
    expect(bound.calls).toBe(0);
  } finally {
    socket.emit("close");
    await expect(running).resolves.toBe(end);
  }
});
