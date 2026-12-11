import { describe, expect, it, vi } from "vitest";
import {
  operationNames,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import type { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";
import {
  withSessionPeer,
  requireRunnerOperation,
  RunnerUpdateRequired,
  RunnerAdmission,
} from "../src/runners/enrolled/connection.js";

function peer(epoch: number) {
  return {
    epoch,
    mode: "full" as const,
    admission: new RunnerAdmission("full"),
    approved: () => true,
    connection: {
      connected: true,
      call: vi.fn(),
    } as unknown as LocalSocketConnection,
  };
}

describe("authenticated runner placement", () => {
  const session = sessionFromWire("agt_session");
  const source = sessionFromWire("agt_source");
  const owns = async (runnerId: string, ids: string[]) =>
    ids.every((id) => id === "agt_session" && runnerId === "a");

  it("checks direct, borrowed, target and sampled sessions before writing to either peer", async () => {
    const a = peer(1),
      b = peer(2);
    const write = vi.fn();
    await expect(
      withSessionPeer(
        "b",
        "session.stop",
        { session, force: true },
        () => b,
        owns,
        write
      )
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      withSessionPeer(
        "b",
        "checkout.watch",
        { target: { session } },
        () => b,
        owns,
        write
      )
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      withSessionPeer(
        "a",
        "session.sample",
        { sessions: [session, source] },
        () => a,
        owns,
        write
      )
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      withSessionPeer(
        "a",
        "workspace.prepare",
        {
          session,
          source: { session: source },
          copyIgnored: [],
          installDependencies: false,
        },
        () => a,
        owns,
        write
      )
    ).rejects.toMatchObject({ code: "not_found" });
    expect(write).not.toHaveBeenCalled();
    await withSessionPeer(
      "a",
      "session.alive",
      { session },
      () => a,
      owns,
      write
    );
    expect(write.mock.calls).toEqual([[a.connection, a.admission]]);
  });

  it("rejects replacement of a peer during the placement lookup without writing or retrying", async () => {
    let current = peer(1);
    const write = vi.fn();
    await expect(
      withSessionPeer(
        "a",
        "session.stop",
        { session, force: true },
        () => current,
        async () => {
          current = peer(2);
          return true;
        },
        write
      )
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(write).not.toHaveBeenCalled();
  });
});

it("takes identity from the authenticated registration and samples after the description", async () => {
  const { Duplex, PassThrough } = await import("node:stream");
  const { wireFrames } = await import("@dispatch/runner-client/v1/node");
  const { RUNNER_WIRE_VERSION } = await import("@dispatch/runner-protocol");
  const { attachAuthenticatedRunner } =
    await import("../src/runners/enrolled/operation-peer.js");
  const incoming = new PassThrough(),
    outgoing = new PassThrough();
  const controller = Duplex.from({ readable: incoming, writable: outgoing });
  const runner = Duplex.from({ readable: outgoing, writable: incoming });
  const ops: string[] = [];
  const sample = {
    version: "1",
    sessions: 0,
    working: 0,
    cpuPercent: null,
    memoryUsed: 0,
    memoryTotal: 1,
  };
  const send = wireFrames<{ id: number; op: string; input: unknown }>(
    runner,
    (frame) => {
      ops.push(frame.op);
      const value =
        frame.op === "runner.describe"
          ? {
              runnerId: "spoof",
              displayName: "frame",
              build: { version: "1" },
              protocol: RUNNER_WIRE_VERSION,
              engines: [],
              capabilities: {},
            }
          : frame.op === "runner.health"
            ? sample
            : { entries: [] };
      if (frame.op === "engine.list")
        expect(frame.input).toEqual({ refresh: false, background: true });
      send({ id: frame.id, ok: true, value });
    }
  );
  const connected = vi.fn();
  const health = Promise.withResolvers<unknown>(),
    inventory = Promise.withResolvers<unknown>();
  const connection = attachAuthenticatedRunner(
    controller,
    {
      id: "authenticated",
      name: "Registration",
      mode: "full",
      approved: () => true,
    },
    17,
    {
      connected,
      current: () => true,
      disconnected: vi.fn(),
      status: vi.fn(),
      health: (_peer, value) => health.resolve(value),
      inventory: (_peer, value) => inventory.resolve(value),
    }
  );
  try {
    await expect(health.promise).resolves.toEqual(sample);
    await expect(inventory.promise).resolves.toEqual([]);
    expect(connected).toHaveBeenCalledWith(
      expect.objectContaining({
        epoch: 17,
        description: expect.objectContaining({
          runnerId: "authenticated",
          displayName: "Registration",
        }),
      })
    );
    expect(ops).toEqual(["runner.describe", "runner.health", "engine.list"]);
  } finally {
    const closed = Promise.all(
      [controller, runner].map(
        (socket) =>
          new Promise<void>((resolve) => socket.once("close", resolve))
      )
    );
    controller.end();
    runner.end();
    await closed;
  }
});

it("the update-only boundary rejects every other operation before validation, placement lookup or sending", async () => {
  const updateOnly = {
    ...peer(1),
    mode: "update-only" as const,
    admission: new RunnerAdmission("update-only"),
  };
  const allowed = new Set([
    "runner.describe",
    "runner.health",
    "update.offer",
    "update.fence",
    "update.activate",
    "update.confirm",
    "update.cancel",
  ]);
  const owns = vi.fn(async () => true),
    send = vi.fn();
  for (const op of operationNames) {
    if (allowed.has(op)) {
      expect(() => requireRunnerOperation(updateOnly.mode, op)).not.toThrow();
      continue;
    }
    await expect(
      withSessionPeer("a", op, {} as never, () => updateOnly, owns, send)
    ).rejects.toMatchObject({
      code: "fenced",
      details: { reason: "runner_update_required" },
      message: expect.stringContaining("must update"),
    });
  }
  for (const op of ["upcall:agent.mcp", "upcall:future"])
    expect(() => requireRunnerOperation(updateOnly.mode, op)).toThrow(
      RunnerUpdateRequired
    );
  expect(owns).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  for (const op of operationNames)
    expect(() => requireRunnerOperation("full", op)).not.toThrow();
});

it("retained proof stays read-only after cancellation, and new proof requires a current fence", async () => {
  const { PassThrough } = await import("node:stream");
  const admission = new RunnerAdmission("update-only");
  const session = sessionFromWire("agt_retained");
  expect(() => admission.require("session.attach", { session })).toThrow(
    RunnerUpdateRequired
  );
  admission.sending("update.fence", { attempt: "a", retained: true });
  admission.observe({
    attemptId: "a",
    reason: "fence_ready",
    phase: "deferred",
    retained: [{ sessionId: session }],
  } as never);
  admission.require("session.attach", { session });
  admission.require("session.alive", { session });
  expect(() =>
    admission.require("session.alive", {
      session: sessionFromWire("agt_foreign"),
    })
  ).toThrow(RunnerUpdateRequired);
  admission.sending("update.cancel", { attempt: "another-attempt" });
  admission.require("session.attach", { session });
  const raw = new PassThrough();
  const forwarded: Buffer[] = [];
  raw.on("data", (chunk) => forwarded.push(chunk));
  const proof = admission.channel("session.attach", { session }, raw);
  proof.on("error", () => {});
  await new Promise<void>((resolve, reject) =>
    proof.write(
      JSON.stringify({
        type: "hello",
        fromSeq: 0,
        events: { version: 1 },
        replayComplete: true,
      }) + "\n",
      (error) => (error ? reject(error) : resolve())
    )
  );
  admission.sending("update.cancel", { attempt: "a" });
  expect(() => admission.require("session.attach", { session })).toThrow(
    RunnerUpdateRequired
  );
  admission.observe({
    attemptId: "a",
    reason: "fence_ready",
    phase: "deferred",
    retained: [{ sessionId: session }],
  } as never);
  expect(() => admission.require("session.attach", { session })).toThrow(
    RunnerUpdateRequired
  );
  const error = await new Promise<Error | null | undefined>((resolve) =>
    proof.write(
      JSON.stringify({ type: "prompt", id: "x", text: "blocked" }) + "\n",
      resolve
    )
  );
  expect(error).toMatchObject({
    code: "fenced",
    details: { reason: "runner_update_required" },
  });
  expect(Buffer.concat(forwarded).toString()).not.toContain("blocked");
  proof.destroy();
  raw.destroy();
});

it("rechecks retained proof admission after the placement lookup", async () => {
  const admission = new RunnerAdmission("update-only");
  const session = sessionFromWire("agt_retained");
  admission.sending("update.fence", { attempt: "a", retained: true });
  admission.observe({
    attemptId: "a",
    reason: "fence_ready",
    phase: "deferred",
    retained: [{ sessionId: session }],
  } as never);
  const lookup = Promise.withResolvers<boolean>();
  const current = { ...peer(1), admission };
  const sent = vi.fn();
  const pending = withSessionPeer(
    "a",
    "session.attach",
    { session },
    () => current,
    () => lookup.promise,
    sent
  );
  admission.sending("update.cancel", { attempt: "a" });
  lookup.resolve(true);
  await expect(pending).rejects.toMatchObject({ code: "fenced" });
  expect(sent).not.toHaveBeenCalled();
});
