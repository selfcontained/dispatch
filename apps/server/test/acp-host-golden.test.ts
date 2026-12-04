/** App launch mapping is pinned independently of the native host/adapter goldens. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RunnerCallError, type Req } from "@dispatch/runner-protocol/contract";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import type { RuntimeLaunch } from "../src/agents/runtime.js";
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
type Case = {
  engine: "claude" | "codex" | "opencode";
  systemPrompt: string;
  personaContext: string | null;
  env?: Record<string, string>;
};
const SYSTEM = 'Be brief.\nÜnïcode ✓ — "quoted" and\ttabbed.';
const CASES: Case[] = [
  {
    engine: "claude",
    systemPrompt: SYSTEM,
    personaContext: "Persona: review only the parent's diff.",
  },
  {
    engine: "codex",
    systemPrompt: SYSTEM,
    // Over the inline budget: the host is told to read a file instead.
    personaContext: "Persona rule ✓\n".repeat(6000),
  },
  {
    engine: "opencode",
    systemPrompt: SYSTEM,
    personaContext: "Persona: review only the parent's diff.",
    env: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        instructions: ["/etc/existing-instructions.md"],
      }),
    },
  },
];

describe("app host launch contract", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync("/tmp/app-launch-contract-");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  for (const testCase of CASES)
    it(`maps ${testCase.engine} to the recorded public launch request`, async () => {
      const agentId = `agt_golden_${testCase.engine}`;
      const cwd = path.join(root, "cwd");
      const record = path.join(root, `record-${testCase.engine}`);
      const recorder = path.join(
        repoRoot,
        "packages/runner-conformance/test/fixtures/acp-recording-adapter.mjs"
      );
      mkdirSync(cwd, { recursive: true });
      let observed: Req<"session.launch"> | undefined;
      const runtime = createAcpRuntime({
        config: {
          agentStateRoot: root,
          acpAdapter: { bin: recorder, args: ["--golden-arg"] },
        },
        logger: {
          info() {},
          warn() {},
          error() {},
          debug() {},
          fatal() {},
          trace() {},
          child() {
            return this;
          },
          level: "silent",
        } as never,
        hostSeq: async () => ({ seq: 0, journalId: null }),
        syncJournal: async () => {},
        localRunner: () => ({
          async call(op, request) {
            if (op === "session.launch") {
              observed = request as Req<"session.launch">;
              throw new RunnerCallError({
                code: "forbidden",
                message: "Launch mapping captured",
              });
            }
            if (op === "session.alive") return { state: "gone" } as never;
            if (op === "session.logs")
              return { text: "", truncated: false } as never;
            throw new Error(`Unexpected fixture operation: ${op}`);
          },
          async openStream() {
            throw new Error("A rejected launch cannot attach");
          },
        }),
      });
      const launch: RuntimeLaunch = {
        agentId,
        cwd,
        engine: testCase.engine,
        model: null,
        bins: {
          claudeBin: "/opt/golden/claude",
          codexBin: "/opt/golden/codex",
          opencodeBin: "/opt/golden/opencode",
        },
        systemPrompt: testCase.systemPrompt,
        firstText: testCase.personaContext,
        mcp: {
          name: "dispatch",
          url: "http://127.0.0.1:1/api/mcp/agt_golden",
          token: "tok",
        },
        env: {
          RECORD_DIR: record,
          DISPATCH_GOLDEN_LAUNCH_VALUE: "kept",
          // The fake agent otherwise guesses its engine from the user's shell.
          FAKE_ACP_ENGINE: testCase.engine,
          ...testCase.env,
        },
        pathPrefix: ["/opt/golden/prefix-bin"],
        resumeSessionId: null,
      };

      await expect(runtime.launch(launch)).rejects.toThrow(
        "Launch mapping captured"
      );
      expect(observed).toBeDefined();
      const expected = JSON.parse(
        readFileSync(
          path.join(
            here,
            `fixtures/host-launch-contract-${testCase.engine}.json`
          ),
          "utf8"
        )
      ).request;
      expected.firstText = testCase.personaContext;
      const actual = JSON.parse(
        JSON.stringify(observed)
          .replaceAll(record, "<record>")
          .replaceAll(cwd, "<cwd>")
          .replaceAll(recorder, "<recorder>")
          .replaceAll(repoRoot, "<repo>")
          .replace(
            /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
            "<uuid>"
          )
      );
      expect(actual).toEqual(expected);
    });
});
