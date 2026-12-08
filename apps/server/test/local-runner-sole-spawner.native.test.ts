import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect, vi } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import { startPublicSessionRunner } from "./helpers/public-session-runner.js";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/runner-host-public.js";
it("launches and stops an app host through the public session lifecycle", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "app-spawner-"));
  vi.stubEnv(
    "RUNNER_HOST_COMMAND",
    JSON.stringify([
      "bun",
      fileURLToPath(new URL("../src/main.ts", import.meta.url)),
      "agent-host",
    ])
  );
  const child = startPublicSessionRunner(path.join(root, "state"), {
    env: {
      RUNNER_HOST_COMMAND: JSON.stringify([
        "bun",
        fileURLToPath(new URL("../src/main.ts", import.meta.url)),
        "agent-host",
      ]),
    },
  });
  const agentId = "agt_rollback";
  const fakeAgent = fileURLToPath(
    new URL("../../../e2e/fixtures/fake-acp-agent.mjs", import.meta.url)
  );
  const logger = {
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
  };
  try {
    await child.ready();
    const call = vi.spyOn(child.session, "call");
    const runtime = createAcpRuntime({
      config: {
        agentStateRoot: path.join(root, "state"),
        agentRuntime: "acp",
        acpAdapter: { bin: fakeAgent },
        dispatchBinDir: fileURLToPath(new URL("../../../bin", import.meta.url)),
      },
      logger: logger as never,
      hostSeq: async () => ({ seq: 0, journalId: null }),
      syncJournal: async () => {},
      localRunner: () => child.session,
    });
    await runtime.launch({
      agentId,
      cwd: root,
      engine: "claude",
      model: null,
      bins: { claudeBin: "claude", codexBin: null },
      systemPrompt: "Be brief.",
      mcp: {
        name: "dispatch",
        ...runnerDirectory({}).mcpUrl(controllerPlacement(), agentId),
        token: "tok",
      },
      env: {},
      pathPrefix: [],
      resumeSessionId: null,
    });
    expect(
      (
        await child.session.call("session.alive", {
          session: sessionFromWire(agentId),
        })
      ).state
    ).toBe("live");
    expect(call.mock.calls.some(([op]) => op === "session.launch")).toBe(true);
    await runtime.stop(agentId, true);
    expect(
      (
        await child.session.call("session.alive", {
          session: sessionFromWire(agentId),
        })
      ).state
    ).toBe("gone");
    expect(call.mock.calls.some(([op]) => op === "session.stop")).toBe(true);
  } finally {
    await child.stop();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
