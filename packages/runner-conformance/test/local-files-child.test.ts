/*
 * Session files on the local runner. A put goes to the child when it is
 * ready and holds the session: the socket passes the file's path in place,
 * so the child reads nothing and the agent opens the file where it is (T13b's
 * rules: the path comes back unchanged, a missing prompt file fails, a
 * listed reference keeps its path). With no child, one that is not ready or
 * holds no binding, or one that dies mid-call, the same port runs in
 * process with the same answers. Gets always read in place with native cost and errors.
 */
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  runnerIdFromWire,
  RunnerCallError,
  sessionFromWire,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { LocalRunnerSession } from "../../runner-client/src/session/local-runner.js";
import { serveSocket } from "../../runner/src/local/socket-server.js";
import { BindingStore } from "../../runner/src/local/bindings.js";
import { workspaceHandlers } from "../../runner/src/core/workspace.js";
import { checkoutHandlers } from "../../runner/src/core/checkout.js";
import {
  checkoutWorkload,
  sessionFilesWorkload,
  workspaceWorkload,
} from "./helpers/checkout-workload.js";
import { createLocalCheckoutRunner as makeCheckoutClient } from "../../runner-client/src/checkout.js";
const createLocalCheckoutRunner = (
  agent: Parameters<typeof makeCheckoutClient>[0]["agent"],
  description: Parameters<typeof makeCheckoutClient>[0]["description"],
  child: Parameters<typeof makeCheckoutClient>[0]["child"]
) => makeCheckoutClient({ agent, description, child });
import { controllerPlacement } from "../../runner-host/src/runners/placement.js";
import {
  applied,
  type SessionHandle,
  displayPath,
} from "@dispatch/runner-protocol/contract";
import {
  withSessionFileBlob,
  readSessionFileBlob,
} from "../../runner-client/src/session-files.js";
/** A fixture blob fails if the local carrier ever tries to read upload bytes. */
async function putFixtureFile(
  runner: Pick<Runner, "call">,
  session: SessionHandle,
  path: string,
  name: string,
  purpose: "prompt" | "reference"
) {
  const unread = async (): Promise<never> => {
    throw new Error("Local fixture must never read upload bytes");
  };
  return withSessionFileBlob(
    { path, purpose, digest: unread, source: unread },
    async (blob) =>
      displayPath(
        applied(
          await runner.call("files.put", {
            session,
            name,
            size: 0,
            digest: "",
            blob,
          })
        ).path
      )
  );
}
async function getFixtureFile(
  runner: Pick<Runner, "call">,
  session: SessionHandle,
  path: string
) {
  return readSessionFileBlob(
    (await runner.call("files.get", { session, path })).blob
  );
}

const description: RunnerDescription = {
  runnerId: runnerIdFromWire("local"),
  displayName: "Local",
  build: { version: "test" },
  protocol: 1,
  engines: [],
  capabilities: {},
};

let root: string;
let socket: { close(): void };
let session: LocalRunnerSession;
let ops: string[] = [];
const agentId = "agt_files";
const handle = sessionFromWire(agentId);

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "local-files-")));
  const state = path.join(root, "state");
  const store = new BindingStore(state);
  await store.import([
    { session: agentId, path: root, currentPath: null, worktree: null },
  ]);
  const socketDir = mkdtempSync(path.join("/tmp", "files-child-"));
  const socketPath = path.join(socketDir, "s");
  const nonce = randomUUID();
  socket = await serveSocket(socketPath, nonce, {
    calls: {
      ...checkoutHandlers(store, {
        workload: checkoutWorkload,
        workspace: workspaceWorkload,
      }),
      ...workspaceHandlers(state, store, workspaceWorkload),
    },
  });
  session = new LocalRunnerSession({ description });
  session.setEndpoint({ socket: socketPath, nonce });
  // Which operations reach the child.
  const call = session.call.bind(session);
  session.call = ((...args: Parameters<typeof session.call>) => {
    ops.push(args[0]);
    return call(args[0], args[1], args[2]);
  }) as typeof session.call;
  await session
    .call("runner.describe" as never, {} as never, {
      wait: true,
      signal: AbortSignal.timeout(5000),
    })
    .catch(() => {});
});

afterAll(() => {
  session?.close();
  socket?.close();
  rmSync(root, { recursive: true, force: true });
});

const row = {
  id: agentId,
  cwd: "",
  worktreePath: null,
  workspacePath: null,
  placement: controllerPlacement(),
};

function runner(child?: Runner) {
  return createLocalCheckoutRunner({ ...row, cwd: root }, description, child);
}

