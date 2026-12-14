#!/usr/bin/env node
// Fake ACP agent for E2E: stands in for every harness engine binary. It
// infers which engine it is from the arguments the driver passes (or from
// FAKE_ACP_ENGINE), and emits what that engine emits: plans for Claude and
// Codex, usage with cost for Claude and OpenCode, a model option for the
// three that publish one, nested tool calls for Claude, a permission ask
// for OpenCode, and honors set_mode for Gemini. It never calls a model and
// only reads a workspace marker when the runner review fixture requests it.
import { proveFileTransfer } from "./runner-file-transfer.mjs";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(
  path.resolve(here, "../../packages/runner/package.json")
);
const acp = require("@agentclientprotocol/sdk");

function inferEngine(argv) {
  if (process.env.FAKE_ACP_ENGINE) return process.env.FAKE_ACP_ENGINE;
  if (argv.includes("--process-per-session")) return "antigravity";
  if (process.env.CLAUDE_CODE_EXECUTABLE) return "claude";
  if (argv.includes("--dangerously-skip-permissions")) return "claude";
  if (argv.includes("--experimental-acp")) return "gemini";
  if (argv.includes("acp")) return "opencode";
  return "codex";
}
const ENGINE = inferEngine(process.argv.slice(2));
const PROFILE = {
  antigravity: {
    plan: null,
    usage: true,
    cost: false,
    model: true,
    nested: false,
    ask: false,
  },
  claude: {
    plan: "plan",
    usage: true,
    cost: true,
    model: true,
    nested: true,
    ask: false,
  },
  codex: {
    plan: "plan_update",
    usage: true,
    cost: false,
    model: true,
    nested: false,
    ask: false,
  },
  gemini: {
    plan: null,
    usage: false,
    cost: false,
    model: false,
    nested: false,
    ask: false,
  },
  opencode: {
    plan: null,
    usage: true,
    cost: true,
    model: true,
    nested: false,
    ask: true,
  },
}[ENGINE];
if (!PROFILE) {
  process.stderr.write(`fake-acp-agent: unknown engine ${ENGINE}\n`);
  process.exit(2);
}

let conn;
const cwdBySession = new Map();
const mcpBySession = new Map();
const modelBySession = new Map();
const SLEEP = /sleep:(\d+)/;
const RUN = /run:(\d+)/;
// `signed-out:<file>` fails the turn as an engine whose sign-in lapsed while
// that file exists; removing it stands in for signing in again.
const SIGNED_OUT = /signed-out:(\S+)/;
// `stream-long-N` answers with a reply whose length and shape vary with N
// (paragraphs, a list, a code block), so a run of them seeds a long stream
// of realistic, unevenly tall rows.
const STREAM_LONG = /stream-long-(\d+)/;
function longReply(n) {
  const sentence =
    "The change keeps the reader's place while rows above it measure themselves, and the follow-the-bottom path stays as it was. ";
  const parts = [`Reply ${n}.`];
  for (let i = 0; i < 1 + ((n * 7) % 6); i += 1)
    parts.push(sentence.repeat(1 + ((n + i) % 4)));
  if (n % 4 === 0)
    parts.push(
      Array.from(
        { length: 3 + (n % 5) },
        (_, i) => `- item ${i + 1} of reply ${n}`
      ).join("\n")
    );
  if (n % 3 === 0)
    parts.push(
      "```ts\n" +
        Array.from(
          { length: 4 + (n % 9) },
          (_, i) => `const line${i} = ${n} * ${i};`
        ).join("\n") +
        "\n```"
    );
  return parts.join("\n\n");
}
const sleeping = new Map();
const steeringMessages = new Map();
/** Antigravity: the turn running per session, and how to hand it on. */
const turnsBySession = new Map();

