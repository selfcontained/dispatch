import { isPromptSource } from "../src/agents/acp/prompt-source.js";
/**
 * The agent host is generic: a client that knows only the session contract
 * (`@dispatch/runner-protocol/contract` and the v1 codec in
 * `@dispatch/runner-client`) drives it and reads typed events, a prompt's
 * `source` is carried without being read, and the host's own code imports
 * nothing of Dispatch's. Dispatch checks a source when it comes back.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeHostFrame } from "../../../packages/runner-client/src/v1/host.js";
import { hostMessage } from "@dispatch/runner-protocol/contract";

import { HostClient } from "../../../packages/runner-client/src/host-client.js";
import {
  encodeMessage,
  HOST_FILES,
  ndjsonDecoder,
  type HostLaunch,
  type JournalEntry,
} from "../../../packages/runner-client/src/host-framing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const serverSrc = path.resolve(here, "../src");
const mainTs = path.join(serverSrc, "main.ts");
const fakeAgent = path.join(repoRoot, "e2e/fixtures/fake-acp-agent.mjs");

const until = async (check: () => boolean, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** Another product's prompt metadata: nothing Dispatch would write. */
const FOREIGN_SOURCE = { product: "other", ticket: 7, tags: ["a", "b"] };

describe("generic agent host", () => {
  let root: string;
  let dir: string;
  let host: ReturnType<typeof spawn>;

  beforeAll(async () => {
    // Keep the socket path within macOS's Unix socket path limit.
    root = mkdtempSync("/tmp/dispatch-host-generic-");
    dir = path.join(root, "s");
    const cwd = path.join(root, "cwd");
    mkdirSync(dir);
    mkdirSync(cwd);
    const launch: HostLaunch = {
      agentId: "session-1",
      cwd,
      engine: "claude",
      model: null,
      bins: {
        claudeBin: "claude",
        codexBin: null,
        adapter: { bin: fakeAgent },
      },
      systemPrompt: null,
      env: { FAKE_ACP_ENGINE: "claude" },
      pathPrefix: [],
      resumeSessionId: null,
    };
    writeFileSync(path.join(dir, HOST_FILES.launch), JSON.stringify(launch));
    host = spawn("bun", [mainTs, "agent-host", "--state", dir], {
      stdio: "ignore",
    });
    await until(() => existsSync(path.join(dir, HOST_FILES.session)));
    // Persisting the session id precedes the ready welcome. Wait for the
    // contract's readiness signal before the raw-protocol test attaches.
    const ready = new HostClient({
      agentId: "session-1",
      validSource: isPromptSource,
      openSocket: async () => {
        const socket = net.createConnection(path.join(dir, HOST_FILES.socket));
        await once(socket, "connect");
        return socket;
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      fromSeq: () => 0,
      journalId: () => null,
      onEvent() {},
      onWelcome() {},
      onGone() {},
    });
    try {
      await ready.connect(15_000, () => host.exitCode !== null, true);
    } finally {
      ready.close();
    }
  });

  afterAll(async () => {
    if (host.exitCode === null && host.signalCode === null) {
      const exited = once(host, "exit");
      host.kill();
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("is driven by a contract-only client that reads typed events", async () => {
    const socket = net.createConnection(path.join(dir, HOST_FILES.socket));
    const frames: Record<string, unknown>[] = [];
    const decode = ndjsonDecoder<Record<string, unknown>>();
    socket.on("data", (chunk) => frames.push(...decode(chunk)));
    await once(socket, "connect");
    try {
      socket.write(
        encodeMessage({
          events: { version: 1 },
          type: "hello",
          fromSeq: 0,
          replayComplete: true,
        })
      );
      await until(() => frames.some((f) => f.type === "replay_complete"));
      const welcome = decodeHostFrame(frames[0]!);
      expect(welcome).toMatchObject({
        type: "welcome",
        running: true,
        session: {
          eventsVersion: 1,
          adapter: {
            name: "fake-claude",
            version: "0.0.0",
            patched: true,
            tested: false,
          },
          engineProtocol: { name: "acp", version: 1 },
        },
      });
      socket.write(
        encodeMessage({
          type: "prompt",
          id: "op-1",
          text: "hello from elsewhere",
          source: FOREIGN_SOURCE,
        })
      );
      await until(() =>
        frames.some(
          (f) =>
            f.type === "event" &&
            (f.event as { type: string; state?: string }).type === "turn" &&
            (f.event as { state?: string }).state === "settled"
        )
      );
      const messages = frames.map(decodeHostFrame);
      // Every frame is a contract message, events included.
      for (const message of messages)
        expect(hostMessage.check(message)).toBe(true);
      const started = messages.find(
        (m) =>
          m.type === "event" &&
          m.event.type === "turn" &&
          m.event.state === "started"
      );
      expect(started).toMatchObject({
        event: { text: "hello from elsewhere", source: FOREIGN_SOURCE },
      });
      expect(messages).toContainEqual({ type: "prompt_accepted", id: "op-1" });
    } finally {
      socket.destroy();
    }
  });

  it("measures the built-in host's first-welcome handshake on reattach", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 10; i++) {
      let connectedAt = 0;
      const client = new HostClient({
        validSource: isPromptSource,
        agentId: "session-1",
        openSocket: async () => {
          const socket = net.createConnection(
            path.join(dir, HOST_FILES.socket)
          );
          await once(socket, "connect");
          connectedAt = performance.now();
          return socket;
        },
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        fromSeq: () => 0,
        journalId: () => null,
        onEvent() {},
        onGone() {},
        onWelcome() {
          samples.push(performance.now() - connectedAt);
        },
      });
      try {
        await client.connect(10_000);
      } finally {
        client.close();
      }
    }
    expect(samples).toHaveLength(10);
    expect(samples.every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true);
    samples.sort((a, b) => a - b);
    const measurement = { median: samples[5], max: samples[9], samples };
    if (process.env.HOST_HANDSHAKE_REPORT)
      writeFileSync(
        process.env.HOST_HANDSHAKE_REPORT,
        JSON.stringify(measurement)
      );
    console.info(
      "Built-in host welcome wait (ms):",
      JSON.stringify(measurement)
    );
  });

  it("hands Dispatch no source it did not write", async () => {
    const entries: JournalEntry[] = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const client = new HostClient({
      validSource: isPromptSource,
      agentId: "session-1",
      openSocket: async () => {
        const socket = net.createConnection(path.join(dir, HOST_FILES.socket));
        await once(socket, "connect");
        return socket;
      },
      logger,
      fromSeq: () => 0,
      journalId: () => null,
      onEvent: (entry) => entries.push(entry),
      onWelcome: () => {},
      onGone: () => {},
    });
    try {
      await client.connect(10_000, undefined, true);
      const started = entries.find(
        (e) => e.event.type === "turn" && e.event.state === "started"
      );
      expect(started?.event).toMatchObject({ text: "hello from elsewhere" });
      expect(started?.event).not.toHaveProperty("source");
      // The journal itself keeps the caller's metadata as sent.
      expect(
        readFileSync(path.join(dir, HOST_FILES.journal), "utf8")
      ).toContain(JSON.stringify(FOREIGN_SOURCE));
    } finally {
      client.close();
    }
  });
});

/**
 * Everything the host process loads, from `agents/acp/host/main.ts`, by
 * static and type imports. Dispatch's own modules stay out; what remains
 * here moves with the host (see the T22 follow-up) or is a host-machine
 * helper the runner keeps.
 */
describe("the host's import closure", () => {
  it("reaches no Dispatch module", () => {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest
      );
      for (const statement of source.statements) {
        if (
          !(
            ts.isImportDeclaration(statement) ||
            ts.isExportDeclaration(statement)
          ) ||
          !statement.moduleSpecifier ||
          !ts.isStringLiteral(statement.moduleSpecifier)
        )
          continue;
        const specifier = statement.moduleSpecifier.text;
        if (!specifier.startsWith(".")) {
          packages.add(
            specifier.startsWith("node:")
              ? "node:"
              : specifier
                  .split("/")
                  .slice(0, specifier.startsWith("@") ? 2 : 1)
                  .join("/")
          );
          continue;
        }
        const target = path.resolve(path.dirname(file), specifier);
        const resolved = [
          target.replace(/\.js$/, ".ts"),
          target,
          path.join(target, "index.ts"),
        ].find((candidate) => existsSync(candidate));
        if (!resolved)
          throw new Error(`Cannot resolve ${specifier} from ${file}`);
        visit(resolved);
      }
    };
    visit(path.join(serverSrc, "../../../packages/runner/src/host/main.ts"));
    const files = [...seen]
      .map((file) => path.relative(serverSrc, file))
      .sort();
    expect([...packages].sort()).toEqual([
      "@agentclientprotocol/sdk",
      "@dispatch/runner-client",
      "@dispatch/runner-protocol",
      "jsonc-parser",
      "node:",
      "zod",
    ]);
    expect(files).toEqual([
      "../../../packages/runner/src/host/background-ingress.ts",
      "../../../packages/runner/src/host/background-work.ts",
      "../../../packages/runner/src/host/driver.ts",
      "../../../packages/runner/src/host/engine-compatibility.ts",
      "../../../packages/runner/src/host/engine-spec.ts",
      "../../../packages/runner/src/host/first-prompt.ts",
      "../../../packages/runner/src/host/host-command.ts",
      "../../../packages/runner/src/host/host-env.ts",
      "../../../packages/runner/src/host/launch-effort.ts",
      "../../../packages/runner/src/host/main.ts",
      "../../../packages/runner/src/host/mcp-inventory.ts",
      "../../../packages/runner/src/host/opencode-instructions.ts",
      "../../../packages/runner/src/host/permissions.ts",
      "../../../packages/runner/src/host/prompt-images.ts",
      "../../../packages/runner/src/host/types.ts",
      "../../../packages/runner/src/session-events/adapters.generated.ts",
      "../../../packages/runner/src/session-events/normalize.ts",
    ]);
  });
});
