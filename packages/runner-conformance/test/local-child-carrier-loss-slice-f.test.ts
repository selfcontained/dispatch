import { withSessionFileBlob } from "../../runner-client/src/session-files.js";
import {
  applied,
  pathFromWire,
  sessionFromWire,
  type CallName,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/operation-directory-slice-g.js";
import { scriptedCarrier } from "./helpers/scripted-carrier.js";

const session = sessionFromWire("agt_childloss1");
const repo = "/virtual/checkout";
const target = { session, checkout: "current" as const };
let carrier: ReturnType<typeof scriptedCarrier>;
const adapter = () =>
  runnerDirectory(
    { child: () => carrier.session },
    {
      id: "agt_childloss1",
      cwd: repo,
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    }
  ).for(controllerPlacement());
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  carrier = scriptedCarrier();
  await carrier.ready();
});
afterEach(() => {
  carrier.close();
  vi.useRealTimers();
});
const outcome = (pending: Promise<unknown>) =>
  pending.then(
    (value) => ({ value }),
    (error) => ({ error: error.code })
  );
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

const answers: Partial<Record<CallName, unknown>> = {
  "checkout.list": {
    entries: [{ name: "b.ts", path: "b.ts", kind: "file" }],
    truncated: false,
  },
  "checkout.preview": { kind: "text", size: 1, text: "x" },
  "checkout.index": { source: "git", paths: ["b.ts"], truncated: false },
  "checkout.read": {
    data: "x",
    encoding: "utf8",
    digest: "d",
    truncated: false,
    size: 1,
  },
  "checkout.stats": null,
  "checkout.diff": { baseRef: "main", files: [] },
  "checkout.changes": { baseRef: "main", head: "h", stateId: "s", files: [] },
  "checkout.defaultFiles": {
    hasOrigin: false,
    files: [],
    warnings: [],
    refreshing: false,
    updatedAt: null,
    truncated: false,
  },
  "git.context": null,
  "git.roots": { repositoryRoot: repo, checkoutRoot: repo },
  "git.origin": { url: null },
  "git.branches": { branches: [], current: null },
  "git.defaultBranch": { branch: "main", currentBranch: "main" },
  "git.remoteHeads": { branches: [] },
  "path.complete": { completions: [] },
  "path.resolve": {
    resolvedPath: repo,
    canonicalPath: repo,
    exists: true,
    isDirectory: true,
    isGitRepo: false,
    privacyRestricted: false,
    projectRoot: null,
    git: null,
  },
  "workspace.release": { removed: true },
};
const calls: Array<[CallName, object]> = [
  ...reads.flatMap(
    ([op, req]): Array<[CallName, object]> => [
      [op, req(target)],
      [op, req({ path: pathFromWire(repo) })],
    ]
  ),
  ["git.roots", { target }],
  ["git.roots", { target: { path: pathFromWire(repo) } }],
  ["git.roots", { target: { path: pathFromWire(repo) }, checkoutOnly: true }],
  ["git.origin", { path: repo }],
  ["path.resolve", { path: repo, git: false, projectRoot: true }],
  ["git.context", { target }],
  ["git.branches", { target }],
  ["git.defaultBranch", { target }],
  ["path.resolve", { path: repo, projectRoot: true }],
  ["path.resolve", { path: repo, automatic: true }],
  ["path.complete", { prefix: repo + "/", limit: 20 }],
  ["git.remoteHeads", { path: repo }],
  ["workspace.release", { session, deleteBranch: false, originalBranch: null }],
];
describe("scripted carrier loss, without controller workload execution", () => {
  it.each(calls)(
    "%s loses a sent reply and recovers only on explicit replacement (%j)",
    async (op, req) => {
      const sent = carrier.sent();
      const pending = outcome(adapter().call(op, req as never));
      const request = await sent;
      expect(request).toMatchObject({ op, input: req });
      carrier.disconnect();
      await expect(pending).resolves.toEqual({ error: "unavailable" });
      expect(carrier.requests).toHaveLength(1);
      // An arbitrarily long outage cannot trigger controller fallback or replay.
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(adapter().call(op, req as never)).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(carrier.requests).toHaveLength(1);
      carrier.replace();
      await carrier.ready();
      const nextSent = carrier.sent();
      const recovered = adapter().call(op, req as never);
      carrier.ack(await nextSent, answers[op]);
      await expect(recovered).resolves.toEqual(answers[op]);
      expect(carrier.requests).toHaveLength(2);
    }
  );

  it.each(reads)(
    "%s is unavailable before sending when the carrier is absent",
    async (op, request) => {
      carrier.session.setEndpoint(null);
      await expect(
        adapter().call(op, request(target) as never)
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(carrier.requests).toHaveLength(0);
    }
  );

  it.each(["checkout.write"] as const)(
    "%s distinguishes unsent from lost acknowledgement without replay",
    async (op) => {
      const req = {
        target,
        path: "written.txt",
        data: "x",
        expectedDigest: null,
      };
      const runner = adapter();
      carrier.session.setEndpoint(null);
      await expect(runner.call(op, req as never)).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(carrier.requests).toHaveLength(0);
      carrier.replace();
      await carrier.ready();
      const sent = carrier.sent();
      const pending = outcome(runner.call(op, req as never).then(applied));
      await sent;
      carrier.disconnect();
      await expect(pending).resolves.toEqual({ error: "unknown_outcome" });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(carrier.requests).toHaveLength(1);
    }
  );

  it("settles an upload when both the RPC and blob acknowledgement are lost", async () => {
    const file = {
      path: "/virtual/upload.txt",
      purpose: "prompt" as const,
      digest: vi.fn(),
      source: vi.fn(),
    };
    await withSessionFileBlob(file, async (blob) => {
      const req = { session, name: "upload.txt", blob, size: 1, digest: "d" };
      carrier.session.setEndpoint(null);
      await expect(
        adapter().call("files.put", req).then(applied)
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(carrier.requests).toHaveLength(0);
      expect(carrier.blobs).toHaveLength(0);
      carrier.replace();
      await carrier.ready();
      const sent = carrier.sent();
      const handedOff = carrier.blobSent();
      const pending = outcome(adapter().call("files.put", req).then(applied));
      const [rpc, transfer] = await Promise.all([sent, handedOff]);
      expect(transfer).toMatchObject({
        type: "blob",
        id: (rpc.input as { blob: string }).blob,
        path: file.path,
        inPlace: { mustExist: true },
      });
      carrier.disconnect();
      await expect(pending).resolves.toEqual({ error: "unknown_outcome" });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(carrier.requests).toHaveLength(1);
      expect(carrier.blobs).toHaveLength(1);
      expect(file.source).not.toHaveBeenCalled();
      expect(file.digest).not.toHaveBeenCalled();
    });
  });

  it("preserves an operation's own timeout response", async () => {
    const sent = carrier.sent();
    const pending = outcome(
      adapter().call("checkout.read", {
        target,
        path: "a.txt",
        encoding: "utf8",
        maxBytes: null,
      })
    );
    carrier.reject(await sent, "timeout");
    await expect(pending).resolves.toEqual({ error: "timeout" });
    expect(carrier.session.connection.state).toBe("ready");
  });
});
