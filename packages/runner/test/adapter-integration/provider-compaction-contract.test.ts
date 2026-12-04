import { SessionBackgroundWork } from "@agentclientprotocol/claude-agent-acp/dispatch-test/background-work";
import { ClaudeAcpAgent } from "@agentclientprotocol/claude-agent-acp/dispatch-test/acp-agent";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { ContextCompactionLifecycle } from "@agentclientprotocol/claude-agent-acp/dispatch-test/context-compaction";
import { describe, expect, it, vi } from "vitest";
import fixtures from "../../../../test-fixtures/provider-compactions.json" with { type: "json" };
import { normalizeUpdate } from "../../src/session-events/normalize.js";
function normalized(update: unknown) {
  const event = normalizeUpdate(update as SessionUpdate, {
    adapter: null,
    droppedKinds: new Set(),
    log() {},
  });
  if (!event || event.type !== "compaction")
    throw Error("Expected compaction event");
  return event;
}
describe("recorded provider compaction normalization", () => {
  it.each(fixtures.samples)(
    "maps $runtime/$model recorded seq$seq into runner events",
    (sample) => {
      expect(normalized(sample.acpStart)).toEqual({
        type: "compaction",
        id: sample.key,
        status: "in_progress",
      });
      const end = normalized(
        sample.originalSummaryLength
          ? {
              ...sample.acpEnd,
              summary: [{ type: "text", text: sample.payload.summary }],
            }
          : sample.acpEnd
      );
      expect(end).toEqual({
        type: "compaction",
        id: sample.key,
        status: sample.payload.status,
        ...(sample.originalSummaryLength
          ? { summary: sample.payload.summary }
          : {}),
      });
    }
  );
  it("the installed Claude lifecycle emits the fixture's real shape without a model", async () => {
    const sample = fixtures.samples.find((x) => x.runtime === "claude")!;
    const emitted: unknown[] = [];
    const lifecycle = new ContextCompactionLifecycle(
      async (notification) => {
        emitted.push(notification.update);
      },
      { sessionId: "fixture", presentation: "compaction_update" }
    );
    await lifecycle.start(sample.key);
    expect(emitted[0]).toEqual(sample.acpStart);
    lifecycle.recordSummary(sample.payload.summary);
    await lifecycle.finish(sample.key, "completed");
    expect(emitted[1]).toMatchObject(sample.acpEnd);
    expect(normalized(emitted[1])).toEqual({
      type: "compaction",
      id: sample.key,
      ...sample.payload,
    });
  });
});
it("the installed Claude consumer maps native SDK compacting status to the fixture ACP entry", async () => {
  const sample = fixtures.samples.find(
    (sample) => sample.runtime === "claude"
  )!;
  const sessionUpdate = vi.fn(async () => {});
  const error = vi.fn();
  const adapter = new ClaudeAcpAgent(
    { sessionUpdate } as unknown as ConstructorParameters<
      typeof ClaudeAcpAgent
    >[0],
    { error, log: vi.fn() }
  ) as unknown as {
    clientCapabilities: unknown;
    sessions: Record<string, unknown>;
    runConsumer(session: unknown, params: { sessionId: string }): Promise<void>;
  };
  adapter.clientCapabilities = { session: { compaction: {} } };
  const turn = {
    events: { inserted: vi.fn(), running: vi.fn() },
    settled: false,
    steeredEchoes: new Set(),
    reject: vi.fn(),
    resolve: vi.fn(),
  };
  let session!: {
    activeTurn: typeof turn | undefined;
    turnQueue: unknown[];
    [key: string]: unknown;
  };
  session = {
    activeTurn: turn as typeof turn | undefined,
    cancelController: new AbortController(),
    turnQueue: [],
    sessionFailureState: {},
    messageIdToUuid: new Map(),
    background: new SessionBackgroundWork("fixture"),
    liveBackgroundTasks: new Map(),
    accumulatedUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
    },
    settingsManager: { dispose: vi.fn() },
    input: { end: vi.fn() },
    query: Object.assign(
      (async function* () {
        yield {
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: sample.key,
        };
        yield {
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "success",
          uuid: sample.key,
        };
        session.activeTurn = undefined;
      })(),
      { close: vi.fn() }
    ),
  };
  adapter.sessions.fixture = session;
  await adapter.runConsumer(session, { sessionId: "fixture" });
  expect(error).not.toHaveBeenCalled();
  expect(
    sessionUpdate.mock.calls.map(
      (call) => (call as unknown as [{ update: unknown }])[0].update
    )
  ).toEqual([sample.acpStart, sample.acpEnd]);
});
