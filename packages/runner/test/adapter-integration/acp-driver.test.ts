import {
  normalizeUsage,
  normalizeSettings,
} from "../../src/session-events/normalize.js";
import {
  ownedEnvironment,
  killOwnedProcesses,
} from "../../src/workload/shared/process/owned-processes.js";
import { firstPromptContext } from "../../src/host/first-prompt.js";
import { chmod, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import recordedOptions from "../fixtures/antigravity/config-options.json" with { type: "json" };
import recordedUsage from "../fixtures/antigravity/usage.json" with { type: "json" };
import cancelAfterSteerTrace from "../fixtures/antigravity/steering/cancel-after-steer.json" with { type: "json" };
import doubleSteerTrace from "../fixtures/antigravity/steering/double-steer.json" with { type: "json" };
import lateAfterEndTrace from "../fixtures/antigravity/steering/late-after-end.json" with { type: "json" };
import raceEndOfTurnTrace from "../fixtures/antigravity/steering/race-end-of-turn.json" with { type: "json" };
import steerTrace from "../fixtures/antigravity/steering/steer.json" with { type: "json" };
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";

import { engineSpecFor, type EngineBins } from "../../src/host/engine-spec.js";
import {
  AcpDriver,
  type DriverEvent,
  type DriverLaunch,
  type SpawnFn,
  resolveExecutable,
  unstableSessionCapabilities,
} from "../../src/host/driver.js";
import { isPackageBinDir } from "../../src/host/package-bin-dir.js";
import { selfCommand } from "../../src/host/host-command.js";
import {
  replayAntigravity,
  type RecordedTrace,
} from "../helpers/antigravity-replay.js";
import { createFakeAcpAgent } from "../helpers/fake-acp-agent.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

/** The fake is spawned in-process, so skip the PATH lookup. */
const resolveBinary = async (bin: string) => bin;

const bins: EngineBins = {
  claudeBin: "/home/u/.local/bin/claude",
  codexBin: "/home/u/.local/bin/codex",
  antigravityBin: "/home/u/.local/bin/agy",
  opencodeBin: "/home/u/.opencode/bin/opencode",
};

function launch(
  overrides: Partial<DriverLaunch> = {},
  engine: Parameters<typeof engineSpecFor>[0] = "claude"
): DriverLaunch {
  return {
    agentId: "agt_1",
    cwd: "/tmp/w",
    engine: engineSpecFor(engine, bins),
    systemPromptAppend: engine === "claude" ? "Be brief." : null,
    mcp: {
      name: "dispatch",
      url: "http://127.0.0.1:1/mcp/agt_1",
      token: "tok",
    },
    sessionId: null,
    env: { PATH: "/usr/bin", HOME: "/home/u" },
    ...overrides,
  };
}

function driverWith(fake: ReturnType<typeof createFakeAcpAgent>) {
  const spawn = vi.fn<SpawnFn>(() => fake.child);
  return {
    spawn,
    driver: new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn,
      resolveBinary,
      logger,
    }),
  };
}

