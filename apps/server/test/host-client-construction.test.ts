/** The app supplies attachment callbacks through the public session-directory port. */
import { expect, it, vi } from "vitest";
import { createAcpRuntime } from "./helpers/acp-runtime.js";

it.each(["local", "enrolled", "idle recovery"] as const)(
  "keeps %s attachment options at the public client factory",
  async (mode) => {
    const id = "agt_client_options";
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const connect = vi.fn(async () => {
      throw new Error("fixture connection failure");
    });
    const client = { connect, close: vi.fn() };
    const makeClient = vi.fn((_options: unknown) => client);
    const sessionDirectory = {
      client: makeClient,
      for: () => ({
        connection: { state: "ready", epoch: 1, onChange: () => () => {} },
        describe: () => ({ capabilities: {} }),
      }),
    };
    const runtime = createAcpRuntime({
      config: {
        agentStateRoot: "/tmp/unused-app-client-fixture",
        agentRuntime: "acp",
        dispatchBinDir: "/tmp",
      } as never,
      logger: logger as never,
      hostSeq: async () => ({ seq: 17, journalId: "stored-journal" }),
      syncJournal: async () => {},
      placement: async () => (mode === "enrolled" ? "fixture" : null),
      runners: { sessions: () => sessionDirectory } as never,
    });
    vi.spyOn(runtime, "isAlive").mockResolvedValue(true);
    const recovery = mode === "idle recovery";
    expect(
      await (recovery
        ? runtime.stopIdleHostForRecovery!(id)
        : runtime.attach(id))
    ).toBe(false);
    expect(connect).toHaveBeenCalledOnce();
    expect(makeClient).toHaveBeenCalledOnce();
    const options = makeClient.mock.calls[0]![0] as unknown as {
      agentId: string;
      logger: unknown;
      fromSeq(): number;
      journalId(): string | null;
    };
    expect(Object.keys(options)).toEqual([
      "agentId",
      "openSocket",
      ...(recovery ? [] : ["reconnectError", "onReady", "updateDeadline"]),
      "logger",
      "fromSeq",
      "journalId",
      "onEvent",
      ...(recovery ? [] : ["onPermissions"]),
      "onWelcome",
      "onGone",
    ]);
    expect(options.agentId).toBe(id);
    expect(options.logger).toBe(logger);
    expect(options.fromSeq()).toBe(recovery ? Number.MAX_SAFE_INTEGER : 17);
    expect(options.journalId()).toBe(recovery ? null : "stored-journal");
  }
);
