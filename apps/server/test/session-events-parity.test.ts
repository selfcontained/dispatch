/** Temporary step-3 oracle: removed with ACP consumers in step 4. */
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { StreamRecorder } from "../src/agents/acp/stream-recorder.js";
import { StreamRecorder as LegacyRecorder } from "../src/agents/acp/stream-recorder-parity-oracle.js";
import { StreamStore } from "../src/agents/acp/stream-store.js";
import {
  normalizeUpdate,
  normalizeUsage,
} from "../../../packages/runner/src/session-events/normalize.js";
import { setupTestDb, runTestMigrations, teardownTestDb } from "./db/setup.js";
let pool: Pool;
const agentId = "agt_event_parity";
beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    "INSERT INTO agents (id,name,cwd,status) VALUES ($1,'Parity','/workspace','running')",
    [agentId]
  );
});
afterAll(async () => {
  await teardownTestDb();
});
const root = new URL(
  "../../../packages/runner/test/fixtures/acp/",
  import.meta.url
);
for (const adapter of readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name))
  for (const version of readdirSync(new URL(adapter + "/", root)))
    for (const file of readdirSync(
      new URL(`${adapter}/${version}/`, root)
    ).filter((f) => f.endsWith(".json"))) {
      const fixture = JSON.parse(
        readFileSync(new URL(`${adapter}/${version}/${file}`, root), "utf8")
      );
      it(`stores identical rows: ${adapter}/${version}/${file}`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));
        try {
          const run = async (normalized: boolean) => {
            await pool.query(
              "DELETE FROM agent_stream_events WHERE agent_id=$1",
              [agentId]
            );
            const store = new StreamStore(pool);
            const recorder = normalized
              ? new StreamRecorder(store)
              : new LegacyRecorder(store);
            recorder.setCwd(agentId, "/workspace");
            const handle = (e: unknown) => recorder.handle(e as never);
            await handle({
              type: "turn",
              agentId,
              state: "started",
              origin: "prompt",
              text: "fixture",
            });
            const ctx = {
              adapter: fixture.initialize.agentInfo,
              droppedKinds: new Set<string>(),
              log: () => {},
            };
            for (const n of fixture.notifications) {
              const event = normalized
                ? normalizeUpdate(n.update, ctx)
                : { type: "update", update: n.update };
              if (event) await handle({ ...event, agentId });
            }
            const response = fixture.promptResponses.find(
              (r: { stopReason?: string }) => r.stopReason
            );
            await handle({
              type: "turn",
              agentId,
              state: "settled",
              stopReason: response?.stopReason ?? "end_turn",
              ...(response?.usage
                ? {
                    usage: normalized
                      ? normalizeUsage(response.usage)
                      : response.usage,
                  }
                : {}),
            });
            await recorder.flush(agentId);
            const { rows } = await pool.query(
              "SELECT kind,key,payload FROM agent_stream_events WHERE agent_id=$1 ORDER BY seq",
              [agentId]
            );
            return rows.map((row) => ({
              ...row,
              key: row.kind === "plan" ? "plan:turn" : row.key,
            }));
          };
          expect(await run(true)).toEqual(await run(false));
        } finally {
          vi.useRealTimers();
        }
      });
    }