/** T13b's put rules through `runner`, and which ops reached the child. */
async function putRules(child?: Runner) {
  ops = [];
  const deliver = vi.spyOn(sessionFilesWorkload, "put");
  deliver.mockClear();
  const unreadable = path.join(root, `prompt-${randomUUID()}.txt`);
  writeFileSync(unreadable, "secret");
  chmodSync(unreadable, 0o000);
  const missing = path.join(root, `gone-${randomUUID()}.txt`);
  const through = runner(child);
  const results = {
    // Nothing reads it: an unreadable file is handed over as it is.
    prompt: await putFixtureFile(
      through,
      handle,
      unreadable,
      "prompt.txt",
      "prompt"
    ),
    missingPrompt: await putFixtureFile(
      through,
      handle,
      missing,
      "gone.txt",
      "prompt"
    ).then(
      () => "kept",
      () => "failed"
    ),
    missingReference: await putFixtureFile(
      through,
      handle,
      missing,
      "gone.txt",
      "reference"
    ),
  };
  chmodSync(unreadable, 0o600);
  expect(results).toEqual({
    prompt: unreadable,
    missingPrompt: "failed",
    missingReference: missing,
  });
  expect(deliver.mock.calls).toEqual([
    [unreadable, "prompt"],
    [missing, "prompt"],
    [missing, "reference"],
  ]);
  deliver.mockRestore();
  return ops.filter((op) => op === "files.put").length;
}

function dying(code: "unavailable" | "unknown_outcome") {
  return {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    sendBlob: vi.fn(async () => {}),
    call: vi.fn(async (op: string) => {
      if (op === "workspace.describe")
        return { path: root, moved: false, checkoutRoot: root };
      throw new RunnerCallError({ code, message: "The child went away" });
    }),
  } as unknown as Runner;
}

describe("files.put on the local runner", () => {
  it("goes through the child when it is ready and holds the session", async () => {
    expect(await putRules(session)).toBe(3);
  });

  it.each([
    ["no child", undefined],
    [
      "a child that is not ready",
      {
        connection: { state: "connecting", epoch: 0, onChange: () => () => {} },
        call: vi.fn(),
      } as unknown as Runner,
    ],
    ["a child that never received it", dying("unavailable")],
  ])("runs the same port in process with %s", async (_name, child) => {
    const file = path.join(root, "unavailable-upload.txt");
    writeFileSync(file, "x");
    await expect(
      putFixtureFile(runner(child), handle, file, "upload.txt", "prompt")
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it("answers a put whose reply was lost with a clean error, never a second put", async () => {
    const deliver = vi.spyOn(sessionFilesWorkload, "put");
    deliver.mockClear();
    const file = path.join(root, `lost-${randomUUID()}.txt`);
    writeFileSync(file, "x");
    await expect(
      putFixtureFile(
        runner(dying("unknown_outcome")),
        handle,
        file,
        "lost.txt",
        "prompt"
      )
    ).rejects.toMatchObject({ code: "unknown_outcome" });
    expect(deliver).not.toHaveBeenCalled();
    deliver.mockRestore();
  });
});

describe("files.get on the local runner", () => {
  it("reads in place once, without a binding probe or socket transfer", async () => {
    const file = path.join(root, "share.bin");
    const bytes = Buffer.from([0, 1, 2, 255]);
    writeFileSync(file, bytes);
    const read = vi.spyOn(sessionFilesWorkload, "get");
    const transfer = vi.spyOn(session, "getFile");
    try {
      ops = [];
      expect(await getFixtureFile(runner(session), handle, file)).toEqual(
        bytes
      );
      expect(transfer).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(ops).toEqual([]);
    } finally {
      read.mockRestore();
      transfer.mockRestore();
    }
  });

  it("preserves cancellation on explicit contract socket reads", async () => {
    const source = new PassThrough();
    const closed = vi.fn(async () => {
      source.destroy();
    });
    const open = vi
      .spyOn(workspaceWorkload, "readFileStream")
      .mockResolvedValue({ source, close: closed });
    const fallback = vi.spyOn(sessionFilesWorkload, "get");
    const abort = new AbortController();
    try {
      const pending = session.getFile(
        { session: handle, path: path.join(root, "blocked") },
        abort.signal
      );
      const rejected = expect(pending).rejects.toBeDefined();
      await vi.waitFor(() => expect(open).toHaveBeenCalled());
      abort.abort();
      await rejected;
      await vi.waitFor(() => expect(closed).toHaveBeenCalled());
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      fallback.mockRestore();
      source.destroy();
    }
  });

  it("keeps uncapped reads and native missing-file errors", async () => {
    const file = path.join(root, "large.bin");
    const bytes = Buffer.alloc(21 * 1024 * 1024, 127);
    writeFileSync(file, bytes);
    const actual = await getFixtureFile(runner(session), handle, file);
    expect(actual.equals(bytes)).toBe(true);
    await expect(
      getFixtureFile(runner(session), handle, file + ".missing")
    ).rejects.toMatchObject({
      code: "not_found",
      details: { path: file + ".missing" },
    });
  });

  it.each([
    ["no child", undefined],
    ["an unavailable child", dying("unavailable")],
  ])("reports unavailable with %s", async (_name, peer) => {
    await expect(
      getFixtureFile(runner(peer), handle, path.join(root, "source"))
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});
