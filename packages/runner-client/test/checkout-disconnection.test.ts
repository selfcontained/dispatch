import {
  applied,
  RunnerCallError,
  runnerIdFromWire,
  placementOf,
  sessionFromWire,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { describe, expect, it, vi } from "vitest";

import {
  createLocalCheckoutRunner,
  createEnrolledCheckoutRunner,
  type EnrolledCheckoutTransport,
} from "../src/checkout.js";

const description: RunnerDescription = {
  runnerId: runnerIdFromWire("fixture"),
  displayName: "Fixture",
  build: { version: "test" },
  protocol: 1,
  engines: [],
  capabilities: {},
};
const session = sessionFromWire("session");
const agent = {
  id: "session",
  cwd: "/checkout",
  worktreePath: null,
  workspacePath: null,
  placement: placementOf(description.runnerId),
};
const requests = [
  ["path.resolve", { path: "/checkout" }],
  ["path.complete", { prefix: "/check", limit: 20 }],
  ["git.origin", { path: "/checkout" }],
  ["git.roots", { target: { session } }],
  [
    "checkout.read",
    { target: { session }, path: "a", encoding: "utf8", maxBytes: null },
  ],
  [
    "checkout.write",
    { target: { session }, path: "a", data: "x", expectedDigest: null },
  ],
  ["engine.models", { engine: "codex" }],
  ["engine.quota.reset", { engine: "codex", account: "", requestId: "one" }],
  ["workspace.select", { session, path: null }],
] as const;
function fixture(placement: "local" | "enrolled") {
  let online = false;
  const unavailable = new RunnerCallError({
    code: "unavailable",
    message: "The session runner is unavailable.",
  });
  const call = vi.fn(async (..._args: unknown[]) => {
    if (!online) throw unavailable;
    return { fixture: true };
  });
  const open = vi.fn(async (..._args: unknown[]) => {
    if (!online) throw unavailable;
    return { info: {}, channel: {} };
  });
  const peer = {
    call,
    open,
    describe: () => description,
    connection: {
      get state() {
        return online ? "ready" : "unavailable";
      },
      epoch: 1,
      onChange: () => () => {},
    },
  } as unknown as Runner;
  const transport = {
    connectionEpoch: () => (online ? 1 : undefined),
    call: (_id: string, ...args: unknown[]) => call(...args),
    open: (_id: string, ...args: unknown[]) => open(...args),
  } as unknown as EnrolledCheckoutTransport;
  const runner =
    placement === "local"
      ? createLocalCheckoutRunner({ agent, child: peer, description })
      : createEnrolledCheckoutRunner(
          transport,
          "fixture",
          agent,
          () => description
        );
  return {
    runner,
    call,
    open,
    reconnect: () => {
      online = true;
    },
  };
}
describe.each(["local", "enrolled"] as const)(
  "%s disconnection",
  (placement) => {
    it("keeps icon reads scoped to the session on both transports", async () => {
      const { runner, call, reconnect } = fixture(placement);
      reconnect();
      await runner.call("checkout.list", {
        target: { session, checkout: "icon" },
        path: "",
      });
      expect(call.mock.calls[0][1]).toEqual({
        target: {
          session,
          checkout: placement === "local" ? "icon" : "launch",
        },
        path: "",
      });
    });
    it.each(requests)(
      "%s is unavailable until the peer returns",
      async (op, input) => {
        const { runner, call, reconnect } = fixture(placement);
        await expect(runner.call(op, input as never)).rejects.toMatchObject({
          code: "unavailable",
          message: "The session runner is unavailable.",
        });
        expect(call).toHaveBeenCalledTimes(1);
        reconnect();
        await expect(runner.call(op, input as never)).resolves.toEqual({
          fixture: true,
        });
        expect(call).toHaveBeenCalledTimes(2);
      }
    );
    it.each(["checkout.write", "engine.quota.reset"] as const)(
      "%s never replays a lost acknowledgement",
      async (op) => {
        const { runner, call, reconnect } = fixture(placement);
        reconnect();
        const lost = new RunnerCallError({
          code: "unknown_outcome",
          message: "Lost acknowledgement",
        });
        call.mockRejectedValueOnce(lost);
        const input = requests.find(([name]) => name === op)![1];
        await expect(
          runner.call(op, input as never).then(applied)
        ).rejects.toBe(lost);
        expect(call).toHaveBeenCalledTimes(1);
      }
    );
    it("opens a watch only after the peer returns", async () => {
      const { runner, open, reconnect } = fixture(placement);
      await expect(
        runner.open("checkout.watch", { target: { session } })
      ).rejects.toMatchObject({ code: "unavailable" });
      reconnect();
      await expect(
        runner.open("checkout.watch", { target: { session } })
      ).resolves.toHaveProperty("channel");
      expect(open).toHaveBeenCalledTimes(2);
    });
  }
);

describe("raw Local session disconnection", () => {
  it("file transfers fail promptly without a child", async () => {
    const { LocalRunnerSession } =
      await import("../src/session/local-runner.js");
    const child = new LocalRunnerSession({ description });
    try {
      await expect(child.getFile({ session, path: "a" })).rejects.toMatchObject(
        { code: "unavailable" }
      );
      await expect(
        child.sendBlob("blob", {
          path: "/missing",
          inPlace: { mustExist: true },
        })
      ).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      child.close();
    }
  });

  it.each(requests)(
    "%s fails promptly without an explicit wait option",
    async (op, input) => {
      const { LocalRunnerSession } =
        await import("../src/session/local-runner.js");
      const child = new LocalRunnerSession({ description });
      try {
        await expect(
          child.call(op, input as never, { signal: AbortSignal.timeout(100) })
        ).rejects.toMatchObject({
          code: "unavailable",
          message: "The session runner is unavailable.",
        });
      } finally {
        child.close();
      }
    }
  );
  it("opens fail promptly without an explicit wait option", async () => {
    const { LocalRunnerSession } =
      await import("../src/session/local-runner.js");
    const child = new LocalRunnerSession({ description });
    try {
      await expect(
        child.open(
          "checkout.watch",
          { target: { session } },
          { signal: AbortSignal.timeout(100) }
        )
      ).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      child.close();
    }
  });
});
