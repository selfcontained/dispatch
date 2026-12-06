import { describe, expect, it } from "vitest";
import {
  sessionFromWire,
  type Infer,
  type clientMessage,
} from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./helpers/fake-runner.js";
import { fakeSessionHost } from "./helpers/fake-session-host.js";

describe("scripted runner boundary", () => {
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
});
