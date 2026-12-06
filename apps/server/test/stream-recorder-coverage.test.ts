import "./setup-runner-identity.js";
import { beforeAll, afterAll, expect, it } from "vitest";
import type { Pool } from "pg";
import { hostEvent, type Shape } from "@dispatch/runner-protocol/contract";
import type { DriverEvent } from "@dispatch/runner-protocol/host";
import { StreamRecorder } from "../src/agents/acp/stream-recorder.js";
import { StreamStore } from "../src/agents/acp/stream-store.js";
import { setupTestDb, runTestMigrations, teardownTestDb } from "./db/setup.js";
let pool: Pool;
beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    "INSERT INTO agents(id,name,cwd,status) VALUES ('agt_coverage','Coverage','/workspace','running')"
  );
});
afterAll(teardownTestDb);
function sample(shape: Shape): unknown {
  if (typeof shape === "string")
    return shape === "string"
      ? "fixture"
      : shape === "boolean"
        ? false
        : shape === "json"
          ? null
          : 1;
  if ("literal" in shape) return shape.literal[0];
  if ("nullable" in shape) return null;
  if ("array" in shape) return [];
  if ("record" in shape) return {};
  if ("union" in shape) return sample(shape.union[0]);
  if ("object" in shape)
    return Object.fromEntries(
      Object.entries(shape.object)
        .filter(([, v]) => !(typeof v === "object" && "optional" in v))
        .map(([k, v]) => [k, sample(v as Shape)])
    );
  throw new Error("Opaque value in event schema");
}
const noops = ["permissions", "settings", "commands", "session_info"];
const members = "union" in hostEvent.shape ? hostEvent.shape.union : [];
it("projects every event-schema member, with explicit no-ops", async () => {
  const store = new StreamStore(pool);
  const recorder = new StreamRecorder(store);
  const encountered = new Set<string>();
  for (const member of members) {
    const event = {
      ...(sample(member) as object),
      agentId: "agt_coverage",
    } as DriverEvent;
    expect(hostEvent.check(event)).toBe(true);
    encountered.add(event.type);
    const before = (await store.list("agt_coverage", 100)).length;
    await recorder.handle(event);
    await recorder.flush("agt_coverage");
    if (noops.includes(event.type))
      expect((await store.list("agt_coverage", 100)).length).toBe(before);
  }
  expect([...encountered].sort()).toEqual(
    [
      "steered",
      "prompt_delivered",
      "steering_picked_up",
      "permissions",
      "turn",
      "message_chunk",
      "tool_call",
      "tool_call_update",
      "plan",
      "compaction",
      "compaction_summary_chunk",
      "notice",
      "context_usage",
      "settings",
      "commands",
      "session_info",
      "exit",
    ].sort()
  );
  expect(noops.every((type) => encountered.has(type))).toBe(true);
});
