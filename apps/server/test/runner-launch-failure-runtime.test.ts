/**
 * A start that an enrolled runner's engine refuses (signed out, missing, too
 * old) carries what it proves about the runner's report, through the real
 * ACP runtime over the host protocol, so the launch card can say what
 * to fix. A lost acknowledgement proves nothing.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { Duplex } from "node:stream";
import os from "node:os";
import path from "node:path";

import { type ClientMessage } from "@dispatch/runner-protocol/host";
import { encodeMessage, ndjsonDecoder } from "./runner-update-hold-fixtures.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAcpRuntime } from "./helpers/acp-runtime.js";
import {
  launchFailureOf,
  launchOutcomeUncertain,
} from "../src/agents/launch-failure.js";
import { RunnerAcknowledgementLost } from "@dispatch/runner-host";
import type { RuntimeLaunch } from "../src/agents/runtime.js";
import { attachedHost } from "./runner-update-hold-fixtures.js";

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

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

/** A live scripted host answers the public handshake with its refusal. */
async function refusingHost(
  _stateRoot: string,
  _agentId: string,
  message: string
) {
  const decode = ndjsonDecoder<ClientMessage>();
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      for (const frame of decode(chunk))
        if (frame.type === "hello")
          queueMicrotask(() =>
            socket.push(encodeMessage({ type: "error", message }))
          );
      done();
    },
  });
  cleanup.push(() => socket.destroy());
  return socket;
}

async function launch(options: { refusal?: string; launchError?: Error }) {
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "dispatch-refuse-"));
  cleanup.push(() => rmSync(stateRoot, { recursive: true, force: true }));
  const socket = await refusingHost(
    stateRoot,
    "agt_remote",
    options.refusal ?? "unused"
  );
  const call = vi.fn(async (_runner: string, op: string) => {
    if (op === "session.launch") {
      if (options.launchError) throw options.launchError;
      return { value: true };
    }
    // The host is still up when the runtime asks.
    if (op === "session.alive") return { state: "live" };
    return {};
  });
  const runtime = createAcpRuntime({
    localRunner: () => {
      throw new Error("Enrolled refusal must not call the local runner");
    },
    config: {
      agentStateRoot: stateRoot,
      agentRuntime: "acp",
      dispatchBinDir: "/nonexistent",
    },
    logger,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    syncJournal: async () => {},
    placement: async () => "r1",
    remote: {
      call,
      openStream: async (
        _runner: string,
        _op: string,
        { session }: { session: string }
      ) => attachedHost(socket, session),
      available: () => true,
    } as never,
  });
  return runtime
    .launch({
      agentId: "agt_remote",
      placement: "r1",
      engine: "claude",
      model: null,
      systemPrompt: null,
      resumeSessionId: null,
      cwd: "/runner/checkout",
      bins: { claudeBin: "", codexBin: null, opencodeBin: "" },
      env: {},
      pathPrefix: [],
      launchId: "6f1c2d3e-4a5b-4c6d-8e7f-8091a2b3c4d5",
    } as RuntimeLaunch)
    .then(
      () => undefined,
      (error: unknown) => error
    );
}

describe("an enrolled runner's engine refusing a start", () => {
  it.each([
    [
      "signed_out",
      "Agent connection failed: Claude sign-in required. Run `claude auth login` in a terminal.",
    ],
    [
      "engine_missing",
      "Could not find the claude CLI. Install it, or set DISPATCH_CLAUDE_BIN to its absolute path.",
    ],
    [
      "incompatible",
      "Antigravity requires agy 1.5.0 or later. Update the CLI in Settings → Updates.",
    ],
  ] as const)(
    "names what it proves (%s) while the host is still up",
    async (kind, refusal) => {
      const error = await launch({ refusal });
      expect(error).toBeInstanceOf(Error);
      expect(launchFailureOf(error)?.kind).toBe(kind);
    }
  );

  it("names nothing for a lost acknowledgement", async () => {
    const error = await launch({
      launchError: new RunnerAcknowledgementLost(
        "Runner acknowledgement was lost; execution is unknown."
      ),
    });
    expect(error).toBeInstanceOf(RunnerAcknowledgementLost);
    expect(launchFailureOf(error)).toBeUndefined();
    expect(launchOutcomeUncertain(error)).toBe(true);
  });
});
