/** Native controller ownership, descendant cleanup, and durable journal/launch files. */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import net from "node:net";
import { encodeMessage, ndjsonDecoder } from "./runner-update-hold-fixtures.js";
import type { HostMessage } from "@dispatch/runner-protocol/host";
import { spawn, execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DriverEvent } from "@dispatch/runner-protocol/host";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import type { AgentRuntime, RuntimeLaunch } from "../src/agents/runtime.js";
import {
  publicSessionRunnerFor as localRunnerFor,
  stopPublicSessionRunners as stopLocalRunners,
} from "./helpers/public-session-runner.js";

import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/runner-host-public.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const mainTs = path.resolve(here, "../src/main.ts");
const fakeAgent = path.join(repoRoot, "e2e/fixtures/fake-acp-agent.mjs");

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

type Seen = { agentId: string; event: DriverEvent; seq: number };

function runtimeWith(
  stateRoot: string,
  hostSeq: () => number,
  journalId: string | null = null,
  adapter: { bin: string; args?: string[] } | null = { bin: fakeAgent },
  overrides?: Partial<Parameters<typeof createAcpRuntime>[0]>
): {
  runtime: AgentRuntime;
  seen: Seen[];
  synced: Array<{ journalId: string | null; reset: boolean }>;
} {
  const seen: Seen[] = [];
  const synced: Array<{ journalId: string | null; reset: boolean }> = [];
  const runtime = createAcpRuntime({
    config: {
      agentStateRoot: stateRoot,
      agentRuntime: "acp",
      acpAdapter: adapter ?? undefined,
      dispatchBinDir: path.join(repoRoot, "bin"),
    },
    logger,
    hostSeq: async () => ({ seq: hostSeq(), journalId }),
    syncJournal: async (_agentId, id, reset) => {
      synced.push({ journalId: id, reset });
    },
    localRunner: () => localRunnerFor(stateRoot).session,
    ...overrides,
  });
  runtime.onEvent((agentId, event, seq) => {
    seen.push({ agentId, event, seq });
  });
  return { runtime, seen, synced };
}

function launchFor(agentId: string, cwd: string): RuntimeLaunch {
  return {
    agentId,
    cwd,
    engine: "claude",
    model: null,
    bins: {
      claudeBin: "claude",
      codexBin: null,
    },
    systemPrompt: "Be brief.",
    mcp: {
      name: "dispatch",
      ...runnerDirectory({}).mcpUrl(controllerPlacement(), agentId),
      token: "tok",
    },
    env: {},
    pathPrefix: [],
    resumeSessionId: null,
  };
}