describe("AcpDriver", () => {
  it.each(["claude", "codex"] as const)(
    "reports %s work while idle and rejects wrong-session wires",
    async (provider) => {
      const fake = createFakeAcpAgent({ backgroundTasks: true });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((event) => events.push(event));
      const started = await driver.start(launch({}, provider));
      expect(driver.getSessionIdentity("agt_1")).toEqual({
        eventsVersion: 1,
        adapter: {
          name: "fake-acp-agent",
          version: "0.0.0",
          patched: true,
          tested: false,
        },
        engineProtocol: { name: "acp", version: 1 },
      });
      try {
        const notification = {
          sessionUpdate: "async_task_spawned",
          asyncTaskId: "task-1",
          name: "watch",
          taskType: provider === "claude" ? "monitor" : "shell",
          showInTranscript: false,
          canStop: provider !== "claude",
        };
        fake.wireUpdate("wrong-session", notification);
        fake.wireUpdate(started.sessionId, notification);
        fake.wireUpdate(started.sessionId, { ...notification, name: 7 });
        await vi.waitFor(() =>
          expect(driver.getBackgroundWork("agt_1").items).toHaveLength(1)
        );
        expect(driver.getBackgroundWork("agt_1")).toMatchObject({
          status: "supported",
          items: [{ id: "task-1", name: "watch", state: "running" }],
        });
        expect(events.some((e) => e.type === "turn")).toBe(false);
        expect(
          events.some((e) => (e as { type: string }).type === "background")
        ).toBe(false);
        fake.wireUpdate(started.sessionId, {
          sessionUpdate: "async_task_state_update",
          asyncTaskId: "task-1",
          state: "completed",
        });
        await vi.waitFor(() =>
          expect(driver.getBackgroundWork("agt_1").items).toHaveLength(0)
        );
        expect(
          fake.seen.initialize[0]?.clientCapabilities?._meta
        ).toMatchObject({
          jetbrains: {
            air: {
              version: 1,
              capabilities:
                provider === "claude"
                  ? ["asyncTasks", "sessionWriterGuard"]
                  : ["asyncTasks"],
            },
          },
        });
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it.each(["low", "medium", "high", "xhigh", "max"] as const)(
    "passes Claude %s effort to SDK options on new and resumed sessions",
    async (effort) => {
      for (const sessionId of [null, "saved-session"]) {
        const fake = createFakeAcpAgent();
        const { driver } = driverWith(fake);
        await driver.start(launch({ effort, sessionId, model: "opus" }));
        try {
          const request = sessionId
            ? fake.seen.resumeSession[0]
            : fake.seen.newSession[0];
          expect(request?._meta).toMatchObject({
            claudeCode: { options: { effort, model: "opus" } },
          });
        } finally {
          await driver.stop("agt_1");
        }
      }
    }
  );

  it("omits Claude effort SDK options when no launch effort is resolved", async () => {
    const fake = createFakeAcpAgent();
    const { driver } = driverWith(fake);
    await driver.start(launch({ effort: null }));
    try {
      expect(fake.seen.newSession[0]?._meta).not.toHaveProperty(
        "claudeCode.options.effort"
      );
    } finally {
      await driver.stop("agt_1");
    }
  });

  it.each([false, true])(
    "allows cold startup beyond 30s, bounded at 45s (timeout: %s)",
    async (timesOut) => {
      vi.useFakeTimers();
      let ready!: () => void;
      const entered = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const fake = createFakeAcpAgent({
        initialize: async () => {
          ready();
          await pending;
        },
      });
      const { driver } = driverWith(fake);
      const started = driver.start(launch({}, "codex"));
      const checked = timesOut
        ? expect(started).rejects.toThrow(
            /handshake within 45s \(no reply to initialize after 45\.0s\)/
          )
        : started;
      try {
        await entered;
        await vi.advanceTimersByTimeAsync(31_000);
        expect(fake.signals).toEqual([]);
        if (timesOut) await vi.advanceTimersByTimeAsync(14_000);
        else finish();
        await checked;
        expect(fake.signals.includes("SIGKILL")).toBe(timesOut);
      } finally {
        finish();
        vi.useRealTimers();
        await driver.stop("agt_1");
      }
    }
  );

  const sqliteExit =
    "Codex process has exited with code 1: Error: failed to initialize sqlite state runtime under /tmp/disposable: failed to initialize state runtime at /tmp/disposable";

  it.each([null, "existing-session"])(
    "retries initialize only, then opens exactly one session (%s)",
    async (sessionId) => {
      const bad = createFakeAcpAgent({
        initialize: async () => {
          throw new acp.RequestError(1001, sqliteExit);
        },
      });
      const good = createFakeAcpAgent();
      const spawn = vi
        .fn()
        .mockReturnValueOnce(bad.child)
        .mockReturnValue(good.child);
      const driver = new AcpDriver({
        ownership: { ownedEnvironment, killOwnedProcesses },
        spawn,
        resolveBinary,
        logger,
      });
      const request = launch({ sessionId }, "codex");
      await driver.start(request);
      try {
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(spawn.mock.calls[0]).toEqual(spawn.mock.calls[1]);
        expect(bad.seen.newSession).toEqual([]);
        expect(bad.seen.resumeSession).toEqual([]);
        expect(bad.seen.setMode).toEqual([]);
        expect(bad.seen.prompts).toEqual([]);
        expect(bad.signals).toContain("SIGKILL");
        expect(good.seen.newSession).toHaveLength(sessionId ? 0 : 1);
        expect(good.seen.resumeSession).toHaveLength(sessionId ? 1 : 0);
        if (sessionId)
          expect(good.seen.resumeSession[0]?.sessionId).toBe(sessionId);
        await driver.prompt("agt_1", "once");
        expect(good.seen.prompts).toEqual(["once"]);
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it.each([
    ["codex", "Codex process has exited with code 1: auth failure"],
    ["codex", sqliteExit.replace("code 1:", "code 2:")],
    ["codex", sqliteExit.replace("sqlite state", "other state")],
    ["claude", sqliteExit],
    ["opencode", sqliteExit],
  ] as const)(
    "does not retry unrelated initialization failure (%s, %s)",
    async (engine, message) => {
      const fake = createFakeAcpAgent({
        initialize: async () => {
          throw new acp.RequestError(1001, message);
        },
      });
      const { driver, spawn } = driverWith(fake);
      await expect(driver.start(launch({}, engine))).rejects.toThrow(message);
      expect(spawn).toHaveBeenCalledTimes(1);
    }
  );

  it("reports exhaustion and retains each original error", async () => {
    const fakes = Array.from({ length: 3 }, () =>
      createFakeAcpAgent({
        initialize: async () => {
          throw new acp.RequestError(1001, sqliteExit);
        },
      })
    );
    let index = 0;
    const spawn = vi.fn(() => fakes[index++]!.child);
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn,
      resolveBinary,
      logger,
    });
    const err = await driver
      .start(launch({}, "codex"))
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).message).toContain(
      "exhausted after 3 attempts"
    );
    expect((err as AggregateError).errors).toHaveLength(3);
    for (const failure of (err as AggregateError).errors) {
      expect(failure.message).toContain(sqliteExit);
      expect(failure.cause).toBeInstanceOf(Error);
    }
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(
      fakes.every(
        (fake) =>
          fake.seen.newSession.length === 0 && fake.signals.includes("SIGKILL")
      )
    ).toBe(true);
  });

  it("cancels pending backoff without another attempt", async () => {
    const fake = createFakeAcpAgent({
      initialize: async () => {
        throw new acp.RequestError(1001, sqliteExit);
      },
    });
    const localLogger = {
      ...logger,
      warn: vi.fn(() => {
        driver.killAll();
      }),
    };
    const spawn = vi.fn<SpawnFn>(() => fake.child);
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn,
      resolveBinary,
      logger: localLogger,
    });
    await expect(driver.start(launch({}, "codex"))).rejects.toThrow();
    expect(localLogger.warn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("never retries a signature occurring after initialization", async () => {
    const fake = createFakeAcpAgent({
      sessionError: new acp.RequestError(1001, sqliteExit),
    });
    const { driver, spawn } = driverWith(fake);
    await expect(driver.start(launch({}, "codex"))).rejects.toThrow(sqliteExit);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(fake.seen.newSession).toHaveLength(1);
  });

  it("shutdown fences a late initialize response before session creation", async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const fake = createFakeAcpAgent({
      initialize: async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    const { driver, spawn } = driverWith(fake);
    const started = driver.start(launch({}, "codex"));
    const rejected = expect(started).rejects.toThrow("cancelled");
    await ready;
    await driver.stop("agt_1");
    release();
    await rejected;
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(fake.seen.newSession).toEqual([]);
    expect(fake.seen.resumeSession).toEqual([]);
    expect(fake.seen.prompts).toEqual([]);
  });

  it("rejects competing starts while initialization is pending", async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const fake = createFakeAcpAgent({
      initialize: async () => {
        entered();
        await new Promise(() => {});
      },
    });
    const { driver, spawn } = driverWith(fake);
    const started = driver.start(launch({}, "codex"));
    const rejected = expect(started).rejects.toThrow("cancelled");
    await ready;
    await expect(driver.start(launch({}, "codex"))).rejects.toThrow(
      "already running"
    );
    driver.killAll();
    await rejected;
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "native images respect the negotiated capability (%s)",
    async (supportsImages) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "dispatch-acp-image-"));
      const file = path.join(dir, "image.png");
      const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64");
      await writeFile(file, bytes);
      const fake = createFakeAcpAgent({ supportsImages });
      const { driver } = driverWith(fake);
      try {
        await driver.start(launch({}, "opencode"));
        await driver.prompt(
          "agt_1",
          "Look at image.png",
          undefined,
          undefined,
          [{ path: file, mimeType: "image/png" }]
        );
        expect(fake.seen.promptBlocks[0]).toEqual([
          { type: "text", text: "Look at image.png" },
          ...(supportsImages
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: bytes.toString("base64"),
                },
              ]
            : []),
        ]);
      } finally {
        await driver.stop("agt_1");
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
  it.each(["claude", "codex", "opencode"] as const)(
    "%s retries launch context after a rejected first prompt, then consumes it on success",
    async (engine) => {
      let attempts = 0;
      const fake = createFakeAcpAgent({
        turn: async () => {
          if (++attempts === 1)
            throw new Error("adapter rejected first prompt");
          return "end_turn";
        },
      });
      const { driver } = driverWith(fake);
      const context = "Complete persona and briefing";
      await driver.start(launch({ firstPromptAppend: context }, engine));
      try {
        await expect(driver.prompt("agt_1", "Begin")).rejects.toThrow(
          "adapter rejected first prompt"
        );
        await driver.prompt("agt_1", "Retry");
        await driver.prompt("agt_1", "Follow up");
        expect(fake.seen.prompts).toEqual([
          `${context}Begin`,
          `${context}Retry`,
          "Follow up",
        ]);
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it.each(["claude", "codex", "opencode", "antigravity"] as const)(
    "%s: auth failures explain CLI login during startup and turns",
    async (engine) => {
      const command =
        engine === "claude"
          ? "claude auth login"
          : engine === "opencode"
            ? "opencode auth login"
            : engine === "antigravity"
              ? "agy acp --login"
              : "codex login";
      const startup = driverWith(
        createFakeAcpAgent({ sessionError: acp.RequestError.authRequired() })
      );
      await expect(startup.driver.start(launch({}, engine))).rejects.toThrow(
        command
      );
      const { driver } = driverWith(
        createFakeAcpAgent({
          turn: async () => {
            throw acp.RequestError.authRequired();
          },
        })
      );
      const events: DriverEvent[] = [];
      driver.onEvent((event) => events.push(event));
      await driver.start(launch({}, engine));
      try {
        await expect(driver.prompt("agt_1", "hello")).rejects.toThrow(command);
        expect(events.at(-1)).toMatchObject({
          type: "turn",
          state: "settled",
          errorKind: "authentication_required",
          error: expect.stringContaining("same OS account as the runner"),
        });
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it.each(["claude", "codex"] as const)(
    "%s: restricted mode is applied on resume and requests wait for a matching user choice",
    async (engine) => {
      let result: acp.RequestPermissionResponse | undefined;
      const fake = createFakeAcpAgent({
        turn: async (_text, _emit, ask) => {
          result = await ask({
            options: [
              { optionId: "deny", name: "Deny", kind: "reject_once" },
              { optionId: "allow", name: "Allow", kind: "allow_once" },
            ],
          });
          return "end_turn";
        },
      });
      const { driver } = driverWith(fake);
      await driver.start(
        launch(
          { sessionId: "existing", engine: engineSpecFor(engine, bins, false) },
          engine
        )
      );
      try {
        expect(fake.seen.setMode).toEqual([
          {
            sessionId: "existing",
            modeId: engine === "claude" ? "default" : "read-only",
          },
        ]);
        if (engine === "claude")
          expect(fake.seen.resumeSession[0]?._meta).toMatchObject({
            claudeCode: { options: { allowDangerouslySkipPermissions: false } },
          });
        const turn = driver.prompt("agt_1", "test");
        await vi.waitFor(() =>
          expect(driver.getPermissions("agt_1")).toHaveLength(1)
        );
        expect(result).toBeUndefined();
        const request = driver.getPermissions("agt_1")[0]!;
        expect(() =>
          driver.answerPermission("another-agent", request.id, "allow")
        ).toThrow(/no longer pending/);
        expect(() =>
          driver.answerPermission("agt_1", request.id, "unknown")
        ).toThrow(/did not offer/);
        driver.answerPermission("agt_1", request.id, "deny");
        await turn;
        expect(result).toEqual({
          outcome: { outcome: "selected", optionId: "deny" },
        });
        expect(driver.getPermissions("agt_1")).toEqual([]);
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it("cancels pending permission requests when a turn is interrupted", async () => {
    let result: acp.RequestPermissionResponse | undefined;
    const fake = createFakeAcpAgent({
      turn: async (_text, _emit, ask) => {
        result = await ask({
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        });
        return "cancelled";
      },
    });
    const { driver } = driverWith(fake);
    await driver.start(
      launch({ engine: engineSpecFor("claude", bins, false) })
    );
    try {
      const turn = driver.prompt("agt_1", "test");
      await vi.waitFor(() =>
        expect(driver.getPermissions("agt_1")).toHaveLength(1)
      );
      await driver.cancel("agt_1");
      await turn;
      expect(result).toEqual({ outcome: { outcome: "cancelled" } });
      expect(driver.getPermissions("agt_1")).toEqual([]);
    } finally {
      await driver.stop("agt_1");
    }
  });
  it.each([null, "existing-session"])(
    "preserves first-turn slash commands and defers guidance after launch/resume (%s)",
    async (sessionId) => {
      // No advertised commands: dispatch must also work before the adapter's
      // asynchronous command list arrives, and for adapter-specific commands.
      const fake = createFakeAcpAgent();
      const { driver } = driverWith(fake);
      const guidance = "Call rename_session once the topic is clear.";
      await driver.start(
        launch({ sessionId, firstPromptAppend: guidance }, "codex")
      );
      try {
        const commands = ["/review changes", " /compact ", "/plan", "/status"];
        for (const command of commands) await driver.prompt("agt_1", command);
        expect(fake.seen.prompts).toEqual(commands);
        await driver.prompt("agt_1", "Fix naming");
        await driver.prompt("agt_1", "Continue");
        expect(fake.seen.prompts.slice(commands.length)).toEqual([
          `${guidance}Fix naming`,
          "Continue",
        ]);
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it.each(["claude", "codex", "opencode"] as const)(
    "%s delivers the full persona with the first ordinary turn on launch and resume",
    async (engine) => {
      for (const sessionId of [null, "existing-session"]) {
        const fake = createFakeAcpAgent();
        const { driver } = driverWith(fake);
        const context = "Persona rule\n".repeat(1000) + "FINAL BRIEFING RULE";
        const delivery =
          engine === "claude"
            ? "system_prompt"
            : engine === "codex"
              ? "first_prompt"
              : "instructions_file";
        await driver.start(
          launch(
            {
              sessionId,
              firstPromptAppend: firstPromptContext(
                delivery,
                "FIXED GUIDANCE",
                context
              ),
            },
            engine
          )
        );
        try {
          expect(fake.seen.prompts).toEqual([]);
          await driver.prompt("agt_1", "/status");
          await driver.prompt("agt_1", "Begin now.");
          await driver.prompt("agt_1", "Follow up.");
          expect(fake.seen.prompts[0]).toBe("/status");
          expect(fake.seen.prompts[1]).toContain(context);
          expect(fake.seen.prompts[1]).toContain("Begin now.");
          expect(fake.seen.prompts[2]).toBe("Follow up.");
        } finally {
          await driver.stop("agt_1");
        }
      }
    }
  );

  it.each([null, "existing-session"])(
    "delivers Codex guidance once with real work after launch/resume (%s)",
    async (sessionId) => {
      const fake = createFakeAcpAgent();
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((event) => events.push(event));
      await driver.start(
        launch(
          {
            sessionId,
            firstPromptAppend: "Call rename_session once the topic is clear.",
          },
          "codex"
        )
      );
      expect(fake.seen.prompts).toEqual([]);
      await driver.prompt("agt_1", "Fix naming");
      await driver.prompt("agt_1", "Continue");
      expect(fake.seen.prompts[0]).toContain("rename_session");
      expect(fake.seen.prompts[0]).toContain("Fix naming");
      expect(fake.seen.prompts[1]).toBe("Continue");
      expect(
        events
          .filter((event) => event.type === "turn" && event.state === "started")
          .map((event) => ("text" in event ? event.text : null))
      ).toEqual(["Fix naming", "Continue"]);
      await driver.stop("agt_1");
    }
  );

  it("claude: spawns the adapter with its args and env, declares subagent transcripts, sends the persona in _meta", async () => {
    const fake = createFakeAcpAgent();
    const { spawn, driver } = driverWith(fake);
    const { sessionId } = await driver.start(launch());
    expect(sessionId).toBe("sess_1");
    // The adapter is a mode of this executable, not something on PATH.
    expect(spawn).toHaveBeenCalledWith(
      selfCommand("claude-acp")[0],
      [...selfCommand("claude-acp").slice(1), "--dangerously-skip-permissions"],
      expect.objectContaining({
        cwd: "/tmp/w",
        env: expect.objectContaining({
          CLAUDE_CODE_EXECUTABLE: "/home/u/.local/bin/claude",
          CLAUDE_CODE_ARTIFACT: "1",
          HOME: "/home/u",
          PATH: "/usr/bin",
        }),
      })
    );
    expect(fake.seen.initialize[0].clientCapabilities?._meta).toEqual({
      "subagent-transcript": true,
      jetbrains: {
        air: { version: 1, capabilities: ["asyncTasks", "sessionWriterGuard"] },
      },
    });
    const req = fake.seen.newSession[0];
    expect(req.cwd).toBe("/tmp/w");
    expect(req._meta).toEqual({ systemPrompt: { append: "Be brief." } });
    expect(req.mcpServers).toEqual([
      {
        type: "http",
        name: "dispatch",
        url: "http://127.0.0.1:1/mcp/agt_1",
        headers: [{ name: "Authorization", value: "Bearer tok" }],
      },
    ]);
    expect(fake.seen.setMode).toEqual([]);
    await driver.stop("agt_1");
  });

  it.each(["0", "false", ""])(
    "claude: an explicit inherited CLAUDE_CODE_ARTIFACT=%j survives the default",
    async (optOut) => {
      const fake = createFakeAcpAgent();
      const { spawn, driver } = driverWith(fake);
      await driver.start(
        launch({
          env: {
            PATH: "/usr/bin",
            HOME: "/home/u",
            CLAUDE_CODE_ARTIFACT: optOut,
          },
        })
      );
      expect(spawn).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          env: expect.objectContaining({ CLAUDE_CODE_ARTIFACT: optOut }),
        })
      );
      await driver.stop("agt_1");
    }
  );

  it("codex: the Claude-only CLAUDE_CODE_ARTIFACT default doesn't leak to other engines", async () => {
    const fake = createFakeAcpAgent();
    const { spawn, driver } = driverWith(fake);
    await driver.start(launch({}, "codex"));
    const [, , opts] = spawn.mock.calls[0]!;
    expect(opts.env.CLAUDE_CODE_ARTIFACT).toBeUndefined();
    await driver.stop("agt_1");
  });

  it("codex: no _meta persona, no subagent capability, full access by env", async () => {
    const fake = createFakeAcpAgent();
    const { spawn, driver } = driverWith(fake);
    await driver.start(launch({}, "codex"));
    expect(spawn).toHaveBeenCalledWith(
      selfCommand("codex-acp")[0],
      selfCommand("codex-acp").slice(1),
      expect.objectContaining({
        env: expect.objectContaining({
          INITIAL_AGENT_MODE: "agent-full-access",
          NO_BROWSER: "1",
          CODEX_PATH: "/home/u/.local/bin/codex",
        }),
      })
    );
    expect(fake.seen.initialize[0].clientCapabilities?._meta).toEqual({
      jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } },
    });
    expect(fake.seen.newSession[0]._meta).toBeUndefined();
    await driver.stop("agt_1");
  });

  it("keeps the commands the engine advertises", async () => {
    const fake = createFakeAcpAgent({
      commands: [
        { name: "review", description: "Review the branch", input: null },
        { name: "compact", description: "Compact", input: { hint: "focus" } },
      ],
    });
    const { driver } = driverWith(fake);
    await driver.start(launch({}, "codex"));
    await new Promise((r) => setTimeout(r, 10));
    expect(driver.getCommands("agt_1")?.map((c) => c.name)).toEqual([
      "review",
      "compact",
    ]);
    expect(driver.getCommands("agt_nope")).toBeNull();
    await driver.stop("agt_1");
  });

  it("reports the engine's config options when the session opens and when they change", async () => {
    const fake = createFakeAcpAgent({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "opus",
          options: [
            { value: "opus", name: "Opus" },
            { value: "sonnet", name: "Sonnet" },
          ],
        },
      ],
    });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    const configs = () =>
      events.filter(
        (e): e is Extract<DriverEvent, { type: "settings" }> =>
          e.type === "settings"
      );
    expect(configs()).toHaveLength(1);
    expect(configs()[0]?.settings[0]).toMatchObject({
      id: "model",
      current: "opus",
    });
    await driver.setConfigOption("agt_1", "model", "sonnet");
    expect(configs()).toHaveLength(2);
    expect(configs()[1]?.settings[0]).toMatchObject({ current: "sonnet" });
    await driver.stop("agt_1");
  });

  it("resumes over session/resume and sends the persona again for claude", async () => {
    const fake = createFakeAcpAgent();
    const { driver } = driverWith(fake);
    const { sessionId, resumed } = await driver.start(
      launch({ sessionId: "sess_prev" })
    );
    expect({ sessionId, resumed }).toEqual({
      sessionId: "sess_prev",
      resumed: true,
    });
    expect(fake.seen.newSession).toHaveLength(0);
    expect(fake.seen.resumeSession[0]).toMatchObject({
      sessionId: "sess_prev",
      cwd: "/tmp/w",
      _meta: { systemPrompt: { append: "Be brief." } },
    });
    await driver.stop("agt_1");
  });

  it("forwards updates and turn boundaries while a prompt runs", async () => {
    const fake = createFakeAcpAgent({
      turn: async (_p, emit) => {
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hi" },
        });
        return "end_turn";
      },
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    await driver.prompt("agt_1", "hello");
    expect(fake.seen.prompts).toEqual(["hello"]);
    expect(events.map((e) => e.type)).toEqual([
      "settings",
      "turn",
      "message_chunk",
      "turn",
    ]);
    expect(events[3]).toMatchObject({
      type: "turn",
      state: "settled",
      stopReason: "end_turn",
    });
    await driver.stop("agt_1");
  });

  it("stop closes the session and reaps the child", async () => {
    const fake = createFakeAcpAgent();
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    await driver.stop("agt_1");
    expect(fake.seen.closes).toBe(1);
    expect(driver.isRunning("agt_1")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "exit",
      agentId: "agt_1",
      expected: true,
    });
  });

  it("refuses to start twice for one agent", async () => {
    const fake = createFakeAcpAgent();
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    await driver.start(launch());
    await expect(driver.start(launch())).rejects.toThrow(/already running/);
    await driver.stop("agt_1");
  });

  it("a prompt rejected by the agent settles the turn with an error", async () => {
    const fake = createFakeAcpAgent({
      turn: async () => {
        throw new Error("no API key");
      },
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    await expect(driver.prompt("agt_1", "x")).rejects.toThrow(/no API key/);
    expect(events.at(-1)).toMatchObject({
      type: "turn",
      state: "settled",
      error: expect.stringContaining("no API key"),
    });
    await driver.stop("agt_1");
  });

  describe("structured account quota", () => {
    const at = "2099-03-09T12:00:00.000Z";
    const ref = { poolId: "plan", meterId: "weekly" };
    const status = {
      pools: [
        {
          poolId: "other",
          meters: [
            {
              meterId: "weekly",
              status: "exceeded",
              resetsAt: "2099-01-01T00:00:00Z",
            },
          ],
        },
        {
          poolId: "plan",
          meters: [
            {
              meterId: "hourly",
              status: "exceeded",
              resetsAt: "2099-02-01T00:00:00Z",
            },
            { meterId: "weekly", status: "exceeded", resetsAt: at },
          ],
        },
      ],
    };

    it.each(["absolute", "push", "read", "unmatched", "empty", "unavailable"])(
      "only trusts a rejected prompt's reset or its exact exceeded meter (%s)",
      async (source) => {
        const quotaStatus = vi.fn(async () => {
          if (source === "unavailable") throw new Error("offline");
          return source === "empty" ? { pools: [] } : status;
        });
        const fake = createFakeAcpAgent({
          quotaStatus,
          turn: async () => {
            if (source !== "read" && source !== "unavailable")
              fake.wireQuota(status);
            if (source === "empty") fake.wireQuota({ pools: [] });
            throw new acp.RequestError(-32003, "Limit reached", {
              ...ref,
              errorKind: "rate_limit",
              details: "PRIVATE",
              ...(source === "absolute" && {
                resetsAt: "2099-03-10T04:00:00-08:00",
              }),
              ...(source === "unmatched" && {
                meterId: "unknown",
                resetsAt: "tomorrow",
              }),
            });
          },
        });
        const { driver } = driverWith(fake);
        const events: DriverEvent[] = [];
        driver.onEvent((e) => events.push(e));
        await driver.start(launch({}, source === "push" ? "codex" : "claude"));
        try {
          await expect(driver.prompt("agt_1", "x")).rejects.toThrow(
            "Limit reached"
          );
          const result = events.at(-1);
          expect(result).toMatchObject({
            type: "turn",
            state: "settled",
            error: "Limit reached",
            errorKind: "quota_exhausted",
            engineErrorCode: "-32003",
            quotaRejectedAt: expect.any(String),
          });
          if (source === "unavailable")
            expect(result).not.toHaveProperty("quota");
          else
            expect(result).toHaveProperty(
              "quota.observedAt",
              expect.any(String)
            );
          expect(JSON.stringify(result)).not.toContain("PRIVATE");
          if (source === "absolute")
            expect(result).toHaveProperty(
              "resetsAt",
              "2099-03-10T12:00:00.000Z"
            );
          else if (source === "read" || source === "push")
            expect(result).toHaveProperty("resetsAt", at);
          else expect(result).not.toHaveProperty("resetsAt");
          expect(quotaStatus).toHaveBeenCalledTimes(
            source === "absolute" || source === "push" ? 0 : 1
          );
        } finally {
          await driver.stop("agt_1");
        }
      }
    );

    it("does not emit a sign-out when a second quota rejection has no new snapshot", async () => {
      const quotaStatus = vi.fn(async () => ({ pools: [] }));
      const fake = createFakeAcpAgent({
        quotaStatus,
        turn: async (text) => {
          if (text === "first")
            fake.wireQuota({
              pools: [
                {
                  poolId: "plan",
                  meters: [
                    { meterId: "hourly", window: "PT5H", usedPercent: 55 },
                    { meterId: "weekly", window: "P7D", usedPercent: 100 },
                  ],
                },
              ],
            });
          if (text === "sign-out") fake.wireQuota({ pools: [] });
          throw new acp.RequestError(-32003, "Limit reached", {
            ...ref,
            resetsAt: at,
          });
        },
      });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((e) => events.push(e));
      await driver.start(launch({}, "claude"));
      try {
        const reject = async (text: string) => {
          await expect(driver.prompt("agt_1", text)).rejects.toThrow(
            "Limit reached"
          );
          const event = events.at(-1);
          expect(event).toMatchObject({
            type: "turn",
            state: "settled",
            errorKind: "quota_exhausted",
            resetsAt: at,
          });
          return event;
        };
        expect(await reject("first")).toMatchObject({
          quota: {
            windows: [
              { kind: "five_hour", usedPercent: 55 },
              { kind: "weekly", usedPercent: 100 },
            ],
          },
        });
        const retry = await reject("retry");
        expect(retry).not.toHaveProperty("quota");
        expect(retry).toHaveProperty("quotaRejectedAt", expect.any(String));
        expect(await reject("sign-out")).toMatchObject({
          quota: { windows: [] },
        });
        expect(quotaStatus).not.toHaveBeenCalled();
      } finally {
        await driver.stop("agt_1");
      }
    });

    it("forwards a late quota observation and sign-out without opening another turn", async () => {
      const fake = createFakeAcpAgent({
        quotaStatus: async () => ({ pools: [] }),
        turn: async () => "end_turn",
      });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((e) => events.push(e));
      await driver.start(launch({}, "claude"));
      try {
        await driver.prompt("agt_1", "brief");
        const settled = events.length;
        fake.wireQuota({
          pools: [
            {
              poolId: "plan",
              meters: [
                {
                  meterId: "seven_day",
                  window: "P7D",
                  usedPercent: 20,
                  resetsAt: at,
                },
              ],
            },
          ],
        });
        fake.wireQuota({ pools: [] });
        await vi.waitFor(() =>
          expect(events.slice(settled)).toMatchObject([
            {
              type: "session_info",
              quota: {
                engine: "claude",
                windows: [{ kind: "weekly", usedPercent: 20, resetsAt: at }],
              },
            },
            { type: "session_info", quota: { engine: "claude", windows: [] } },
          ])
        );
      } finally {
        await driver.stop("agt_1");
      }
    });

    it("refreshes once on a pushed snapshot without blocking or reusing it on later turns", async () => {
      const quotaStatus = vi.fn(async () => ({ pools: [] }));
      const fake = createFakeAcpAgent({
        quotaStatus,
        turn: async (text) => {
          if (text === "first") {
            fake.wireQuota(status);
            fake.wireQuota(status);
          }
          if (text === "second") fake.wireQuota({ pools: "bad" });
          if (text === "third")
            throw new acp.RequestError(-32003, "Blocked", ref);
          if (text === "fourth")
            throw acp.RequestError.internalError(
              { errorKind: "rate_limit" },
              "Throttled"
            );
          return "end_turn";
        },
      });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((e) => events.push(e));
      await driver.start(launch({}, "codex"));
      try {
        await driver.prompt("agt_1", "first");
        expect(events.at(-1)).toMatchObject({
          stopReason: "end_turn",
          quota: { engine: "codex", observedAt: expect.any(String) },
        });
        await driver.prompt("agt_1", "second");
        expect(events.at(-1)).not.toHaveProperty("quota");
        await expect(driver.prompt("agt_1", "third")).rejects.toThrow(
          "Blocked"
        );
        expect(events.at(-1)).not.toHaveProperty("resetsAt");
        await expect(driver.prompt("agt_1", "fourth")).rejects.toThrow(
          "Throttled"
        );
        expect(events.at(-1)).toMatchObject({ errorKind: "rate_limited" });
        expect(events.at(-1)).not.toHaveProperty("quota");
        expect(quotaStatus).toHaveBeenCalledTimes(1);
      } finally {
        await driver.stop("agt_1");
      }
    });
  });

  it("a turn the adapter failed with an errorKind carries it apart from the message", async () => {
    const fake = createFakeAcpAgent({
      turn: async () => {
        throw acp.RequestError.internalError(
          { errorKind: "server_error" },
          "API Error: 500 Internal server error."
        );
      },
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    await expect(driver.prompt("agt_1", "x")).rejects.toThrow(/API Error: 500/);
    expect(events.at(-1)).toEqual({
      type: "turn",
      agentId: "agt_1",
      state: "settled",
      error: "API Error: 500 Internal server error.",
      errorKind: "server_error",
      engineErrorCode: "server_error",
    });
    await driver.stop("agt_1");
  });

  it("prompting an agent that is not running throws", async () => {
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => createFakeAcpAgent().child,
      resolveBinary,
      logger,
    });
    await expect(driver.prompt("agt_nope", "x")).rejects.toThrow(/not running/);
  });

  it("fails the start, not the process, when the binary cannot be spawned", async () => {
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      resolveBinary,
      logger,
    });
    await expect(
      driver.start(
        launch({
          engine: {
            ...engineSpecFor("claude", bins),
            bin: "definitely-not-a-real-binary-xyz",
          },
        })
      )
    ).rejects.toThrow(
      /Agent connection failed: the agent could not be spawned/
    );
    expect(driver.isRunning("agt_1")).toBe(false);
  });

  it("names the missing binary before spawning", async () => {
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      logger,
      resolveBinary: (bin, env) => resolveExecutable(bin, env, isPackageBinDir),
    });
    await expect(
      driver.start(
        launch({
          engine: {
            ...engineSpecFor("claude", bins),
            bin: "definitely-not-a-real-binary-xyz",
          },
        })
      )
    ).rejects.toThrow(
      /definitely-not-a-real-binary-xyz was not found on PATH \([^)]+\); configure PATH in the login shell profile/
    );
  });

  it.each([
    ["claude", "thread_active_writer"],
    ["codex", "thread_active_writer"],
    ["codex", "model_provider_mismatch"],
    ["codex", "model_provider_not_configured"],
    ["codex", "model_provider_policy_conflict"],
  ] as const)(
    "keeps %s history on a %s resume refusal",
    async (engine, reason) => {
      const fake = createFakeAcpAgent({
        resumeError: new acp.RequestError(-32602, "Session unavailable", {
          reason,
        }),
      });
      const { driver } = driverWith(fake);
      await expect(
        driver.start(launch({ sessionId: "saved" }, engine))
      ).rejects.toThrow("Session unavailable");
      expect(fake.seen.newSession).toHaveLength(0);
    }
  );

  it("falls back to a new session when the stored one cannot be resumed", async () => {
    const fake = createFakeAcpAgent({ resumeFails: true });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const result = await driver.start({ ...launch(), sessionId: "sess_gone" });
    expect(result).toEqual({ sessionId: "sess_1", resumed: false });
    expect(fake.seen.resumeSession).toHaveLength(1);
    expect(fake.seen.newSession).toHaveLength(1);
    await driver.stop("agt_1");
  });

  it.each([null, "existing"])(
    "enforces Antigravity default mode and HTTP MCP on session %s",
    async (sessionId) => {
      const fake = createFakeAcpAgent({
        configOptions: recordedOptions.map((o) =>
          o.category === "mode"
            ? { ...o, id: "execution", currentValue: "auto" }
            : o
        ) as acp.SessionConfigOption[],
      });
      const { driver } = driverWith(fake);
      await driver.start(
        launch(
          {
            sessionId,
            engine: engineSpecFor("antigravity", bins, false),
          },
          "antigravity"
        )
      );
      try {
        expect(fake.seen.setMode).toEqual([]);
        expect(fake.seen.setConfig).toContainEqual(
          expect.objectContaining({ configId: "execution", value: "default" })
        );
        const request = sessionId
          ? fake.seen.resumeSession[0]
          : fake.seen.newSession[0];
        expect(request?.mcpServers).toEqual([
          {
            type: "http",
            name: "dispatch",
            url: "http://127.0.0.1:1/mcp/agt_1",
            headers: [{ name: "Authorization", value: "Bearer tok" }],
          },
        ]);
      } finally {
        await driver.stop("agt_1");
      }
    }
  );
  it("rejects restricted Antigravity launches without default mode", async () => {
    const { driver } = driverWith(createFakeAcpAgent());
    await expect(
      driver.start(
        launch(
          {
            engine: engineSpecFor("antigravity", bins, false),
          },
          "antigravity"
        )
      )
    ).rejects.toThrow("required default permission mode");
  });
  it("settles Antigravity cancellation once and records subsequent per-turn usage", async () => {
    let turns = 0;
    const fake = createFakeAcpAgent({
      turn: async (_text, _emit, _ask, signal) => {
        if (turns++ === 0) {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
          return "cancelled";
        }
        return { stopReason: "end_turn", usage: recordedUsage[turns - 2]! };
      },
    });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch({}, "antigravity"));
    try {
      const turn = driver.prompt("agt_1", "wait");
      await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
      await driver.cancel("agt_1");
      await turn;
      await driver.prompt("agt_1", "one");
      await driver.prompt("agt_1", "two");
      expect(
        events.filter((e) => e.type === "turn" && e.state === "settled")
      ).toMatchObject([
        { stopReason: "cancelled" },
        ...recordedUsage.map((usage) => ({ stopReason: "end_turn", usage })),
      ]);
    } finally {
      await driver.stop("agt_1");
    }
  });
  it.each(["antigravity", "opencode"] as const)(
    "preserves %s context when resume fails",
    async (engine) => {
      const fake = createFakeAcpAgent({ resumeFails: true });
      const driver = new AcpDriver({
        ownership: { ownedEnvironment, killOwnedProcesses },
        spawn: () => fake.child,
        resolveBinary,
        logger,
      });
      await expect(
        driver.start({ ...launch({}, engine), sessionId: "sess_gone" })
      ).rejects.toThrow(/could not resume the saved session/);
      expect(fake.seen.resumeSession).toHaveLength(1);
      expect(fake.seen.newSession).toHaveLength(0);
    }
  );

  it("fails OpenCode startup when it cannot verify the requested model", async () => {
    const fake = createFakeAcpAgent();
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await expect(
      driver.start({ ...launch({}, "opencode"), model: "provider/pinned" })
    ).rejects.toThrow(/OpenCode could not apply model "provider\/pinned"/);
    expect(events).toEqual([]);
  });

  it("publishes the applied OpenCode model as the first config", async () => {
    const fake = createFakeAcpAgent({
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          name: "Model",
          currentValue: "provider/default",
          options: [{ value: "provider/pinned", name: "Pinned" }],
        },
      ],
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start({
      ...launch({}, "opencode"),
      model: "provider/pinned",
    });
    try {
      expect(fake.seen.setConfig).toMatchObject([
        { configId: "model", value: "provider/pinned" },
      ]);
      expect(events).toMatchObject([
        {
          type: "settings",
          settings: [{ id: "model", current: "provider/pinned" }],
        },
      ]);
    } finally {
      await driver.stop("agt_1");
    }
  });

  it("reports an unexpected child death as a crash", async () => {
    const fake = createFakeAcpAgent();
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    fake.child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 0));
    expect(events.at(-1)).toMatchObject({ type: "exit", expected: false });
    expect(driver.isRunning("agt_1")).toBe(false);
  });

  it("cancels a permission request that offers no allow option", async () => {
    const fake = createFakeAcpAgent({
      turn: async (_p, _emit, ask) => {
        const answer = await ask({
          options: [{ optionId: "no", name: "Reject", kind: "reject_once" }],
        });
        return answer.outcome.outcome === "cancelled"
          ? "cancelled"
          : "end_turn";
      },
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.start(launch());
    await driver.prompt("agt_1", "x");
    expect(events.at(-1)).toMatchObject({
      state: "settled",
      stopReason: "cancelled",
    });
    await driver.stop("agt_1");
  });
});

describe("ACP steering", () => {
  it("journals accepted input before a racing turn settlement, without cancellation", async () => {
    let endTurn!: () => void;
    let acceptSteer!: () => void;
    const turnGate = new Promise<void>((r) => {
      endTurn = r;
    });
    const steerGate = new Promise<void>((r) => {
      acceptSteer = r;
    });
    const fake = createFakeAcpAgent({
      turn: async () => {
        await turnGate;
        return "end_turn";
      },
      steer: async () => {
        await steerGate;
        return { outcome: "injected" };
      },
    });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch());
    try {
      expect(driver.supportsSteering("agt_1")).toBe(true);
      const turn = driver.prompt("agt_1", "work");
      await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
      const source = {
        source: "chat" as const,
        chatMessageId: "message-2",
        answerIn: "finding-1",
      };
      const steering = driver.steer("agt_1", "correction", source);
      await vi.waitFor(() => expect(fake.seen.steers).toHaveLength(1));
      expect(fake.seen.steers[0]).toMatchObject({
        _meta: { steering: { idleBehavior: "promptRequired" } },
      });
      endTurn();
      await new Promise((r) => setTimeout(r, 10));
      expect(
        events.some((e) => e.type === "turn" && e.state === "settled")
      ).toBe(false);
      acceptSteer();
      expect(await steering).toBe("injected");
      await turn;
      expect(
        events.filter((e) => e.type === "turn" || e.type === "steered")
      ).toEqual([
        expect.objectContaining({
          origin: "prompt",
          type: "turn",
          state: "started",
        }),
        { type: "steered", agentId: "agt_1", text: "correction", source },
        expect.objectContaining({
          type: "turn",
          state: "settled",
          stopReason: "end_turn",
        }),
      ]);
      expect(fake.seen.cancels).toBe(0);
      expect(await driver.steer("agt_1", "too late")).toBe("promptRequired");
      expect(fake.seen.steers).toHaveLength(1);
    } finally {
      endTurn();
      acceptSteer();
      await driver.stop("agt_1");
    }
  });

  it("preserves an outstanding permission request when guidance arrives", async () => {
    const fake = createFakeAcpAgent({
      steer: async () => ({ outcome: "injected" }),
      turn: async (_text, _emit, ask) => {
        await ask({
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        });
        return "end_turn";
      },
    });
    const { driver } = driverWith(fake);
    await driver.start(
      launch({ engine: engineSpecFor("claude", bins, false) })
    );
    try {
      const turn = driver.prompt("agt_1", "work");
      await vi.waitFor(() =>
        expect(driver.getPermissions("agt_1")).toHaveLength(1)
      );
      const permission = driver.getPermissions("agt_1")[0]!;
      await driver.steer("agt_1", "use the smaller change");
      expect(driver.getPermissions("agt_1")[0]!.id).toBe(permission.id);
      expect(fake.seen.cancels).toBe(0);
      driver.answerPermission("agt_1", permission.id, "allow");
      await turn;
    } finally {
      await driver.stop("agt_1");
    }
  });
});

describe("steering pickup receipts", () => {
  it.each([false, true])(
    "correlates receipt before acceptance=%s and ignores duplicates or wrong sessions",
    async (early) => {
      let finish!: () => void;
      const gate = new Promise<void>((r) => {
        finish = r;
      });
      const fake = createFakeAcpAgent({
        pickupReceipts: true,
        turn: async () => {
          await gate;
          return "end_turn";
        },
        steer: async (params) => {
          if (early)
            await fake.emit(String(params.sessionId), {
              sessionUpdate: "session_info_update",
              _meta: {
                "dispatch/steering": {
                  pickedUp: (params._meta as Record<string, { id: string }>)[
                    "dispatch/steering"
                  ].id,
                },
              },
            });
          return { outcome: "injected" };
        },
      });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((event) => events.push(event));
      await driver.start(launch());
      const turn = driver.prompt("agt_1", "work");
      try {
        await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
        const source = { source: "chat" as const, chatMessageId: "post-2" };
        await driver.steer("agt_1", "same text", source);
        const accepted = events.find((e) => e.type === "steered") as Extract<
          DriverEvent,
          { type: "steered" }
        >;
        expect(accepted.receiptId).toMatch(/^[0-9a-f-]{36}$/);
        const update: acp.SessionUpdate = {
          sessionUpdate: "session_info_update",
          _meta: { "dispatch/steering": { pickedUp: accepted.receiptId! } },
        };
        if (!early) {
          await fake.emit("wrong-session", update);
          await new Promise((r) => setTimeout(r, 10));
          expect(
            events.filter((e) => e.type === "steering_picked_up")
          ).toHaveLength(0);
          await fake.emit("sess_1", update);
        }
        await vi.waitFor(() =>
          expect(
            events.filter((e) => e.type === "steering_picked_up")
          ).toHaveLength(1)
        );
        await fake.emit("sess_1", update);
        await driver.steer("agt_1", "same text", {
          source: "chat",
          chatMessageId: "post-3",
        });
        const acceptedEvents = events.filter((e) => e.type === "steered");
        expect(acceptedEvents[1].receiptId).not.toBe(accepted.receiptId);
        expect(
          events
            .filter(
              (e) => e.type === "steered" || e.type === "steering_picked_up"
            )
            .slice(0, 2)
        ).toMatchObject([
          { type: "steered", receiptId: accepted.receiptId },
          {
            type: "steering_picked_up",
            receiptId: accepted.receiptId,
            source,
            at: expect.any(String),
          },
        ]);
        finish();
        await turn;
        await fake.emit("sess_1", {
          sessionUpdate: "session_info_update",
          _meta: {
            "dispatch/steering": { pickedUp: acceptedEvents[1].receiptId! },
          },
        });
        await new Promise((r) => setTimeout(r, 10));
        expect(
          events.filter((e) => e.type === "steering_picked_up")
        ).toHaveLength(early ? 2 : 1);
      } finally {
        finish();
        await driver.stop("agt_1");
      }
    }
  );
});

describe("normal prompt receipts", () => {
  it("confirms only the matching echo, and excludes raw commands", async () => {
    let finish!: () => void;
    let gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const fake = createFakeAcpAgent({
      promptReceipts: true,
      turn: async () => {
        await gate;
        return "end_turn";
      },
    });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch());
    const source = { source: "chat" as const, chatMessageId: "initial-post" };
    const turn = driver.prompt("agt_1", "start work", undefined, source);
    try {
      await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
      const delivered = events.find(
        (e) => e.type === "prompt_delivered"
      ) as Extract<DriverEvent, { type: "prompt_delivered" }>;
      expect(delivered).toMatchObject({ source, at: expect.any(String) });
      expect(fake.seen.promptRequests[0]._meta).toEqual({
        "dispatch/steering": { id: delivered.receiptId },
      });
      expect(events.some((e) => e.type === "steering_picked_up")).toBe(false);
      const update: acp.SessionUpdate = {
        sessionUpdate: "session_info_update",
        _meta: { "dispatch/steering": { pickedUp: delivered.receiptId } },
      };
      await fake.emit("wrong-session", update);
      await fake.emit("sess_1", update);
      await fake.emit("sess_1", update);
      await vi.waitFor(() =>
        expect(
          events.filter((e) => e.type === "steering_picked_up")
        ).toHaveLength(1)
      );
      finish();
      await turn;
      gate = Promise.resolve();
      await driver.prompt("agt_1", "/compact", undefined, source);
      expect(fake.seen.promptRequests[1]._meta).toBeUndefined();
      expect(events.filter((e) => e.type === "prompt_delivered")).toHaveLength(
        1
      );
    } finally {
      finish();
      await driver.stop("agt_1");
    }
  });
});

