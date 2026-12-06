/**
 * Goldens for what an agent host gives its engine and writes to disk,
 * captured from the host before it was made generic (T22). A host started
 * by an older build and one started by this build must be indistinguishable
 * to the engine: the launcher's argv, the adapter's argv and environment,
 * every JSON-RPC message the host writes to the adapter (so the system
 * prompt and the first prompt, byte for byte), the source journaled on each
 * turn, and the files in the host's directory.
 *
 * Set UPDATE_ACP_HOST_GOLDENS=1 to rewrite the fixtures; never do that to
 * make a change pass.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  hostCommand,
  loginShellCommand,
} from "../../runner/src/host/host-command.js";
import { HOST_FILES } from "../../runner-client/src/host-framing.js";
import type { CallerSource as PromptSource } from "@dispatch/runner-protocol/host";
import { useRunnerEmbedding } from "../../runner/src/use-embedding.js";
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
useRunnerEmbedding(EMBEDDING);
import { HostClient } from "../../runner-client/src/host-client.js";
import { localHostChannel } from "../../runner-client/src/session/operations.js";
import {
  sessionFromWire,
  applied,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { startInProcessRunner as startTestLocalRunner } from "./helpers/inprocess-runner.js";
const children: ReturnType<typeof startTestLocalRunner>[] = [];
import { type DriverEvent } from "@dispatch/runner-protocol/host";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const mainTs = path.resolve(
  here,
  "../../runner/test/fixtures/runner-program-entry.ts"
);
const recorder = path.join(here, "fixtures/acp-recording-adapter.mjs");
const goldenFile = (name: string) =>
  path.join(here, `fixtures/acp-host-golden-${name}.json`);
const update = process.env.UPDATE_ACP_HOST_GOLDENS === "1";

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => logger,
  level: "silent",
};

function expectGolden(name: string, actual: unknown) {
  const file = goldenFile(name);
  const text = `${JSON.stringify(actual, null, 2)}\n`;
  if (update || !existsSync(file)) writeFileSync(file, text);
  expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(file, "utf8")));
}

const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};
const until = (check: () => boolean) =>
  check()
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const listener = () => {
          if (check()) {
            listeners.delete(listener);
            resolve();
          }
        };
        listeners.add(listener);
      });

/**
 * Environment the host and its launch set or remove for the engine, by
 * engine; the rest is the user's shell, which differs per machine.
 */
const COMMON_ENV = [
  "DISPATCH_ACP_ADAPTER_COMMAND",
  "DISPATCH_LOCAL_CA_CERTIFICATE",
  "DISPATCH_GOLDEN_LAUNCH_VALUE",
  "FAKE_ACP_ENGINE",
  "RECORD_DIR",
];
const ENGINE_ENV = {
  claude: ["CLAUDE_CODE_EXECUTABLE", "CLAUDE_CODE_ARTIFACT"],
  codex: ["INITIAL_AGENT_MODE", "NO_BROWSER", "CODEX_PATH"],
  opencode: ["OPENCODE_CONFIG_CONTENT"],
};
const CA_ENV = [
  "NODE_EXTRA_CA_CERTS",
  "CODEX_CA_CERTIFICATE",
  "CURL_CA_BUNDLE",
];

const SOURCE: PromptSource = {
  source: "chat",
  chatMessageId: "msg_first",
  userMessage: true,
  conversation: { streamId: "stream_1", threadId: null },
};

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

