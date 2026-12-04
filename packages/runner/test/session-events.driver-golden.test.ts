import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { AcpDriver, type DriverEvent } from "../src/host/driver.js";
import { engineSpecFor } from "../src/host/engine-spec.js";
import { createFakeAcpAgent } from "./helpers/fake-acp-agent.js";
import { normalizeUsage } from "../src/session-events/normalize.js";
const root = new URL("./fixtures/acp/", import.meta.url);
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
      it(`driver emits golden runner events: ${adapter}/${version}/${file}`, async () => {
        const engine =
          adapter === "codex-acp"
            ? "codex"
            : adapter === "antigravity"
              ? "antigravity"
              : "claude";
        const response = fixture.promptResponses.find(
          (r: { stopReason?: string }) => r.stopReason
        ) ?? { stopReason: "end_turn" };
        const fake = createFakeAcpAgent({
          turn: async (_prompt, emit) => {
            for (const n of fixture.notifications) await emit(n.update);
            return response;
          },
        });
        const droppedKinds: string[] = [];
        const driver = new AcpDriver({
          spawn: () =>
            fake.child as unknown as import("../src/host/driver.js").ChildProcessLike,
          resolveBinary: async (b) => b,
          ownership: {
            ownedEnvironment: (env) => ({ env, marker: "fixture-owned" }),
            killOwnedProcesses() {},
          },
          logger: {
            info() {},
            warn(details) {
              if (typeof details.kind === "string")
                droppedKinds.push(details.kind);
            },
            error() {},
            debug() {},
          },
        });
        const events: DriverEvent[] = [];
        driver.onEvent((e) => events.push(e));
        await driver.start({
          agentId: "fixture",
          cwd: "/workspace",
          engine: engineSpecFor(engine, {
            claudeBin: "/fixture/claude",
            codexBin: "/fixture/codex",
            antigravityBin: "/fixture/agy",
            adapter: { bin: "/fixture/acp" },
          }),
          sessionId: null,
          env: {},
          systemPromptAppend: null,
        });
        events.length = 0;
        try {
          await driver.prompt("fixture", "fixture");
          const turns = events.filter((e) => e.type === "turn");
          expect(turns).toHaveLength(2);
          expect(turns[0]).toMatchObject({
            type: "turn",
            state: "started",
            origin: "prompt",
          });
          expect(turns[1]).toMatchObject({
            type: "turn",
            state: "settled",
            stopReason: response.stopReason,
            ...(response.usage
              ? { usage: normalizeUsage(response.usage) }
              : {}),
          });
          const output = events
            .filter(
              (e) =>
                e.type !== "turn" &&
                e.type !== "prompt_delivered" &&
                e.type !== "steering_picked_up"
            )
            .map(({ agentId: _, ...event }) => event);
          expect(output).toEqual(fixture.expected);
          await driver.prompt("fixture", "fixture again");
          expect(new Set(droppedKinds).size).toBe(droppedKinds.length);
          expect(output.every((e) => !("update" in e) && !("_meta" in e))).toBe(
            true
          );
        } finally {
          await driver.stop("fixture");
        }
      });
    }
