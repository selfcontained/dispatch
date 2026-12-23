import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type * as acp from "@agentclientprotocol/sdk";
import { sessionEvent } from "@dispatch/runner-protocol/contract";
import {
  normalizeUpdate,
  normalizeUsage,
  normalizeSettings,
  mapErrorKind,
} from "../src/session-events/normalize.js";
import {
  BUNDLED_ADAPTERS,
  TESTED_ADAPTERS,
} from "../src/session-events/adapters.generated.js";

const root = new URL("./fixtures/acp/", import.meta.url);
const pins = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).dependencies;
describe("adapter golden fixtures", () => {
  const tested: string[] = [];
  for (const adapter of readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name))
    for (const version of readdirSync(new URL(`${adapter}/`, root))) {
      const dir = new URL(`${adapter}/${version}/`, root);
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
        const identity = fixture.initialize.agentInfo;
        tested.push(`${identity.name}@${identity.version}`);
        it(`${adapter}/${version}/${file}`, () => {
          const dropped: string[] = [];
          const ctx = {
            adapter: identity,
            droppedKinds: new Set<string>(),
            log: ({ kind }: { kind: string }) => dropped.push(kind),
          };
          const events = fixture.notifications
            .map((n: { update: acp.SessionUpdate }) =>
              normalizeUpdate(n.update, ctx)
            )
            .filter(Boolean);
          expect(events).toEqual(fixture.expected);
          expect(events.every((e: unknown) => sessionEvent.check(e))).toBe(
            true
          );
          for (const n of fixture.notifications) normalizeUpdate(n.update, ctx);
          expect(new Set(dropped).size).toBe(dropped.length);
          if (fixture.provenance?.kind === "real") {
            expect(fixture.configResponses.map(normalizeSettings)).toEqual(
              fixture.expectedSettings
            );
            expect(
              fixture.promptResponses.map(
                (r: { usage: unknown }) => normalizeUsage(r.usage) ?? null
              )
            ).toEqual(fixture.expectedUsage);
            expect(
              events.some((e: { type: string }) => e.type === "message_chunk")
            ).toBe(true);
            expect(
              events.some((e: { type: string; content?: { type: string }[] }) =>
                e.content?.some((c) => c.type === "diff")
              )
            ).toBe(true);
            expect(
              events.some((e: { type: string }) => e.type === "context_usage")
            ).toBe(true);
            return;
          }
          expect(normalizeUsage(fixture.promptResponses[0].usage)).toEqual({
            inputTokens: 2,
            outputTokens: 3,
            totalTokens: 5,
          });
          expect(mapErrorKind(fixture.promptResponses[1].errorKind)).toBe(
            "transport_lost"
          );
        });
      }
    }
  it("bundled adapter pins have fixtures and generated metadata is current", () => {
    for (const adapter of Object.values(BUNDLED_ADAPTERS)) {
      expect(pins[adapter.name]).toBe(adapter.version);
      expect(tested).toContain(`${adapter.name}@${adapter.version}`);
    }
    expect([...new Set(tested)].sort()).toEqual([...TESTED_ADAPTERS].sort());
  });
  it.each(["agent_message_chunk", "agent_thought_chunk"] as const)(
    "retains the adapter message id on %s",
    (kind) => {
      for (const messageId of ["message-1", undefined, null, 7, ""]) {
        expect(
          normalizeUpdate(
            {
              sessionUpdate: kind,
              messageId,
              content: { type: "text", text: "hello" },
            } as unknown as acp.SessionUpdate,
            { adapter: null, droppedKinds: new Set(), log: () => {} }
          )
        ).toEqual({
          type: "message_chunk",
          stream: kind === "agent_message_chunk" ? "assistant" : "thought",
          part: { type: "text", text: "hello" },
          ...(messageId === "message-1" ? { messageId } : {}),
        });
      }
    }
  );
  describe("context_usage model", () => {
    const usage = (meta?: unknown) =>
      normalizeUpdate(
        {
          sessionUpdate: "usage_update",
          used: 1200,
          size: 200000,
          cost: { amount: 0.25, currency: "USD" },
          ...(meta === undefined ? {} : { _meta: meta }),
        } as unknown as acp.SessionUpdate,
        { adapter: null, droppedKinds: new Set(), log: () => {} }
      );
    const base = {
      type: "context_usage",
      used: 1200,
      size: 200000,
      cost: { amount: 0.25, currency: "USD" },
    };
    it.each([
      "claude-opus-5-5",
      "claude-sonnet-5[1m]",
      "us.anthropic.claude-haiku-5-5:0",
      "a".repeat(128),
    ])("carries the adapter's resolved model %s", (model) => {
      const event = usage({
        "_claude/rateLimit": { status: "allowed" },
        "_claude/model": model,
      });
      expect(event).toStrictEqual({ ...base, model });
      expect(sessionEvent.check(event)).toBe(true);
    });
    it.each([
      ["no meta", undefined],
      ["meta without a model", { "_claude/rateLimit": {} }],
      ["a non-object meta", "claude-opus-5-5"],
      ["a synthetic model", { "_claude/model": "<synthetic>" }],
      ["an empty model", { "_claude/model": "" }],
      ["a null model", { "_claude/model": null }],
      ["a numeric model", { "_claude/model": 5 }],
      ["an over-long model", { "_claude/model": "a".repeat(129) }],
      ["a leading separator", { "_claude/model": "-claude-opus" }],
      ["a leading space", { "_claude/model": " claude-opus" }],
      ["a control character", { "_claude/model": "claude-opus\n5" }],
      ["markup", { "_claude/model": "claude<b>opus</b>" }],
    ])("omits model for %s", (_label, meta) => {
      const event = usage(meta);
      expect(event).toStrictEqual(base);
      expect(event).not.toHaveProperty("model");
    });
  });
  it("preserves explicit compaction clears as empty typed patches", () => {
    expect(
      normalizeUpdate(
        {
          sessionUpdate: "compaction_update",
          compactionId: "c",
          status: "failed",
          summary: null,
          error: null,
        } as unknown as acp.SessionUpdate,
        { adapter: null, droppedKinds: new Set(), log() {} }
      )
    ).toEqual({
      type: "compaction",
      id: "c",
      status: "failed",
      summary: "",
      error: "",
    });
  });
  it.each([
    { sessionUpdate: "plan_update", plan: { type: "items", entries: [] } },
    { sessionUpdate: "plan_removed" },
    { sessionUpdate: "compaction_update", compactionId: "c", summary: {} },
    {
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c",
      content: { type: "text", text: 7 },
    },
  ])("drops malformed unstable fields: %j", (update) => {
    expect(
      normalizeUpdate(update as unknown as acp.SessionUpdate, {
        adapter: null,
        droppedKinds: new Set(),
        log: () => {},
      })
    ).toBeNull();
  });
  it.each([
    [-32000, "authentication_required"],
    ["oauth_org_not_allowed", "authentication_required"],
    ["verification_required", "access_denied"],
    ["billing_error", "quota_exhausted"],
    ["usage_limit", "quota_exhausted"],
    ["rate_limit", "rate_limited"],
    ["overloaded", "overloaded"],
    ["server_error", "server_error"],
    ["worker_shutdown", "transport_lost"],
    ["no_result", "no_result"],
    ["model_not_found", "bad_request"],
    ["max_output_tokens", "context_exhausted"],
    ["new_code", "unknown"],
  ])("maps error %s to %s", (raw, expected) =>
    expect(mapErrorKind(raw)).toBe(expected)
  );
  it("rejects malformed unstable updates and strips tool metadata", () => {
    const ctx = {
      adapter: null,
      droppedKinds: new Set<string>(),
      log: () => {},
    };
    expect(
      normalizeUpdate(
        {
          sessionUpdate: "plan_update",
          plan: { type: "items", entries: [{}] },
        } as unknown as acp.SessionUpdate,
        ctx
      )
    ).toBeNull();
    expect(
      normalizeUpdate(
        { sessionUpdate: "notice", title: "" } as unknown as acp.SessionUpdate,
        ctx
      )
    ).toBeNull();
    expect(
      normalizeUpdate(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t",
          title: null,
          status: null,
        } as unknown as acp.SessionUpdate,
        ctx
      )
    ).toEqual({ type: "tool_call_update", id: "t" });
  });
});
