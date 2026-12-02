import { streamHelper } from "./helpers/stream-helper.js";
import { embeddedBuild } from "../src/agents/build-identity.js";
import { gitSha, packageVersion } from "../src/generated/runtime-assets.js";
/*
 * The Linux runner's checkout.write: the write is made by a worker the
 * supervisor starts under the workload's own uid/gid (setpriv, no new
 * privileges, no capabilities), in the directory the supervisor's own
 * binding names. Nothing in the request chooses the directory, and a
 * request for another session starts nothing.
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

let root: string;
let config: string;

beforeEach(async () => {
  vi.resetAllMocks();
  bound.calls = 0;
  root = await mkdtemp(path.join(os.tmpdir(), "dispatch-runner-write-"));
  config = await configureEnrolledRunner(root, { digest: "d".repeat(64) });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const write = (session: string, id: number) =>
  Buffer.from(
    JSON.stringify({
      id,
      op: "checkout.write",
      input: {
        target: { session, checkout: "current" },
        path: ".agents/personas/x.md",
        data: "# x",
        expectedDigest: null,
      },
    }) + "\n"
  );
it("writes as the workload, in the directory its own binding names", async () => {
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

    // Another session's target: nothing starts.
    socket.emit("data", write("someone-else", 1));
    await vi.waitFor(() =>
      expect(
        socket.write.mock.calls.some(([line]) =>
          String(line).includes('"id":1')
        )
      ).toBe(true)
    );
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(bound.calls).toBe(0);

    socket.emit("data", write("fixture", 2));
    await vi.waitFor(() =>
      expect(
        socket.write.mock.calls.some(
          ([line]) =>
            String(line).includes('"id":2') && String(line).includes("dddd")
        )
      ).toBe(true)
    );
    expect(spawnWorker).toHaveBeenCalledTimes(1);
    const [command, args] = spawnWorker.mock.calls[0]!;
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
    // The worker's directory is the binding's, the last argument.
    expect(args.slice(-3)).toEqual(["runner-worker", "write", bound.cwd]);
    // The worker reads only the write itself: no target, no directory.
    expect(
      JSON.parse((spawnWorker as unknown as { input: string }).input)
    ).toEqual({
      path: ".agents/personas/x.md",
      data: "# x",
      expectedDigest: null,
    });
  } finally {
    socket.emit("close");
    await expect(running).resolves.toBe(end);
  }
});
