import "./setup-runner-identity.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  COMPACT_TOOL_DESCRIPTIONS,
  compactJsonSchema,
} from "../src/shared/mcp/compact-tools.js";
import {
  createDispatchMcpServer,
  type McpRequestContext,
} from "../src/shared/mcp/server.js";

// Antigravity shares one 20,000-token budget between MCP tools, skills,
// workflows and subagents, and evicts the largest tools first when the total
// is over. These caps keep a new tool or a long one-liner from silently
// pushing `post` and friends out again. Raise them only with a live check
// that every tool is still visible in an Antigravity session. Measured
// 2026-12-02: agent 35,346 B (full listing 101,944 B), job 34,567 B.
const AGENT_LISTING_MAX_BYTES = 37_000;
const JOB_LISTING_MAX_BYTES = 36_000;
const ONE_LINER_MAX_CHARS = 130;

// Every optional callback and service present, so every built-in tool
// registers: the size cap must cover the whole listing, not the subset a
// particular deployment happens to wire.
const stub: any = new Proxy(function () {}, {
  get: (_target, prop) => (prop === "then" ? undefined : stub),
  apply: () => stub,
});

let emptyRepo: string;

beforeAll(async () => {
  // A repo with no .dispatch/tools.json, so no repo tools join the listing.
  emptyRepo = await mkdtemp(path.join(os.tmpdir(), "compact-tools-"));
});

afterAll(async () => {
  await rm(emptyRepo, { recursive: true, force: true });
});

function contextFor(
  type: string | undefined,
  { job = false } = {}
): McpRequestContext {
  const explicit: Record<string, unknown> = {
    agent: { id: "agt_test", cwd: emptyRepo, type, parentAgentId: null },
    repoRoot: emptyRepo,
    worktreeRoot: null,
    jobTools: job ? stub : undefined,
    toolScope: undefined,
    personaWrites: true,
  };
  return new Proxy(
    {},
    {
      get: (_target, prop: string) =>
        prop in explicit ? explicit[prop] : prop === "then" ? undefined : stub,
      has: () => true,
    }
  ) as McpRequestContext;
}

async function connect(type: string | undefined, opts?: { job?: boolean }) {
  const server = await createDispatchMcpServer(contextFor(type, opts));
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "compact-tools-test", version: "0" });
  await client.connect(clientSide);
  return client;
}

async function listTools(type: string | undefined, opts?: { job?: boolean }) {
  const client = await connect(type, opts);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

const bytes = (tools: Tool[]) => Buffer.byteLength(JSON.stringify(tools));
const byName = (tools: Tool[], name: string) => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
};

describe("Antigravity compact tool listing", () => {
  it("keeps runner selection in the compact listing", async () => {
    const tools = await listTools("antigravity");
    expect(byName(tools, "list_runners")).toBeDefined();
    expect(byName(tools, "launch_agent").inputSchema.properties).toHaveProperty(
      "runner"
    );
  });

  it("keeps the agent listing under its byte cap", async () => {
    const full = await listTools("claude");
    const compact = await listTools("antigravity");
    expect(compact.map((t) => t.name)).toEqual(full.map((t) => t.name));
    expect(bytes(compact)).toBeLessThanOrEqual(AGENT_LISTING_MAX_BYTES);
  });

  it("keeps the job listing under its byte cap", async () => {
    const full = await listTools("claude", { job: true });
    const compact = await listTools("antigravity", { job: true });
    expect(compact.map((t) => t.name)).toEqual(full.map((t) => t.name));
    expect(bytes(compact)).toBeLessThanOrEqual(JOB_LISTING_MAX_BYTES);
  });

  it("gives every built-in tool a short hand-written line", async () => {
    const listed = [
      ...(await listTools("antigravity")),
      ...(await listTools("antigravity", { job: true })),
    ];
    const names = new Set(listed.map((t) => t.name));
    for (const tool of listed) {
      expect(COMPACT_TOOL_DESCRIPTIONS[tool.name], tool.name).toBeDefined();
      expect(tool.description).toBe(COMPACT_TOOL_DESCRIPTIONS[tool.name]);
      // post_visualization's data is untyped, so its line carries the
      // payload outline and is the one exemption.
      if (tool.name !== "post_visualization")
        expect(tool.description!.length, tool.name).toBeLessThanOrEqual(
          ONE_LINER_MAX_CHARS
        );
    }
    // No line left behind for a tool that no longer exists.
    for (const name of Object.keys(COMPACT_TOOL_DESCRIPTIONS))
      expect(names.has(name), name).toBe(true);
  });

  it("drops documentation and bounds but keeps the schema's shape", async () => {
    const full = await listTools("claude");
    const compact = await listTools("antigravity");
    // Keyword positions only: properties called "maxItems" or "title" exist.
    const json = JSON.stringify(compact.map((t) => t.inputSchema));
    expect(json).not.toMatch(
      /"(minLength|maxLength|minItems|maxItems|minimum|maximum|exclusiveMinimum)":-?\d/
    );
    expect(json).not.toMatch(/"(\$schema|pattern|format)":"/);
    expect(json).not.toContain('"additionalProperties":false');
    expect(json).toContain('"maxItems":{"type":"integer"}');

    for (const tool of compact) {
      const original = byName(full, tool.name).inputSchema;
      expect(tool.inputSchema.required, tool.name).toEqual(original.required);
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(
        Object.keys(original.properties ?? {})
      );
    }

    const post = byName(compact, "post").inputSchema as any;
    expect(post.properties.placement.enum).toEqual(["current", "home", "root"]);
    expect(post.properties.placement.description).toBeUndefined();
    // Properties that happen to be called "description" or "title" are data,
    // not documentation, and must survive.
    const file = post.properties.attachments.items.oneOf[0];
    expect(file.properties.description).toEqual({ type: "string" });
    expect(post.properties.link.properties.title).toEqual({ type: "string" });
    expect(post.properties.link.required).toEqual(["url"]);
  });

  it("outlines the untyped visualization data in its one line", async () => {
    const tool = byName(await listTools("antigravity"), "post_visualization");
    for (const word of [
      "version:1",
      "dataKind:measured|estimated|synthetic",
      "type:bar|line",
      "xLabel",
      "series:",
      "color:cyan|pink|lime|orange|purple|yellow",
      "points:",
      "deltas",
      "items:",
      "update",
    ])
      expect(tool.description).toContain(word);
  });

  it("keeps a record's value type", () => {
    expect(
      compactJsonSchema({
        type: "object",
        additionalProperties: { type: "string", maxLength: 10 },
        propertyNames: { type: "string", minLength: 1 },
      })
    ).toEqual({
      type: "object",
      additionalProperties: { type: "string" },
      propertyNames: { type: "string" },
    });
  });

  it("still validates calls against the full schema", async () => {
    const compact = await listTools("antigravity");
    expect(
      (byName(compact, "rename_session").inputSchema as any).properties.name
    ).toEqual({ type: "string" });

    const client = await connect("antigravity");
    const result = await client.callTool({
      name: "rename_session",
      arguments: { name: "x".repeat(500) },
    });
    await client.close();
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/120/);
  });
});

describe("other engines", () => {
  it.each(["claude", "codex", "opencode"])(
    "%s gets the full listing unchanged",
    async (type) => {
      const baseline = await listTools(undefined);
      const listed = await listTools(type);
      expect(listed).toEqual(baseline);
      const post = byName(listed, "post");
      expect(post.description).toContain("agentHome");
      expect(
        (post.inputSchema as any).properties.placement.description
      ).toBeTruthy();
      expect(JSON.stringify(listed)).toContain('"$schema"');
    }
  );
});
