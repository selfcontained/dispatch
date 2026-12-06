/** App adoption/queue policy over memory channels. Native ownership lives in runner-conformance. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import { fakeSessionHost } from "./helpers/fake-session-host.js";
import type { RuntimeLaunch } from "../src/agents/runtime.js";
const cwd = "/fixture/cwd";
const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => logger,
  level: "silent",
} as unknown as Parameters<typeof createAcpRuntime>[0]["logger"];

function launchFor(agentId: string): RuntimeLaunch {
  return {
    agentId,
    cwd,
    engine: "claude",
    model: null,
    bins: { claudeBin: "claude", codexBin: null },
    systemPrompt: "Be brief.",
    mcp: {
      name: "dispatch",
      url: "http://127.0.0.1:1/api/mcp/agt_1",
      token: "tok",
    },
    env: {},
    pathPrefix: [],
    resumeSessionId: null,
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.useRealTimers();
});
function fixture(
  agentId: string,
  host = fakeSessionHost(agentId, () => Date.now())
) {
  const runtime = createAcpRuntime({
    config: {
      agentStateRoot: "/fixture/state",
      agentRuntime: "acp",
      acpAdapter: { bin: "unused" },
      dispatchBinDir: "/fixture/bin",
    },
    logger,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    syncJournal: async () => {},
    localRunner: () => host.session,
  });
  const seen: Array<{ type: string }> = [];
  runtime.onEvent((_id, event) => seen.push(event));
  cleanups.push(() => host.close());
  cleanups.push(() => runtime.stop(agentId, true));
  const echo = (text: string) =>
    new Promise<void>((resolve) => {
      runtime.onEvent((_id, event) => {
        if (
          event.type === "message_chunk" &&
          event.part.type === "text" &&
          event.part.text === text
        )
          resolve();
      });
    });
  return { runtime, host, seen, echo };
}
describe("local host adoption policy", () => {
  it("attaches an existing host, receives its prompt event and formats its log tail", async () => {
    const f = fixture("agt_adopt");
    expect(await f.runtime.listHosted()).toContain("agt_adopt");
    expect(await f.runtime.isAlive("agt_adopt")).toBe(true);
    expect(await f.runtime.attach("agt_adopt")).toBe(true);
    const event = f.echo("after adoption");
    const delivery = f.runtime.prompt("agt_adopt", "after adoption");
    await delivery.accepted;
    await delivery.settled;
    await event;
    expect(await f.runtime.readLogTail("agt_adopt")).toBe(
      "\n\nHost log (last 20 lines):\nhost ready\nprompt accepted"
    );
    expect(f.host.prompts).toHaveLength(1);
  });
  it.each([1_000, 25_001, 32_000, 120_000])(
    "keeps queued input through a %ims runner outage and delivers once",
    async (outage) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const f = fixture("agt_outage");
      await f.runtime.launch(launchFor("agt_outage"));
      f.host.state("unavailable");
      await vi.advanceTimersByTimeAsync(0);
      const event = f.echo("kept across outage");
      const delivery = f.runtime.prompt("agt_outage", "kept across outage");
      let accepted = false;
      void delivery.accepted.then(() => {
        accepted = true;
      });
      await vi.advanceTimersByTimeAsync(outage);
      expect(accepted).toBe(false);
      expect(f.seen.some((event) => event.type === "exit")).toBe(false);
      expect(f.host.prompts).toEqual([]);
      f.host.state("ready");
      await vi.advanceTimersByTimeAsync(10_000);
      await delivery.accepted;
      await delivery.settled;
      await event;
      expect(f.host.received.map((p) => p.text)).toEqual([
        "kept across outage",
      ]);
      expect(new Set(f.host.prompts.map((p) => p.id)).size).toBe(1);
      expect(f.seen.some((event) => event.type === "exit")).toBe(false);
    }
  );
  it("excludes a stale host and refuses attachment without opening a channel", async () => {
    const f = fixture("agt_stale");
    f.host.stale();
    expect(await f.runtime.listHosted()).not.toContain("agt_stale");
    expect(await f.runtime.isAlive("agt_stale")).toBe(false);
    expect(await f.runtime.attach("agt_stale")).toBe(false);
    expect(f.host.calls.some((c) => c.op === "session.attach")).toBe(false);
  });
  it("a replacement app adopts the same host journal and delivers its next prompt", async () => {
    const first = fixture("agt_replacement");
    await first.runtime.launch(launchFor("agt_replacement"));
    const echoed = first.echo("first app");
    await first.runtime.prompt("agt_replacement", "first app").settled;
    await echoed;
    first.host.state("unavailable");
    // Keep the host and journal, replace only its carrier and app client.
    const next = fixture("agt_replacement", first.host);
    first.host.state("ready");
    expect(await next.runtime.listHosted()).toContain("agt_replacement");
    expect(await next.runtime.attach("agt_replacement")).toBe(true);
    const event = next.echo("next app");
    const delivery = next.runtime.prompt("agt_replacement", "next app");
    await delivery.accepted;
    await delivery.settled;
    await event;
    expect(next.host.prompts.map((p) => p.text)).toEqual([
      "first app",
      "next app",
    ]);
    expect(
      next.host.calls.filter((c) => c.op === "session.launch")
    ).toHaveLength(1);
  });
});