const MODEL_OPTION = (current) => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: current,
  options: [
    { value: "default-model", name: "Default model" },
    {
      value: "other-model",
      name: "Other model",
      ...(ENGINE === "codex" && {
        _meta: {
          jetbrains: {
            air: {
              version: 1,
              reasoningEfforts: {
                values: ["medium", "persistent"],
                recommended: "medium",
              },
            },
          },
        },
      }),
    },
  ],
});
const recordedOptions = require("../../apps/server/test/fixtures/antigravity/config-options.json");
const settingsBySession = new Map();
const fixtureDefaults = {
  model: "fixture-default",
  mode: "auto",
  thought_level: "high",
};
// Only the second Codex model advertises speed and extended effort.
// Opt-in FAKE_ACP_INITIAL_SPEED ("on" | "off") lets tests simulate an engine
// whose CLI config starts sessions on Fast (for both Codex and Claude).
function engineSpeedOptions(sessionId) {
  const initialSpeed = process.env.FAKE_ACP_INITIAL_SPEED;
  const settings = settingsBySession.get(sessionId);
  if (ENGINE === "codex" && modelBySession.get(sessionId) === "other-model") {
    return [
      {
        id: "reasoning_effort",
        name: "Effort",
        type: "select",
        category: "thought_level",
        currentValue: settings?.reasoning_effort ?? "medium",
        options: [
          { value: "medium", name: "Medium" },
          { value: "persistent", name: "Persistent" },
        ],
      },
      {
        id: "fast-mode",
        name: "Fast mode",
        type: "select",
        category: "speed",
        currentValue:
          settings?.["fast-mode"] ?? (initialSpeed === "on" ? "on" : "off"),
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ];
  }
  if (
    ENGINE === "claude" &&
    initialSpeed &&
    modelBySession.get(sessionId) === "other-model"
  ) {
    return [
      {
        id: "fast",
        name: "Fast mode",
        type: "select",
        category: "speed",
        currentValue: settings?.fast ?? (initialSpeed === "on" ? "on" : "off"),
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ];
  }
  return [];
}
const configOptions = (sessionId) =>
  ENGINE === "antigravity"
    ? recordedOptions.map((o) => ({
        ...o,
        options:
          o.id === "model"
            ? [
                ...o.options,
                { value: "fixture-default", name: "Fixture default" },
              ]
            : o.options,
        currentValue:
          settingsBySession.get(sessionId)?.[o.id] ?? fixtureDefaults[o.id],
      }))
    : PROFILE.model
      ? [
          MODEL_OPTION(modelBySession.get(sessionId) ?? "default-model"),
          ...engineSpeedOptions(sessionId),
        ]
      : [];

const agent = {
  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: `fake-${ENGINE}`, version: "0.0.0" },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true },
        sessionCapabilities: { close: {}, resume: {} },
      },
      authMethods: [],
      _meta: {
        ...(ENGINE === "claude" || ENGINE === "codex"
          ? { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } }
          : {}),
        "dispatch/mcpInventory": { version: 1 },
        // agy 1.5.21 advertises neither: it steers through session/prompt.
        ...(ENGINE === "antigravity"
          ? {}
          : {
              steering: { supported: true },
              "dispatch/steering": {
                pickupReceipts: true,
                promptReceipts: true,
              },
            }),
      },
    };
  },
  async authenticate() {
    return {};
  },
  async newSession(params) {
    const sessionId = `fake_${ENGINE}_${Date.now()}`;
    cwdBySession.set(sessionId, params.cwd);
    mcpBySession.set(sessionId, params.mcpServers);
    setTimeout(() => {
      void conn.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            {
              name: "review",
              description: `Review the branch (${ENGINE})`,
              input: null,
            },
            {
              name: "compact",
              description: "Compact the context",
              input: { hint: "what to keep" },
            },
          ],
        },
      });
    }, 0);
    return { sessionId, configOptions: configOptions(sessionId) };
  },
  async resumeSession(params) {
    cwdBySession.set(params.sessionId, params.cwd);
    mcpBySession.set(params.sessionId, params.mcpServers);
    return { configOptions: configOptions(params.sessionId) };
  },
  async setSessionMode() {
    return {};
  },
  async setSessionConfigOption(params) {
    if (
      ENGINE === "antigravity" ||
      (ENGINE === "codex" && params.configId !== "model") ||
      (ENGINE === "claude" && params.configId === "fast")
    ) {
      const option = configOptions(params.sessionId).find(
        (item) => item.id === params.configId
      );
      if (!option?.options.some((item) => item.value === params.value))
        throw new Error("Unsupported setting value");
      settingsBySession.set(params.sessionId, {
        ...settingsBySession.get(params.sessionId),
        [params.configId]: params.value,
      });
    }
    if (params.configId === "model")
      modelBySession.set(params.sessionId, params.value);
    return { configOptions: configOptions(params.sessionId) };
  },
  async extMethod(method, params) {
    if (method === "_dispatch/mcpInventory") {
      if (!cwdBySession.has(params.sessionId))
        throw new Error("unknown session");
      return {
        version: 1,
        servers: [
          {
            name: "owned-test-server",
            state: "connected",
            toolsState: "known",
            tools: [{ name: "read", description: "Owned test tool" }],
          },
        ],
      };
    }
    if (method !== "_session/steering")
      throw new Error("unsupported extension");
    const messages = steeringMessages.get(params.sessionId);
    if (!messages)
      return { outcome: "promptRequired", reason: "noRunningTurn" };
    const text = params.prompt
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    messages.push(text);
    await conn.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Steered: ${text}\n` },
      },
    });
    const receiptId = params._meta?.["dispatch/steering"]?.id;
    if (receiptId)
      setTimeout(() => {
        void conn.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "session_info_update",
            _meta: { "dispatch/steering": { pickedUp: receiptId } },
          },
        });
      }, 1500);
    return { outcome: "injected" };
  },
  async prompt(params) {
    if (ENGINE !== "antigravity") return runPrompt(params);
    // As traced from agy 1.5.21 (apps/server/test/fixtures/antigravity/
    // steering): a prompt sent while a turn runs joins it. The request in
    // flight answers at once with end_turn and no usage; the newest request
    // carries the rest of the turn.
    const text = params.prompt
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    let handOff;
    const handedOff = new Promise(
      (resolve) => (handOff = () => resolve({ stopReason: "end_turn" }))
    );
    const active = turnsBySession.get(params.sessionId);
    if (active) {
      active.handOff();
      active.handOff = handOff;
      await conn.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `\nSteered: ${text.replace(/^[\s\S]*?--- DISPATCH CHAT[^\n]*\n/, "")}\n`,
          },
        },
      });
      return Promise.race([active.done, handedOff]);
    }
    const turn = { handOff, done: null };
    turnsBySession.set(params.sessionId, turn);
    turn.done = runPrompt(params).finally(() => {
      if (turnsBySession.get(params.sessionId) === turn)
        turnsBySession.delete(params.sessionId);
    });
    return Promise.race([turn.done, handedOff]);
  },
  async cancel(params) {
    sleeping.get(params.sessionId)?.();
  },
  async closeSession() {
    return {};
  },
};

async function runPrompt(params) {
  steeringMessages.set(params.sessionId, []);
  {
    try {
      const text = params.prompt
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      if (text.includes("proof-file-transfer")) {
        const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
        const {
          StreamableHTTPClientTransport,
        } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
        await proveFileTransfer(
          text,
          params.prompt,
          { mcpServers: mcpBySession.get(params.sessionId) },
          Client,
          StreamableHTTPClientTransport,
          "/tmp"
        );
        return { stopReason: "end_turn" };
      }
      if (text.includes("background-preview-fixture")) {
        for (const update of [
          {
            sessionUpdate: "async_task_spawned",
            asyncTaskId: "watch",
            name: "Watch deployment",
            taskType: ENGINE === "claude" ? "monitor" : "shell",
            showInTranscript: false,
            canStop: ENGINE !== "claude",
          },
          {
            sessionUpdate: "async_task_spawned",
            asyncTaskId: "logs",
            name: "Sync preview logs",
            taskType: "shell",
            showInTranscript: false,
            canStop: true,
          },
          {
            sessionUpdate: "async_task_state_update",
            asyncTaskId: "logs",
            state: "paused",
          },
        ])
          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: params.sessionId, update },
            }) + "\n"
          );
      }
      const cwd = cwdBySession.get(params.sessionId) ?? process.cwd();
      const emit = (update) =>
        conn.sessionUpdate({ sessionId: params.sessionId, update });
      if (text.includes("proof-text-transfer")) {
        const reference = /^- file: (.+) \(text\/plain,/m.exec(text)?.[1];
        if (!reference || params.prompt.some((block) => block.type === "image"))
          throw new Error(
            "Expected a plain-text attachment path without an ACP image"
          );
        const contents = readFileSync(reference, "utf8");
        if (contents !== "native composer text")
          throw new Error("Unexpected text attachment contents");
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Read the native composer text file.",
          },
        });
        return { stopReason: "end_turn" };
      }
      if (text.includes("proof-reviewed-checkout")) {
        const marker = readFileSync(
          path.join(cwd, "review-marker.txt"),
          "utf8"
        ).trim();
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Checkout marker " + marker },
        });
      }
      const receiptId = params._meta?.["dispatch/steering"]?.id;
      if (receiptId) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        await emit({
          sessionUpdate: "session_info_update",
          _meta: { "dispatch/steering": { pickedUp: receiptId } },
        });
      }
      if (text.includes("fixture-quota-exceeded")) {
        throw new acp.RequestError(-32003, "Plan allowance exhausted", {
          errorKind: "rate_limit",
          resetsAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        });
      }
      const signedOut = SIGNED_OUT.exec(text);
      if (signedOut && existsSync(signedOut[1])) {
        throw acp.RequestError.authRequired();
      }
      const sleep = SLEEP.exec(text);
      if (sleep) {
        // Register the cancel hook before anything is awaited: a cancel can
        // arrive within milliseconds of the turn starting, and an engine
        // honors it whenever it lands.
        const cancelled = new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), Number(sleep[1]));
          sleeping.set(params.sessionId, () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting for the requested delay.\n" },
        });
        const wasCancelled = await cancelled;
        sleeping.delete(params.sessionId);
        if (wasCancelled) return { stopReason: "cancelled" };
      }
      const run = RUN.exec(text);
      if (run) {
        await emit({
          sessionUpdate: "tool_call",
          toolCallId: "run1",
          title: "bash",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: `sleep ${Number(run[1]) / 1000}` },
          content: [],
        });
        await new Promise((resolve) => setTimeout(resolve, Number(run[1])));
        await emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "run1",
          status: "completed",
          content: [
            { type: "content", content: { type: "text", text: "slept well" } },
          ],
        });
      }
      if (text.includes("plain-lead-fixture")) {
        // Short narration, a tool call, a close: progress text that stays hidden.
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Checking the pane layout code." },
        });
        await emit({
          sessionUpdate: "tool_call",
          toolCallId: "read1",
          title: "read file",
          kind: "read",
          status: "in_progress",
          content: [],
        });
        await emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "read1",
          status: "completed",
        });
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The layout keeps two panes." },
        });
        return { stopReason: "end_turn" };
      }
      if (text.includes("lead-answer-fixture")) {
        // The answer written mid-turn, a tool call, then a one-line close:
        // the turn whose progress text holds what the reply leaves out.
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: [
              "Two ways to fix the pane jump:",
              "",
              "| Option | Keeps | Costs |",
              "| - | - | - |",
              "| A: stack in place | System pane anchored | No side-by-side detail |",
              "| B: scroll sideways | List and detail together | More motion |",
              "",
              "I recommend A.",
            ].join("\n"),
          },
        });
        await emit({
          sessionUpdate: "tool_call",
          toolCallId: "ask1",
          title: "post question",
          kind: "other",
          status: "in_progress",
          content: [],
        });
        await emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "ask1",
          status: "completed",
        });
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The question is posted above." },
        });
        return { stopReason: "end_turn" };
      }
      if (PROFILE.ask || text.includes("permission-test")) {
        const permission = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "c1",
            title: "Run workspace validation",
            rawInput: {
              command: "pnpm run check",
              cwd: cwdBySession.get(params.sessionId),
            },
          },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always", kind: "allow_always" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        });
        if (text.includes("permission-test")) {
          const result =
            permission.outcome.outcome === "selected"
              ? permission.outcome.optionId
              : "cancelled";
          await emit({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Permission result: ${result}` },
          });
          return {
            stopReason: result === "cancelled" ? "cancelled" : "end_turn",
          };
        }
      }
      await emit({
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "Read README.md",
        kind: "read",
        status: "in_progress",
        locations: [{ path: path.join(cwd, "README.md") }],
        content: [],
      });
      await emit({
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
      });
      if (PROFILE.nested && /subagent:/.test(text)) {
        await emit({
          sessionUpdate: "tool_call",
          toolCallId: "task1",
          title: "Task",
          kind: "other",
          status: "in_progress",
          rawInput: { description: "look around" },
          content: [],
        });
        await emit({
          sessionUpdate: "tool_call",
          toolCallId: "child1",
          title: "Read",
          kind: "read",
          status: "completed",
          locations: [{ path: path.join(cwd, "src/index.ts") }],
          content: [],
          _meta: { claudeCode: { toolName: "Read", parentToolUseId: "task1" } },
        });
        await emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "task1",
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "text", text: "child finished" },
            },
          ],
        });
      }
      if (PROFILE.plan && /tasks:/.test(text)) {
        const entries = [
          { content: "Read the README", status: "completed", priority: "high" },
          {
            content: "Echo the prompt",
            status: "in_progress",
            priority: "medium",
          },
          { content: "Wrap up", status: "pending", priority: "low" },
        ];
        await emit(
          PROFILE.plan === "plan"
            ? { sessionUpdate: "plan", entries }
            : {
                sessionUpdate: "plan_update",
                plan: { type: "items", planId: "p1", entries },
              }
        );
      }
      if (PROFILE.usage) {
        await emit({
          sessionUpdate: "usage_update",
          used: 12_000,
          size: 200_000,
          ...(PROFILE.cost ? { cost: { amount: 0.42, currency: "USD" } } : {}),
        });
      }
      const streamLong = STREAM_LONG.exec(text);
      for (const piece of streamLong
        ? [longReply(Number(streamLong[1]))]
        : [
            ...(ENGINE === "antigravity"
              ? [
                  configOptions(params.sessionId)
                    .map((o) => o.currentValue)
                    .join(" / ") + "\n",
                ]
              : []),
            "You said: ",
            text.replace(/^[\s\S]*?--- DISPATCH CHAT[^\n]*\n/, ""),
          ]) {
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: piece },
        });
      }
      return {
        stopReason: "end_turn",
        usage: {
          totalTokens: 120,
          inputTokens: 100,
          outputTokens: 20,
          thoughtTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
        },
      };
    } finally {
      steeringMessages.delete(params.sessionId);
    }
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin)
);
conn = new acp.AgentSideConnection(() => agent, stream);
process.stdin.on("end", () => process.exit(0));
