/** App attachment policy; coordinator/runner handoff behavior lives in conformance. */
import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { placementForRunner } from "./helpers/runner-host-public.js";
const runnerId = "rnr_one",
  agentId = "agt_retained",
  instanceId = "host-instance";
it.each([
  [runnerId, agentId, instanceId, 7, true],
  [runnerId, agentId, instanceId, 8, false],
  [runnerId, agentId, "another-instance", 7, false],
  [runnerId, "another-agent", instanceId, 7, false],
  ["another-runner", agentId, instanceId, 7, false],
] as const)(
  "matches attached host identity and connection: %s/%s/%s/%s",
  (runner, sessionId, host, epoch, expected) => {
    const runnerHosts = vi.fn((id: string) =>
      id === runnerId ? [{ agentId, instanceId, attachedEpoch: 7 }] : []
    );
    const result = AgentManager.prototype.isRunnerSessionAttached.call(
      { runtime: { runnerHosts } } as never,
      runner,
      { sessionId, instanceId: host },
      epoch
    );
    expect(result).toBe(expected);
    expect(runnerHosts).toHaveBeenCalledWith(runner);
  }
);
it.each([
  [runnerId, agentId, true],
  ["another-runner", agentId, false],
  [runnerId, "another-agent", false],
] as const)(
  "attaches only an agent placed on the runner: %s/%s",
  async (runner, id, expected) => {
    const attach = vi.fn(async () => {}),
      setCwd = vi.fn();
    const getAgent = vi.fn(async (id: string) =>
      id === agentId
        ? { id, cwd: "/runner/work", placement: placementForRunner(runnerId) }
        : null
    );
    await AgentManager.prototype.attachRunnerSession.call(
      { runtime: { attach }, streamRecorder: { setCwd }, getAgent } as never,
      runner,
      id
    );
    expect(attach).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(setCwd).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) {
      expect(attach).toHaveBeenCalledWith(agentId);
      expect(setCwd).toHaveBeenCalledWith(agentId, "/runner/work");
    }
  }
);

import { Duplex } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import type { HostMessage } from "@dispatch/runner-protocol/host";

it("reports an attachment epoch only after the normalized host replay completes", async () => {
  const root = await mkdtemp(join(tmpdir(), "app-update-attach-"));
  let ours!: Duplex, theirs!: Duplex;
  const side = (peer: () => Duplex) =>
    new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        peer().push(chunk);
        done();
      },
      destroy(error, done) {
        peer().push(null);
        done(error);
      },
    });
  ours = side(() => theirs);
  theirs = side(() => ours);
  let welcomed!: () => void;
  const welcomeSent = new Promise<void>((resolve) => (welcomed = resolve));
  const send = (message: HostMessage) =>
    theirs.write(JSON.stringify(message) + "\n");
  theirs.once("data", (chunk) => {
    expect(JSON.parse(String(chunk).trim()).type).toBe("hello");
    send({
      type: "welcome",
      session: { eventsVersion: 1, adapter: null, engineProtocol: null },
      commands: [],
      settings: [],
      sessionProtocolVersion: 2,
      replayCompleteSupported: true,
      agentId,
      engine: "claude",
      sessionId: "session",
      resumed: true,
      running: true,
      turn: null,
      journalSeq: 0,
      journalId: "journal",
      hostInstanceId: instanceId,
    });
    welcomed();
  });
  const runtime = createAcpRuntime({
    config: {
      agentStateRoot: root,
      agentRuntime: "acp",
      dispatchBinDir: root,
    } as never,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    syncJournal: async () => {},
    placement: async () => runnerId,
    remote: {
      available: () => true,
      connectionEpoch: () => 7,
      call: async () => ({ state: "live" }),
      openStream: async () => ({ channel: ours }),
    } as never,
  });
  try {
    const attaching = runtime.attach(agentId);
    await welcomeSent;
    expect(runtime.runnerHosts?.(runnerId)[0]?.attachedEpoch).toBeUndefined();
    send({ type: "replay_complete" });
    await attaching;
    expect(runtime.runnerHosts?.(runnerId)[0]).toMatchObject({
      agentId,
      instanceId,
      attachedEpoch: 7,
    });
    const manager = { runtime };
    expect(
      AgentManager.prototype.isRunnerSessionAttached.call(
        manager as never,
        runnerId,
        { sessionId: agentId, instanceId },
        7
      )
    ).toBe(true);
    expect(
      AgentManager.prototype.isRunnerSessionAttached.call(
        manager as never,
        runnerId,
        { sessionId: agentId, instanceId },
        8
      )
    ).toBe(false);
  } finally {
    runtime.releaseRunnerHost?.(agentId);
    ours.destroy();
    theirs.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
