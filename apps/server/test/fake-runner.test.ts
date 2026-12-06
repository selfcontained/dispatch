import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { Pool } from "pg";
import { managerMemoryRunner } from "./helpers/manager-memory-runner.js";
import { describe, expect, it } from "vitest";
import {
  sessionFromWire,
  pathFromWire,
  applied,
  type Infer,
  type clientMessage,
} from "@dispatch/runner-protocol/contract";
import { fakeRunner, memoryChannel } from "./helpers/fake-runner.js";
import { fakeSessionHost } from "./helpers/fake-session-host.js";

describe("scripted runner boundary", () => {
  it("joins an asynchronous scripted stream before adapting or tracking its carrier", async () => {
    const fake = fakeRunner();
    const channel = memoryChannel();
    const gate = Promise.withResolvers<void>();
    fake.stream("session.attach", async () => {
      await gate.promise;
      return { info: {}, channel: channel.client };
    });
    const opened = fake.session.openStream("session.attach", {
      session: sessionFromWire("agt_async_stream"),
    });
    gate.resolve();
    expect((await opened).channel).toBe(channel.client);
    fake.close();
    expect(channel.client.destroyed).toBe(true);
  });
  it.each(["cleanup", "outage", "outage then ready"] as const)(
    "destroys an asynchronous carrier invalidated by %s before it opens",
    async (transition) => {
      const fake = fakeRunner();
      const channel = memoryChannel();
      const gate = Promise.withResolvers<void>();
      fake.stream("session.attach", async () => {
        await gate.promise;
        return { info: {}, channel: channel.client };
      });
      try {
        const opened = fake.session.openStream("session.attach", {
          session: sessionFromWire("agt_late_stream"),
        });
        if (transition === "cleanup") fake.close();
        else {
          fake.state("unavailable");
          if (transition === "outage then ready") fake.state("ready");
        }
        gate.resolve();
        await expect(opened).rejects.toMatchObject({ code: "unavailable" });
        expect(channel.client.destroyed).toBe(true);
      } finally {
        fake.close();
        channel.client.destroy();
      }
    }
  );
  it("requires a script and records the injected clock, including unavailable calls", async () => {
    let now = 7;
    const fake = fakeRunner({ now: () => now });
    await expect(
      fake.runner.call("session.list", { owner: null })
    ).rejects.toThrow("Unscripted call");
    fake.on("session.list", async () => ({ sessions: [] }));
    expect(await fake.runner.call("session.list", { owner: null })).toEqual({
      sessions: [],
    });
    fake.state("unavailable");
    now = 12;
    await expect(
      fake.runner.call("session.list", { owner: null })
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(fake.calls.map((call) => call.at)).toEqual([7, 7, 12]);
  });
  it("adapts the typed channel and retains the host journal across carrier replacement", async () => {
    const host = fakeSessionHost("agt_fixture");
    try {
      const opened = await host.runner.open("session.attach", {
        session: sessionFromWire("agt_fixture"),
      });
      const frames: string[] = [];
      const received = new Promise<void>((resolve) =>
        opened.channel.onData((frame) => {
          frames.push(frame.type);
          if (
            frame.type === "event" &&
            frame.event.type === "turn" &&
            frame.event.state === "settled"
          )
            resolve();
        })
      );
      opened.channel.write({
        type: "hello",
        fromSeq: 0,
        events: { version: 1 },
        replayComplete: true,
      });
      const prompt: Infer<typeof clientMessage> = {
        type: "prompt",
        id: "p1",
        journalId: "journal",
        text: "hello",
      };
      opened.channel.write(prompt);
      await received;
      expect(frames).toEqual([
        "welcome",
        "replay_complete",
        "prompt_accepted",
        "event",
        "event",
        "event",
      ]);
      opened.channel.close();
      host.state("unavailable");
      host.state("ready");
      const next = await host.runner.open("session.attach", {
        session: sessionFromWire("agt_fixture"),
      });
      const replayed = new Promise<void>((resolve) =>
        next.channel.onData((frame) => {
          if (frame.type === "replay_complete") resolve();
        })
      );
      next.channel.write({
        type: "hello",
        fromSeq: 0,
        events: { version: 1 },
        replayComplete: true,
      });
      await replayed;
      const acknowledged = new Promise<void>((resolve) =>
        next.channel.onData((frame) => {
          if (frame.type === "prompt_accepted") resolve();
        })
      );
      next.channel.write(prompt);
      await acknowledged;
      expect(host.received).toHaveLength(2);
      // Same prompt ID is acknowledged without another turn/journal append.
      expect(host.prompts).toHaveLength(1);
      expect(host.entries).toHaveLength(3);
    } finally {
      host.close();
    }
  });
  it("scopes receipts to a journal and executes journal-less prompts independently", async () => {
    const host = fakeSessionHost("agt_receipts");
    try {
      const { channel } = await host.runner.open("session.attach", {
        session: sessionFromWire("agt_receipts"),
      });
      const exchange = (message: Infer<typeof clientMessage>, type: string) =>
        new Promise<unknown>((resolve) => {
          const off = channel.onData((frame) => {
            if (frame.type === type) {
              off();
              resolve(frame);
            }
          });
          channel.write(message);
        });
      const receipt = (id: string, journalId = "journal") =>
        exchange(
          { type: "prompt_receipt", id, journalId },
          "prompt_receipt_result"
        );
      expect(await receipt("missing")).toMatchObject({
        state: "unclaimed",
        journalId: "journal",
      });
      for (let i = 0; i < 2; i++) {
        await exchange(
          { type: "prompt", id: "legacy", text: "without journal" },
          "prompt_accepted"
        );
      }
      expect(host.prompts).toHaveLength(2);
      expect(await receipt("legacy")).toMatchObject({ state: "unclaimed" });
      expect(
        await exchange(
          { type: "prompt", id: "wrong", text: "reject", journalId: "old" },
          "error"
        )
      ).toMatchObject({
        id: "wrong",
        message: "Prompt execution is unknown; do not resubmit.",
      });
      expect(await receipt("wrong", "old")).toMatchObject({
        state: "rotated",
        journalId: "journal",
      });
      expect(host.prompts).toHaveLength(2);
      await exchange(
        { type: "prompt", id: "current", text: "accept", journalId: "journal" },
        "prompt_accepted"
      );
      expect(await receipt("current")).toMatchObject({ state: "accepted" });
      expect(await receipt("current", "old")).toMatchObject({
        state: "rotated",
      });
    } finally {
      host.close();
    }
  });
  it("acknowledges stale interrupts without settling the active turn", async () => {
    const host = fakeSessionHost("agt_interrupt_target");
    host.controls.autoSettle = false;
    try {
      const { channel } = await host.runner.open("session.attach", {
        session: sessionFromWire("agt_interrupt_target"),
      });
      const interrupt = (id: string, turnSeq: number) =>
        new Promise<void>((resolve) => {
          const off = channel.onData((frame) => {
            if (frame.type === "interrupt_result" && frame.id === id) {
              off();
              resolve();
            }
          });
          channel.write({ type: "interrupt", id, turnSeq });
        });
      const started = host.event({
        type: "turn",
        state: "started",
        origin: "prompt",
        text: "active",
      });
      await interrupt("stale", started.seq + 1);
      expect(
        host.entries
          .filter((entry) => entry.event.type === "turn")
          .map((entry) => entry.event.type === "turn" && entry.event.state)
      ).toEqual(["started"]);
      await interrupt("current", started.seq);
      expect(
        host.entries
          .filter((entry) => entry.event.type === "turn")
          .map((entry) => entry.event.type === "turn" && entry.event.state)
      ).toEqual(["started", "settled"]);
      await interrupt("already-settled", started.seq);
      expect(host.entries).toHaveLength(2);
    } finally {
      host.close();
    }
  });
});

describe("manager runner observations", () => {
  it("keeps an unfinished preparation distinct from a legacy import and honors retirement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "manager-runner-"));
    const session = sessionFromWire("pending");
    const pool = {
      query: async (_sql: string, [id]: string[]) => ({
        rows:
          id === "pending"
            ? [
                {
                  cwd: root,
                  worktreePath: null,
                  workspacePath: null,
                  launchCwd: root,
                  preparation: {
                    source: { directory: root },
                    worktree: { branch: "topic" },
                  },
                },
              ]
            : [],
      }),
    } as unknown as Pool;
    const prepared = new Map();
    const f = managerMemoryRunner(pool, prepared, {
      retired: new Set(),
      launches: new Map(),
    });
    try {
      expect(
        await f.runner.call("workspace.describe", { session })
      ).toMatchObject({ path: root });
      expect(prepared.size).toBe(0);
      expect(
        applied(await f.runner.call("workspace.resume", { session }))
      ).toBeNull();
      applied(
        await f.runner.call("workspace.prepare", {
          session,
          source: { directory: pathFromWire(root) },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      expect(
        applied(await f.runner.call("workspace.resume", { session }))
      ).toMatchObject({ path: root });
      applied(
        await f.runner.call("session.retire", {
          session,
          checkoutPending: true,
        })
      );
      expect(
        await f.runner.call("workspace.describe", { session })
      ).toMatchObject({ path: root });
      applied(await f.runner.call("session.retire", { session }));
      await expect(
        f.runner.call("workspace.describe", { session })
      ).rejects.toMatchObject({ code: "not_found" });
      expect(
        applied(await f.runner.call("workspace.resume", { session }))
      ).toBeNull();
      const absent = sessionFromWire("absent");
      expect(
        applied(await f.runner.call("workspace.resume", { session: absent }))
      ).toBeNull();
      await expect(
        f.runner.call("workspace.describe", { session: absent })
      ).rejects.toMatchObject({ code: "not_found" });
    } finally {
      f.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("preserves native read limits, bound-read failures and non-ENOENT access errors", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "manager-files-"));
    const f = managerMemoryRunner(
      { query: async () => ({ rows: [] }) } as unknown as Pool,
      new Map(),
      { retired: new Set(), launches: new Map() }
    );
    const target = { path: pathFromWire(root) };
    try {
      await writeFile(path.join(root, "file"), "é");
      await expect(
        f.runner.call("checkout.read", {
          target,
          path: "file",
          mode: "native",
          encoding: "utf8",
          maxBytes: 1,
        })
      ).rejects.toMatchObject({ code: "too_large" });
      await expect(
        f.runner.call("checkout.read", {
          target,
          path: "missing",
          mode: "native",
          encoding: "utf8",
          maxBytes: null,
          bindRoot: true,
        })
      ).rejects.toMatchObject({
        code: "failed",
        details: { source: "bound-file-read", code: "ENOENT" },
      });
      expect(
        await f.runner.call("checkout.access", { target, path: "missing" })
      ).toBe(false);
      await expect(
        f.runner.call("checkout.access", { target, path: "file/child" })
      ).rejects.toMatchObject({ code: "failed", details: { code: "ENOTDIR" } });
    } finally {
      f.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