async function expectEcho(
  runtime: AgentRuntime,
  _seen: Seen[],
  id: string,
  text: string
) {
  const echoed = waitEvent(
    runtime,
    (e) =>
      e.type === "message_chunk" &&
      e.part.type === "text" &&
      e.part.text.includes(text)
  );
  const delivery = runtime.prompt(id, text);
  await delivery.accepted;
  await delivery.settled;
  await echoed;
}
function waitEvent(
  runtime: AgentRuntime,
  predicate: (event: DriverEvent) => boolean
) {
  return new Promise<void>((resolve) => {
    const off = runtime.onEvent((_id, event) => {
      if (predicate(event)) {
        off();
        resolve();
      }
    });
  });
}
describe("native ACP controller handoff", () => {
  let stateRoot: string;
  let cwd: string;
  const additionalRoots: string[] = [];
  beforeAll(() => {
    stateRoot = mkdtempSync("/tmp/acp-native-state-");
    cwd = mkdtempSync("/tmp/acp-native-cwd-");
    execFileSync("git", ["init", "-q", cwd]);
    writeFileSync(path.join(cwd, "user-notes.txt"), "preserve user work\n");
    vi.stubEnv(
      "RUNNER_HOST_COMMAND",
      JSON.stringify(["bun", mainTs, "agent-host"])
    );
  });
  afterAll(async () => {
    await stopLocalRunners();
    vi.unstubAllEnvs();
    for (const root of [stateRoot, cwd, ...additionalRoots])
      rmSync(root, { recursive: true, force: true });
  });
  it("reattaches to an active native host after its controller exits", async () => {
    const id = "agt_native_handoff";
    const parentId = "agt_native_parent";
    const folder = mkdtempSync(path.join(cwd, "session-"));
    const handoffRoot = mkdtempSync("/tmp/app-host-handoff-");
    additionalRoots.push(handoffRoot);
    const input = launchFor(id, folder);
    input.fullAccess = false;
    const adapter = {
      bin: "bun",
      args: [
        path.join(
          repoRoot,
          "packages/runner/test/helpers/remote-acp-fixture.ts"
        ),
      ],
    };
    const controller = path.join(handoffRoot, "handoff.ts");
    // The earlier app reaches the same local runner child as the next one.
    // Exit only after the engine has begun the turn. Nothing in this process
    // runs the host's stop path or can resolve a promise in the new controller.
    writeFileSync(
      controller,
      `
      import {createAcpRuntime} from ${JSON.stringify(pathToFileURL(path.join(here, "helpers/acp-runtime.ts")).href)};
      import {runnerDirectory, controllerPlacement} from ${JSON.stringify(pathToFileURL(path.join(here, "helpers/runner-host-public.ts")).href)};
      import {publicSessionRunnerFor} from ${JSON.stringify(pathToFileURL(path.join(here, "helpers/public-session-runner.ts")).href)};
      process.env.RUNNER_HOST_COMMAND = ${JSON.stringify(JSON.stringify(["bun", mainTs, "agent-host"]))};
      const child = publicSessionRunnerFor(${JSON.stringify(handoffRoot)}).session;
      await child.call("runner.describe", {}, {wait:true, signal:AbortSignal.timeout(5000)});
      const runtime = createAcpRuntime({
        config: ${JSON.stringify({ agentStateRoot: handoffRoot, acpAdapter: adapter })},
        logger: {info(){}, warn(){}, debug(){}, error(){}},
        hostSeq:async()=>({seq:0,journalId:null}), syncJournal:async()=>{},
        localRunner: () => child,
      });
      const input = ${JSON.stringify(input)};
      await runtime.launch({...input, agentId: ${JSON.stringify(parentId)}, mcp: {...input.mcp, ...runnerDirectory({}).mcpUrl(controllerPlacement(), ${JSON.stringify(parentId)})}});
      const {sessionId}=await runtime.launch(input);
      const pid=Number(await Bun.file(${JSON.stringify(path.join(handoffRoot, id, "host.pid"))}).text());
      let cursor = 0;
      const ready = Promise.withResolvers();
      runtime.onEvent((id, event, seq) => {
        if (id !== input.agentId) return;
        cursor = Math.max(cursor, seq);
        const permission = runtime.getPermissions(id).requests[0];
        if (permission && cursor > 0) ready.resolve(permission.id);
      });
      const turn = runtime.prompt(input.agentId, "proof-count prove-permission");
      await turn.accepted;
      const permissionId = await ready.promise;
      process.stdout.write(JSON.stringify({sessionId, pid, seq:cursor, permissionId}) + "\\n", () => process.exit(0));
    `
    );
    const result = execFileSync("bun", [controller], {
      timeout: 20_000,
      encoding: "utf8",
    });
    const checkpoint = JSON.parse(result.trim());
    expect(checkpoint.pid).toBeGreaterThan(0);
    const journalId = readFileSync(
      path.join(handoffRoot, id, "journal.id"),
      "utf8"
    ).trim();
    const { runtime, seen } = runtimeWith(
      handoffRoot,
      () => checkpoint.seq,
      journalId
    );
    const parent = runtimeWith(handoffRoot, () => 0);
    try {
      expect(await runtime.listHosted()).toContain(id);
      expect(await runtime.inspectHost!(id)).toMatchObject({
        sessionHandle: id,
        processState: "live",
        attached: false,
        activity: "unknown",
        capabilities: null,
      });
      // The orphan is known busy at the controller's permission checkpoint.
      // Reject idle-only shutdown on the host itself, before attaching this app.
      const probe = net.createConnection(
        path.join(handoffRoot, id, "host.sock")
      );
      try {
        await once(probe, "connect");
        const decode = ndjsonDecoder<HostMessage>();
        const pong = new Promise<void>((resolve) => {
          probe.on("data", (chunk) => {
            if (decode(chunk).some((frame) => frame.type === "pong")) resolve();
          });
        });
        probe.write(
          encodeMessage({ type: "shutdown", idleOnly: true }) +
            encodeMessage({ type: "ping" })
        );
        await pong;
      } finally {
        const closed = once(probe, "close");
        probe.destroy();
        await closed;
      }
      expect(await runtime.attach(id)).toBe(true);
      expect(await runtime.inspectHost!(id)).toMatchObject({
        processState: "live",
        attached: true,
        activity: "busy",
        cursor: { journalId },
      });
      expect(
        Number(readFileSync(path.join(handoffRoot, id, "host.pid"), "utf8"))
      ).toBe(checkpoint.pid);
      expect(runtime.getPermissions(id).requests[0]?.id).toBe(
        checkpoint.permissionId
      );
      const settled = waitEvent(
        runtime,
        (event) => event.type === "turn" && event.state === "settled"
      );
      await runtime.answerPermission(id, checkpoint.permissionId, "allow");
      await settled;
      expect(
        seen.filter(
          ({ event }) => event.type === "turn" && event.state === "settled"
        )
      ).toHaveLength(1);
      expect(seen.find(({ seq }) => seq > 0)?.seq).toBe(checkpoint.seq + 1);
      expect(
        readFileSync(path.join(folder, "provider-invocations"), "utf8")
      ).toBe("called\n");
      expect(await runtime.inspectHost!(id)).toMatchObject({
        processState: "live",
        activity: "idle",
        capabilities: { steering: expect.any(Boolean) },
      });
      writeFileSync(path.join(folder, "review-marker.txt"), "native-handoff");
      expect(readFileSync(path.join(folder, "protected-action"), "utf8")).toBe(
        "allowed\n"
      );
      expect(await parent.runtime.attach(parentId)).toBe(true);
      const marker = waitEvent(
        parent.runtime,
        (event) =>
          event.type === "message_chunk" &&
          event.stream === "assistant" &&
          event.part.type === "text" &&
          event.part.text.includes("Checkout marker native-handoff")
      );
      await parent.runtime.prompt(parentId, "proof-reviewed-checkout").settled;
      await marker;
      const beforeProbation = seen.length;
      expect(await runtime.stopIdleHostForRecovery!(id)).toBe(true);
      expect(seen).toHaveLength(beforeProbation);
    } finally {
      await parent.runtime.stop(parentId, true);
      await parent.runtime.discard(parentId);
      await runtime.stop(id, true);
      await runtime.discard(id);
    }
    expect(await runtime.inspectHost!(id)).toMatchObject({
      processState: "gone",
      attached: false,
    });
    mkdirSync(path.join(handoffRoot, id));
    writeFileSync(path.join(handoffRoot, id, "host.pid"), String(process.pid));
    expect(await runtime.inspectHost!(id)).toMatchObject({
      processState: "stale",
      attached: false,
    });
    expect(await runtime.listHosted()).not.toContain(id);
    expect(readFileSync(path.join(folder, "review-marker.txt"), "utf8")).toBe(
      "native-handoff"
    );
  }, 40_000);

  it("cleans detached owned children without stopping an unrelated process", async () => {
    const id = "agt_owned_cleanup";
    const wrapper = path.join(stateRoot, "adapter.mjs");
    const pidFile = path.join(stateRoot, "child.pid");
    writeFileSync(
      wrapper,
      `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: child.pid, adapter: process.pid }));
child.unref();
await import(${JSON.stringify(pathToFileURL(fakeAgent).href)});
`,
      { mode: 0o755 }
    );
    const control = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" }
    );
    const controlExited = once(control, "exit");
    const { runtime, seen } = runtimeWith(stateRoot, () => 0, null, {
      bin: wrapper,
    });
    const launch = {
      ...launchFor(id, cwd),
      engine: "antigravity" as const,
      fullAccess: false,
    };
    const alive = (pid: number) => {
      try {
        return !execFileSync("ps", ["-p", String(pid), "-o", "stat="], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        })
          .trim()
          .startsWith("Z");
      } catch {
        return false;
      }
    };
    const secondId = "agt_peer_cleanup";
    const native = runtimeWith(stateRoot, () => 0, null, null);
    const nativeId = "agt_native_opencode";
    writeFileSync(
      path.join(cwd, ".env"),
      `DISPATCH_ACP_ADAPTER_COMMAND='["/definitely/invalid-adapter"]'\n`
    );
    const before = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
    });
    try {
      const context = "Persona rule\n".repeat(6000) + "FINAL BRIEFING RULE";
      const peerLaunch = {
        ...launchFor(secondId, cwd),
        engine: "codex" as const,
        firstText: context,
        systemPrompt: "COMPLETE NATIVE GUIDANCE",
      };
      await runtime.launch(peerLaunch);
      expect(
        readFileSync(path.join(stateRoot, secondId, "first-text.md"), "utf8")
      ).toBe(context);

      await expectEcho(
        runtime,
        seen,
        secondId,
        "normal completion before cleanup"
      );
      expect(
        seen.some(
          ({ agentId, event }) =>
            agentId === secondId &&
            event.type === "message_chunk" &&
            event.part.type === "text" &&
            event.part.text.includes("COMPLETE NATIVE GUIDANCE")
        )
      ).toBe(true);
      const initial = await runtime.launch(launch);
      const { child: pid } = JSON.parse(readFileSync(pidFile, "utf8"));
      expect(alive(pid)).toBe(true);
      await runtime.stop(id, false);
      expect(alive(pid)).toBe(false);
      expect(
        await runtime.launch({
          ...launch,
          resumeSessionId: initial.sessionId,
          model: "retired-model",
          effort: "max",
        })
      ).toMatchObject({ sessionId: initial.sessionId, resumed: true });
      expect(runtime.getConfigOptions(id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "model", current: "fixture-default" }),
          expect.objectContaining({ id: "thought_level", current: "high" }),
        ])
      );
      const resumedPid = JSON.parse(readFileSync(pidFile, "utf8")).child;
      await runtime.stop(id, true);
      expect(alive(resumedPid)).toBe(false);
      expect(alive(control.pid!)).toBe(true);
      expect(await runtime.isAlive(secondId)).toBe(true);
      await expectEcho(
        runtime,
        seen,
        secondId,
        "normal completion after other session cleanup"
      );
      // A missing or empty sidecar is reconstructed from the intact journal.
      const journalFile = path.join(stateRoot, secondId, "journal.id");
      const journalId = readFileSync(journalFile, "utf8").trim();
      await runtime.stop(secondId, false);
      for (const missing of [true, false]) {
        if (missing) rmSync(journalFile);
        else writeFileSync(journalFile, "");
        await runtime.launch(peerLaunch);
        expect(readFileSync(journalFile, "utf8").trim()).toBe(journalId);
        await runtime.stop(secondId, false);
      }
      const session = await native.runtime.launch({
        ...launchFor(nativeId, cwd),
        engine: "opencode",
        bins: { claudeBin: "", codexBin: null, opencodeBin: fakeAgent },
        env: {
          DISPATCH_ACP_ADAPTER_COMMAND: '["/definitely/invalid-adapter"]',
        },
      });
      expect(session.sessionId).toMatch(/^fake_opencode_/);
      await native.runtime.stop(nativeId, true);
      expect(readFileSync(path.join(cwd, "user-notes.txt"), "utf8")).toBe(
        "preserve user work\n"
      );
      expect(
        execFileSync("git", ["status", "--porcelain"], {
          cwd,
          encoding: "utf8",
        })
      ).toBe(before);
    } finally {
      try {
        await native.runtime.stop(nativeId, true);
      } finally {
        try {
          await runtime.stop(id, true);
        } finally {
          try {
            await runtime.stop(secondId, true);
          } finally {
            control.kill("SIGKILL");
            await controlExited;
          }
        }
      }
    }
  });

  it("defaults fresh Claude and Codex sessions to standard speed and honors explicit fast launches", async () => {
    const { runtime, seen } = runtimeWith(stateRoot, () => 0);
    const ids: string[] = [];
    try {
      for (const [engine, speedId] of [
        ["codex", "fast-mode"],
        ["claude", "fast"],
      ] as const) {
        const standardId = `agt_speed_std_${engine}`;
        ids.push(standardId);
        await runtime.launch({
          ...launchFor(standardId, cwd),
          engine,
          model: "other-model",
          env: { FAKE_ACP_INITIAL_SPEED: "on" },
        });
        // No pre-override "on" settings event should be journaled or forwarded.
        const initialSettings = seen.filter(
          (entry) =>
            entry.agentId === standardId && entry.event.type === "settings"
        );
        expect(initialSettings).toHaveLength(1);
        expect(
          initialSettings[0]!.event.type === "settings" &&
            initialSettings[0]!.event.settings
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: speedId,
              category: "speed",
              current: "off",
            }),
          ])
        );
        expect(runtime.getConfigOptions(standardId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: speedId,
              category: "speed",
              current: "off",
            }),
          ])
        );
        // Changing speed mid-session still works.
        const toggled = await runtime.setConfigOption(
          standardId,
          speedId,
          "on"
        );
        expect(toggled).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: speedId, current: "on" }),
          ])
        );

        const fastId = `agt_speed_fast_${engine}`;
        ids.push(fastId);
        const fastSession = await runtime.launch({
          ...launchFor(fastId, cwd),
          engine,
          model: "other-model",
          speed: "fast",
          env: { FAKE_ACP_INITIAL_SPEED: "off" },
        });
        expect(runtime.getConfigOptions(fastId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: speedId,
              category: "speed",
              current: "on",
            }),
          ])
        );
        // Resuming when the saved speed is unavailable on the active model
        // must tolerate the error rather than making the session unrecoverable.
        await runtime.stop(fastId, false);
        expect(
          await runtime.launch({
            ...launchFor(fastId, cwd),
            engine,
            model: "default-model",
            speed: "fast",
            resumeSessionId: fastSession.sessionId,
            env: { FAKE_ACP_INITIAL_SPEED: "off" },
          })
        ).toMatchObject({ sessionId: fastSession.sessionId, resumed: true });

        const unsupportedId = `agt_speed_unsupported_${engine}`;
        ids.push(unsupportedId);
        await expect(
          runtime.launch({
            ...launchFor(unsupportedId, cwd),
            engine,
            model: "default-model",
            speed: "fast",
            env: { FAKE_ACP_INITIAL_SPEED: "off" },
          })
        ).rejects.toThrow(`${engine} does not support speed "fast"`);
        // A failed startup must not emit pre-override settings that would mutate agents.speed.
        expect(
          seen.filter(
            (entry) =>
              entry.agentId === unsupportedId && entry.event.type === "settings"
          )
        ).toHaveLength(0);
      }
    } finally {
      for (const id of ids) await runtime.stop(id, true).catch(() => {});
    }
  });
});