describe("Antigravity steering by prompt", () => {
  const chunks = (events: DriverEvent[]) =>
    events.filter((e) => e.type === "message_chunk" && e.stream === "assistant")
      .length;
  const lifecycle = (events: DriverEvent[]) =>
    events.filter((e) =>
      ["turn", "steered", "steering_picked_up", "prompt_delivered"].includes(
        e.type
      )
    );
  const chat = (n: number) => ({
    source: "chat" as const,
    chatMessageId: `message-${n}`,
    userMessage: true,
    conversation: { streamId: "agt_1", threadId: "thread-1" },
  });

  it("advertises no steering or receipt extension, yet steers", async () => {
    // Recorded from agy 1.5.21: neither `steering` nor `dispatch/steering`.
    expect(steerTrace.initialize).toEqual({
      agentCapabilities: expect.objectContaining({
        _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
      }),
      _meta: null,
    });
    const fake = createFakeAcpAgent();
    const { driver } = driverWith(fake);
    await driver.start(launch({}, "antigravity"));
    try {
      expect(driver.supportsSteering("agt_1")).toBe(true);
      // Nothing to steer: the runtime starts an ordinary turn instead.
      expect(await driver.steer("agt_1", "idle")).toBe("promptRequired");
      expect(fake.seen.prompts).toEqual([]);
    } finally {
      await driver.stop("agt_1");
    }
  });

  it.each([
    ["steer", steerTrace],
    ["race-end-of-turn", raceEndOfTurnTrace],
    ["double-steer", doubleSteerTrace],
  ] as const)(
    "replays %s: each follow-up joins the turn once, without a pickup claim",
    async (_name, trace) => {
      const replay = replayAntigravity(trace as RecordedTrace);
      const fake = createFakeAcpAgent({ turn: replay.turn });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((event) => events.push(event));
      await driver.start(launch({}, "antigravity"));
      try {
        const [first, ...followUps] = replay.prompts;
        const turn = driver.prompt("agt_1", first!, undefined, chat(1));
        // As recorded: each follow-up went out once the turn was streaming.
        await vi.waitFor(() => expect(chunks(events)).toBeGreaterThan(0));
        const outcomes = [];
        for (const [i, text] of followUps.entries())
          outcomes.push(await driver.steer("agt_1", text, chat(i + 2)));
        expect(outcomes).toEqual(followUps.map(() => "injected"));
        await turn;

        // Sent once each, as plain prompts: no Dispatch receipt metadata.
        expect(fake.seen.prompts).toEqual(replay.prompts);
        for (const request of fake.seen.promptRequests.slice(1)) {
          expect(request._meta).toBeUndefined();
          expect(request.prompt).toHaveLength(1);
        }
        const final = replay.results.at(-1)!;
        expect(lifecycle(events)).toEqual([
          expect.objectContaining({
            origin: "prompt",
            type: "turn",
            state: "started",
            text: first,
            source: chat(1),
          }),
          ...followUps.map((text, i) => ({
            type: "steered",
            agentId: "agt_1",
            text,
            source: chat(i + 2),
          })),
          {
            type: "turn",
            agentId: "agt_1",
            state: "settled",
            stopReason: final.stopReason,
            usage: normalizeUsage(final.usage),
          },
        ]);
        // The whole recorded reply streamed inside the one turn.
        const settledAt = events.findIndex(
          (e) => e.type === "turn" && e.state === "settled"
        );
        expect(
          events.slice(settledAt).some((e) => e.type === "message_chunk")
        ).toBe(false);
        expect(await driver.steer("agt_1", "after")).toBe("promptRequired");
        expect(fake.seen.prompts).toHaveLength(replay.prompts.length);
      } finally {
        await driver.stop("agt_1");
      }
    }
  );

  it("replays a follow-up that arrives after the turn ended as a new turn", async () => {
    const replay = replayAntigravity(lateAfterEndTrace as RecordedTrace);
    const fake = createFakeAcpAgent({ turn: replay.turn });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch({}, "antigravity"));
    try {
      const [first, second] = replay.prompts;
      await driver.prompt("agt_1", first!);
      // Declined before anything is sent; the runtime requeues it.
      expect(await driver.steer("agt_1", second!, chat(2))).toBe(
        "promptRequired"
      );
      expect(fake.seen.prompts).toEqual([first]);
      await driver.prompt("agt_1", second!, undefined, chat(2));
      expect(fake.seen.prompts).toEqual(replay.prompts);
      expect(lifecycle(events)).toMatchObject([
        { state: "started", text: first },
        { state: "settled", usage: replay.results[0]!.usage },
        { state: "started", text: second, source: chat(2) },
        { state: "settled", usage: replay.results[1]!.usage },
      ]);
    } finally {
      await driver.stop("agt_1");
    }
  });

  it("replays a cancel after steering: the turn settles cancelled once", async () => {
    const replay = replayAntigravity(cancelAfterSteerTrace as RecordedTrace);
    const fake = createFakeAcpAgent({ turn: replay.turn });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch({}, "antigravity"));
    try {
      const [first, followUp, after] = replay.prompts;
      const turn = driver.prompt("agt_1", first!);
      await vi.waitFor(() => expect(chunks(events)).toBeGreaterThan(0));
      expect(await driver.steer("agt_1", followUp!, chat(2))).toBe("injected");
      await driver.cancel("agt_1");
      // Stop refuses new steering while the cancel winds the turn down.
      expect(await driver.steer("agt_1", "late")).toBe("promptRequired");
      await turn;
      await driver.prompt("agt_1", after!);
      expect(fake.seen.prompts).toEqual(replay.prompts);
      expect(fake.seen.cancels).toBe(1);
      expect(lifecycle(events)).toMatchObject([
        { state: "started", text: first },
        { type: "steered", text: followUp },
        {
          state: "settled",
          stopReason: "cancelled",
          usage: replay.results[1]!.usage,
        },
        { state: "started", text: after },
        { state: "settled", stopReason: "end_turn" },
      ]);
    } finally {
      await driver.stop("agt_1");
    }
  });

  it("queues a follow-up the engine refuses, and the turn settles as its own", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const fake = createFakeAcpAgent({
      turn: async (text) => {
        if (text === "refused") throw new Error("a turn is already running");
        await gate;
        return { stopReason: "end_turn", usage: recordedUsage[0]! };
      },
    });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch({}, "antigravity"));
    try {
      const turn = driver.prompt("agt_1", "work");
      await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
      expect(await driver.steer("agt_1", "refused", chat(2))).toBe(
        "promptRequired"
      );
      finish();
      await turn;
      expect(lifecycle(events)).toEqual([
        expect.objectContaining({ state: "started" }),
        {
          type: "turn",
          agentId: "agt_1",
          state: "settled",
          stopReason: "end_turn",
          usage: recordedUsage[0],
        },
      ]);
    } finally {
      finish();
      await driver.stop("agt_1");
    }
  });

  it.each([true, false])(
    "follows a follow-up past an in-flight request that fails (follow-up answers=%s)",
    async (answers) => {
      let failFirst!: () => void;
      let endFollowUp!: () => void;
      const first = new Promise<void>((r) => (failFirst = r));
      const followUp = new Promise<void>((r) => (endFollowUp = r));
      const fake = createFakeAcpAgent({
        turn: async (text) => {
          if (text === "work") {
            await first;
            throw new Error("boom");
          }
          await followUp;
          if (!answers) throw new Error("also failed");
          return { stopReason: "end_turn", usage: recordedUsage[1]! };
        },
      });
      const { driver } = driverWith(fake);
      const events: DriverEvent[] = [];
      driver.onEvent((event) => events.push(event));
      await driver.start(launch({}, "antigravity"));
      try {
        const turn = driver.prompt("agt_1", "work");
        turn.catch(() => {});
        await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
        const steering = driver.steer("agt_1", "follow-up", chat(2));
        steering.catch(() => {});
        await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(2));
        failFirst();
        await new Promise((r) => setTimeout(r, 20));
        // The turn stays open on the follow-up's request; nothing claimed yet.
        expect(lifecycle(events)).toHaveLength(1);
        endFollowUp();
        if (answers) {
          expect(await steering).toBe("injected");
          await turn;
          expect(lifecycle(events)).toEqual([
            expect.objectContaining({ state: "started" }),
            {
              type: "steered",
              agentId: "agt_1",
              text: "follow-up",
              source: chat(2),
            },
            {
              type: "turn",
              agentId: "agt_1",
              state: "settled",
              stopReason: "end_turn",
              usage: recordedUsage[1],
            },
          ]);
        } else {
          // It may have reached the engine: failed, never declined for resend.
          await expect(steering).rejects.toThrow(/also failed/);
          await expect(turn).rejects.toThrow(/also failed/);
          expect(lifecycle(events)).toMatchObject([
            { state: "started" },
            { state: "settled", error: expect.stringMatching(/also failed/) },
          ]);
        }
        expect(fake.seen.prompts).toEqual(["work", "follow-up"]);
        expect(await driver.steer("agt_1", "after")).toBe("promptRequired");
      } finally {
        failFirst();
        endFollowUp();
        await driver.stop("agt_1");
      }
    }
  );

  it("fails a follow-up the engine dies before taking, and never resends it", async () => {
    const fake = createFakeAcpAgent({
      // A hung engine: neither request is ever answered.
      turn: () => new Promise(() => {}),
    });
    const { driver } = driverWith(fake);
    const events: DriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.start(launch({}, "antigravity"));
    const turn = driver.prompt("agt_1", "work");
    turn.catch(() => {});
    await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
    const steering = driver.steer("agt_1", "follow-up", chat(2));
    await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(2));
    fake.child.kill("SIGKILL");
    await expect(steering).rejects.toThrow(/exited/);
    await expect(turn).rejects.toThrow(/exited/);
    expect(fake.seen.prompts).toEqual(["work", "follow-up"]);
    expect(events.some((e) => e.type === "steered")).toBe(false);
  });
});