describe("agent host goldens", () => {
  let root: string;
  let cwd: string;
  let ca: string;
  const previousCommand = process.env.RUNNER_HOST_COMMAND;

  beforeAll(async () => {
    // Keep the socket path within macOS's Unix socket path limit.
    root = mkdtempSync("/tmp/dispatch-host-golden-");
    cwd = path.join(root, "cwd");
    mkdirSync(cwd);
    ca = path.join(root, "local-ca.pem");
    writeFileSync(ca, rootCertificates[0]!);
    process.env.RUNNER_HOST_COMMAND = JSON.stringify([
      process.execPath.includes("bun") ? process.execPath : "bun",
      mainTs,
      "agent-host",
    ]);
  });

  afterAll(async () => {
    await Promise.all(children.map((child) => child.stop()));
    if (previousCommand === undefined) delete process.env.RUNNER_HOST_COMMAND;
    else process.env.RUNNER_HOST_COMMAND = previousCommand;
    rmSync(root, { recursive: true, force: true });
  });

  it("starts the host with the same launcher argv", () => {
    const command = ["<exec>", "<main>", "agent-host", "--state", "<dir>"];
    expectGolden("argv", {
      selfCommand: hostCommand({}).map((part) =>
        part === process.execPath
          ? "<execPath>"
          : part === process.argv[1]
            ? "<script>"
            : part
      ),
      override: {
        json: hostCommand({
          RUNNER_HOST_COMMAND: '["bun","main.ts","agent-host"]',
        }),
        words: hostCommand({
          RUNNER_HOST_COMMAND: "bun  main.ts agent-host",
        }),
      },
      shells: Object.fromEntries(
        ["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/bin/fish", "/bin/tcsh"].map(
          (shell) => [
            shell,
            {
              plain: loginShellCommand(command, shell),
              fallback: loginShellCommand(command, shell, "/opt/fallback/bin"),
            },
          ]
        )
      ),
    });
  });

  for (const testCase of CASES) {
    it(`gives ${testCase.engine} the same argv, environment, prompts and files`, async () => {
      const agentId = `agt_golden_${testCase.engine}`;
      const stateRoot = path.join(root, `state-${testCase.engine}`);
      const record = path.join(root, `record-${testCase.engine}`);
      mkdirSync(stateRoot);
      mkdirSync(record);
      const events: DriverEvent[] = [];
      // The installation's local trust, as `localLaunchSettings` gives it.
      const materialize = (value: unknown): unknown =>
        JSON.parse(
          JSON.stringify(value)
            .replaceAll("<record>", record)
            .replaceAll("<cwd>", cwd)
            .replaceAll("<ca>", ca)
            .replaceAll("<recorder>", recorder)
            .replaceAll("<repo>", repoRoot)
            .replaceAll("<uuid>", "11111111-1111-4111-8111-111111111111")
        );
      const captured = materialize(
        JSON.parse(
          readFileSync(
            path.join(
              here,
              `fixtures/host-launch-contract-${testCase.engine}.json`
            ),
            "utf8"
          )
        )
      ) as {
        request: Req<"session.launch">;
        settings: unknown;
      };
      captured.request.firstText = testCase.personaContext;
      const child = startTestLocalRunner(stateRoot, {
        env: { RUNNER_LOCAL_LAUNCH: JSON.stringify(captured.settings) },
      });
      children.push(child);
      await child.ready();
      applied(await child.session.call("session.launch", captured.request));
      const client = new HostClient({
        agentId,
        validSource: () => true,
        openSocket: () => localHostChannel(child.session, agentId),
        logger,
        fromSeq: () => 0,
        journalId: () => null,
        onEvent: ({ event }) => {
          events.push(event);
          changed();
        },
        onWelcome() {},
        onGone() {},
      });
      await client.connect(15_000);
      try {
        await client.prompt("golden-first", "first prompt ✓", SOURCE);
        await until(
          () =>
            events.filter(
              (event) => event.type === "turn" && event.state === "settled"
            ).length === 1
        );
        await client.prompt("golden-second", "second prompt");
        await until(
          () =>
            events.filter(
              (event) => event.type === "turn" && event.state === "settled"
            ).length === 2
        );
      } finally {
        client.close();
        await child.session.call("session.stop", {
          session: sessionFromWire(agentId),
          force: false,
        });
      }

      const dir = path.join(stateRoot, agentId);
      const normalize = (value: unknown): unknown =>
        JSON.parse(
          JSON.stringify(value)
            .split(dir)
            .join("<state>")
            .split(record)
            .join("<record>")
            .split(cwd)
            .join("<cwd>")
            .split(ca)
            .join("<ca>")
            .split(recorder)
            .join("<recorder>")
            .split(repoRoot)
            .join("<repo>")
            .replace(
              /fake_(claude|codex|opencode)_[A-Za-z0-9_-]+/g,
              "fake_$1_<id>"
            )
            .replace(
              /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
              "<uuid>"
            )
        );

      const adapter = JSON.parse(
        readFileSync(path.join(record, "adapter.json"), "utf8")
      ) as { argv: string[]; env: Record<string, string> };
      const caFiles: Record<string, unknown> = {};
      for (const key of CA_ENV) {
        const file = adapter.env[key];
        if (!file) continue;
        const text = readFileSync(file, "utf8");
        caFiles[key] = {
          file: normalize(file),
          // The host's runtime holds its own public roots; count, don't compare.
          withPublicRoots: text.split("BEGIN CERTIFICATE").length > 100,
          endsWithLocalCa: text.endsWith(readFileSync(ca, "utf8")),
        };
      }
      const pathEntries = (adapter.env.PATH ?? "").split(path.delimiter);
      const lines = readFileSync(path.join(record, "stdin.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      // What the host asked the engine, in order. Answers to the engine's own
      // requests carry nothing the launch chose.
      const requests = lines.filter((line) => "method" in line);

      const files = readdirSync(dir).sort();
      const contents: Record<string, unknown> = {};
      for (const name of [
        HOST_FILES.launch,
        HOST_FILES.firstText,
        HOST_FILES.instructions,
      ]) {
        const file = path.join(dir, name);
        if (!existsSync(file)) continue;
        const text = readFileSync(file, "utf8");
        contents[name] = name === HOST_FILES.launch ? JSON.parse(text) : text;
      }
      const turnStarts = events.flatMap((event) =>
        event.type === "turn" && event.state === "started"
          ? [{ text: event.text, source: event.source ?? null }]
          : []
      );

      expectGolden(
        testCase.engine,
        normalize({
          adapter: {
            argv: adapter.argv,
            env: Object.fromEntries(
              [...COMMON_ENV, ...ENGINE_ENV[testCase.engine]].map((key) => [
                key,
                adapter.env[key] ?? null,
              ])
            ),
            ca: caFiles,
            pathHead: pathEntries.slice(0, 1),
            pathHasEngineDir: pathEntries.includes("/opt/golden"),
          },
          requests,
          turnStarts,
          files,
          contents,
        })
      );
    }, 60_000);
  }

  it("keeps every host-file name", () => {
    expectGolden("files", HOST_FILES);
  });
});