describe("unstableSessionCapabilities", () => {
  it("advertises notices and compaction", () => {
    expect(unstableSessionCapabilities()).toEqual({
      notices: {},
      compaction: {},
    });
  });
});

describe("self-started turns", () => {
  const text = (t: string): acp.SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: t },
  });
  const usage = (origin?: string): acp.SessionUpdate => ({
    sessionUpdate: "usage_update",
    used: 10,
    size: 100,
    ...(origin ? { _meta: { "_claude/origin": { kind: origin } } } : {}),
  });
  const marker = (
    state: "started" | "completed",
    turnId: string,
    status?: string
  ): acp.SessionUpdate => ({
    sessionUpdate: "session_info_update",
    _meta: {
      "dispatch/turn": { state, turnId, ...(status ? { status } : {}) },
    },
  });
  /** Turn boundaries and update kinds, in order. */
  const shape = (events: DriverEvent[]) =>
    events.flatMap((e) =>
      e.type === "turn"
        ? [
            `turn:${e.state}${e.state === "started" ? `:${e.origin === "engine" ? "engine" : e.source && typeof e.source === "object" && !Array.isArray(e.source) && "source" in e.source ? (e.source.source ?? "-") : "-"}` : `:${e.stopReason ?? e.error}`}`,
          ]
        : !["settings", "commands"].includes(e.type)
          ? [e.type]
          : []
    );

  async function claude(
    opts: Parameters<typeof createFakeAcpAgent>[0] = {},
    quiet = 200
  ) {
    const fake = createFakeAcpAgent({
      turn: async (_p, emit) => {
        await emit({
          sessionUpdate: "tool_call",
          toolCallId: "bg_1",
          title: "sleep 45",
          status: "completed",
        });
        await emit(text("STARTED"));
        await emit(usage("human"));
        return "end_turn";
      },
      ...opts,
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
      selfTurnQuietMs: { quiet, cancelled: 50 },
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    const { sessionId } = await driver.start(launch());
    return {
      fake,
      driver,
      events,
      emit: (u: acp.SessionUpdate) => fake.emit(sessionId, u),
    };
  }

  it("claude: work after a prompt settles is its own turn, closed by the tagged usage", async () => {
    const { driver, events, emit } = await claude();
    await driver.prompt("agt_1", "start a background task");
    events.length = 0;
    // Metadata, untagged usage and a late update for a known call open nothing.
    await emit({
      sessionUpdate: "available_commands_update",
      availableCommands: [],
    });
    await emit(usage());
    await emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "bg_1",
      status: "completed",
    });
    await emit({
      sessionUpdate: "tool_call",
      toolCallId: "bg_1",
      title: "again",
    });
    await emit(text("BG-DONE-7731"));
    await emit(usage("task-notification"));
    await vi.waitFor(() =>
      expect(shape(events)).toEqual([
        "context_usage",
        "tool_call_update",
        "tool_call",
        "turn:started:engine",
        "message_chunk",
        "context_usage",
        "turn:settled:end_turn",
      ])
    );
    await driver.stop("agt_1");
  });

  it.each([
    ["an unclassified origin", { "_claude/origin": { kind: "unclassified" } }],
    ["no origin", undefined],
  ] as const)(
    "claude: the result usage ends a self-started turn whatever its origin (%s)",
    async (_label, meta) => {
      // A watchdog far off: only the result usage can end the turn here.
      const { fake, driver, events, emit } = await claude({}, 60_000);
      await driver.prompt("agt_1", "start");
      events.length = 0;
      await emit(text("background answer"));
      // Mid-stream usage carries no cost and ends nothing.
      await emit(usage());
      const next = driver.prompt("agt_1", "next");
      await emit({
        sessionUpdate: "usage_update",
        used: 12,
        size: 100,
        cost: { amount: 0.01, currency: "USD" },
        ...(meta ? { _meta: meta } : {}),
      });
      await next;
      expect(fake.seen.prompts).toHaveLength(2);
      expect(shape(events).slice(0, 5)).toEqual([
        "turn:started:engine",
        "message_chunk",
        "context_usage",
        "context_usage",
        "turn:settled:end_turn",
      ]);
      await driver.stop("agt_1");
    }
  );

  it("claude: a prompt sent during a self-started turn waits for it", async () => {
    const { fake, driver, events, emit } = await claude();
    await driver.prompt("agt_1", "start");
    events.length = 0;
    await emit(text("background answer"));
    await vi.waitFor(() =>
      expect(shape(events)).toContain("turn:started:engine")
    );
    const next = driver.prompt("agt_1", "next");
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.seen.prompts).toHaveLength(1);
    await emit(text(" more"));
    await emit(usage("task-notification"));
    await next;
    expect(fake.seen.prompts).toHaveLength(2);
    expect(shape(events)).toEqual([
      "turn:started:engine",
      "message_chunk",
      "message_chunk",
      "context_usage",
      "turn:settled:end_turn",
      "turn:started:-",
      "tool_call",
      "message_chunk",
      "context_usage",
      "turn:settled:end_turn",
    ]);
    await driver.stop("agt_1");
  });

  it("claude: Stop settles a self-started turn as cancelled", async () => {
    const { fake, driver, events, emit } = await claude();
    await driver.prompt("agt_1", "start");
    events.length = 0;
    await emit(text("working"));
    await vi.waitFor(() =>
      expect(shape(events)).toContain("turn:started:engine")
    );
    await driver.cancel("agt_1");
    expect(fake.seen.cancels).toBe(1);
    await vi.waitFor(() =>
      expect(shape(events).at(-1)).toBe("turn:settled:cancelled")
    );
    await driver.stop("agt_1");
  });

  it("claude: the watchdog settles a silent turn, but not while a tool runs", async () => {
    const { driver, events, emit } = await claude();
    await driver.prompt("agt_1", "start");
    events.length = 0;
    await emit({
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      title: "build",
      status: "in_progress",
    });
    await new Promise((r) => setTimeout(r, 450));
    expect(shape(events)).toEqual(["turn:started:engine", "tool_call"]);
    await emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "t2",
      status: "completed",
    });
    await vi.waitFor(() =>
      expect(shape(events).at(-1)).toBe("turn:settled:end_turn")
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "agt_1" }),
      expect.stringContaining("went quiet")
    );
    await driver.stop("agt_1");
  });

  it("an exit ends a self-started turn and fails a prompt waiting on it", async () => {
    const { fake, driver, events, emit } = await claude();
    await driver.prompt("agt_1", "start");
    events.length = 0;
    await emit(text("working"));
    await vi.waitFor(() =>
      expect(shape(events)).toContain("turn:started:engine")
    );
    const waiting = driver.prompt("agt_1", "next");
    fake.child.kill("SIGKILL");
    await expect(waiting).rejects.toThrow(/exited/);
    expect(events.at(-1)).toMatchObject({ type: "exit" });
    expect(shape(events)).not.toContain("turn:started:-");
  });

  it("codex: only the adapter's turn markers open and close a self-started turn", async () => {
    let promptTurn = 0;
    const fake = createFakeAcpAgent({
      turn: async (_p, emit) => {
        const id = `turn_p${++promptTurn}`;
        await emit(marker("started", id));
        await emit(text("answer"));
        await emit(marker("completed", id, "completed"));
        return "end_turn";
      },
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
      selfTurnQuietMs: { quiet: 200, cancelled: 50 },
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    const { sessionId } = await driver.start(launch({}, "codex"));
    await driver.prompt("agt_1", "go");
    events.length = 0;
    // A tail without a marker stays a tail.
    await fake.emit(sessionId, text("tail"));
    await fake.emit(sessionId, marker("started", "turn_goal"));
    await fake.emit(sessionId, text("continuing the goal"));
    await fake.emit(sessionId, marker("completed", "turn_goal", "interrupted"));
    await vi.waitFor(() =>
      expect(shape(events)).toEqual([
        "message_chunk",
        "turn:started:engine",
        "message_chunk",
        "turn:settled:cancelled",
      ])
    );
    await driver.stop("agt_1");
  });

  it.each([
    ["both completed", true, []],
    ["the goal turn still running", false, ["turn:started:engine"]],
  ] as const)(
    "codex: a goal turn that starts before the prompt's own is told apart by id (%s)",
    async (_label, goalCompletes, after) => {
      const fake = createFakeAcpAgent({
        turn: async (_p, emit) => {
          // The goal continuation wins the race to start.
          await emit(marker("started", "turn_goal"));
          await emit(marker("started", "turn_p"));
          await emit(marker("completed", "turn_p", "completed"));
          if (goalCompletes)
            await emit(marker("completed", "turn_goal", "completed"));
          return {
            stopReason: "end_turn",
            _meta: { "dispatch/turn": { turnId: "turn_p" } },
          };
        },
      });
      const driver = new AcpDriver({
        ownership: { ownedEnvironment, killOwnedProcesses },
        spawn: () => fake.child,
        resolveBinary,
        logger,
        selfTurnQuietMs: { quiet: 200, cancelled: 50 },
      });
      const events: DriverEvent[] = [];
      driver.onEvent((e) => events.push(e));
      await driver.start(launch({}, "codex"));
      await driver.prompt("agt_1", "go");
      const turns = () => shape(events).filter((s) => s.startsWith("turn:"));
      expect(turns()).toEqual([
        "turn:started:-",
        "turn:settled:end_turn",
        ...after,
      ]);
      await driver.stop("agt_1");
    }
  );

  it("codex: an engine turn that starts before the prompt settles opens after it", async () => {
    const fake = createFakeAcpAgent({
      turn: async (_p, emit) => {
        await emit(marker("started", "turn_p"));
        await emit(marker("completed", "turn_p", "completed"));
        await emit(marker("started", "turn_goal"));
        return "end_turn";
      },
    });
    const driver = new AcpDriver({
      ownership: { ownedEnvironment, killOwnedProcesses },
      spawn: () => fake.child,
      resolveBinary,
      logger,
      selfTurnQuietMs: { quiet: 200, cancelled: 50 },
    });
    const events: DriverEvent[] = [];
    driver.onEvent((e) => events.push(e));
    const { sessionId } = await driver.start(launch({}, "codex"));
    await driver.prompt("agt_1", "go");
    await fake.emit(sessionId, text("goal work"));
    await fake.emit(sessionId, marker("completed", "turn_goal", "completed"));
    await vi.waitFor(() =>
      expect(shape(events).filter((s) => s.startsWith("turn:"))).toEqual([
        "turn:started:-",
        "turn:settled:end_turn",
        "turn:started:engine",
        "turn:settled:end_turn",
      ])
    );
    await driver.stop("agt_1");
  });
});

describe("read-only MCP driver extension", () => {
  it("returns offline or unsupported without starting an agent or submitting a prompt", async () => {
    const fake = createFakeAcpAgent();
    const { driver, spawn } = driverWith(fake);
    expect((await driver.getMcpInventory("agt_1")).status).toBe("offline");
    expect(spawn).not.toHaveBeenCalled();
    await driver.start(launch());
    try {
      expect((await driver.getMcpInventory("agt_1")).status).toBe(
        "unsupported"
      );
      expect(fake.seen.prompts).toEqual([]);
    } finally {
      await driver.stop("agt_1");
    }
  });
  it("uses the live session extension during an active turn without prompting, steering, or cancelling", async () => {
    let end!: () => void;
    const gate = new Promise<void>((resolve) => {
      end = resolve;
    });
    const inventory = vi.fn(async () => ({ version: 1, servers: [] }));
    const fake = createFakeAcpAgent({
      inventory,
      turn: async () => {
        await gate;
        return "end_turn";
      },
    });
    const { driver } = driverWith(fake);
    await driver.start(launch());
    try {
      const turn = driver.prompt("agt_1", "work");
      await vi.waitFor(() => expect(fake.seen.prompts).toHaveLength(1));
      expect(await driver.getMcpInventory("agt_1")).toEqual({
        agentId: "agt_1",
        status: "ok",
        inventory: { version: 1, servers: [] },
      });
      expect(inventory).toHaveBeenCalledWith({ sessionId: "sess_1" });
      expect(fake.seen.prompts).toEqual(["work"]);
      expect(fake.seen.steers).toEqual([]);
      expect(fake.seen.cancels).toBe(0);
      end();
      await turn;
    } finally {
      end();
      await driver.stop("agt_1");
    }
  });
  it("coalesces retries after timeout and recovers when the native read eventually settles", async () => {
    let finish!: (value: Record<string, unknown>) => void;
    const inventory = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      )
      .mockResolvedValue({ version: 1, servers: [] });
    const fake = createFakeAcpAgent({ inventory });
    const { driver } = driverWith(fake);
    await driver.start(launch());
    try {
      vi.useFakeTimers();
      const first = driver.getMcpInventory("agt_1");
      await vi.advanceTimersByTimeAsync(8001);
      expect((await first).status).toBe("timeout");
      expect(inventory).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 3; i++) {
        const retry = driver.getMcpInventory("agt_1");
        await vi.advanceTimersByTimeAsync(8001);
        expect((await retry).status).toBe("timeout");
      }
      expect(inventory).toHaveBeenCalledTimes(1);
      finish({ version: 1, servers: [] });
      await vi.advanceTimersByTimeAsync(0);
      const recovered = driver.getMcpInventory("agt_1");
      await vi.advanceTimersByTimeAsync(0);
      expect((await recovered).status).toBe("ok");
      expect(inventory).toHaveBeenCalledTimes(2);
      expect(fake.seen.prompts).toEqual([]);
      expect(fake.seen.cancels).toBe(0);
    } finally {
      vi.useRealTimers();
      await driver.stop("agt_1");
    }
  });
  it("does not publish data from a stopped process", async () => {
    let finish!: (value: Record<string, unknown>) => void;
    let entered!: () => void;
    const requested = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const fake = createFakeAcpAgent({
      inventory: () =>
        new Promise((resolve) => {
          finish = resolve;
          entered();
        }),
    });
    const { driver } = driverWith(fake);
    await driver.start(launch());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const request = driver.getMcpInventory("agt_1");
      await requested;
      const stopped = driver.stop("agt_1");
      await vi.advanceTimersByTimeAsync(8_000);
      await stopped;
      finish({ version: 1, servers: [] });
      expect((await request).status).not.toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("engine CLI lookup", () => {
  it("skips relative and package-manager bin directories on PATH, as main does", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dispatch-resolve-"));
    try {
      const packageBin = path.join(root, "project/node_modules/.bin");
      const installed = path.join(root, "installed/bin");
      for (const dir of [packageBin, installed]) {
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "engine-cli"), "#!/bin/sh\n");
        await chmod(path.join(dir, "engine-cli"), 0o755);
      }
      const env = {
        PATH: ["relative/bin", `${packageBin}/`, installed].join(
          path.delimiter
        ),
      };
      await expect(
        resolveExecutable("engine-cli", env, isPackageBinDir)
      ).resolves.toBe(path.join(installed, "engine-cli"));
      await expect(
        resolveExecutable("engine-cli", { PATH: packageBin }, isPackageBinDir)
      ).rejects.toThrow(/engine-cli was not found on PATH/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
