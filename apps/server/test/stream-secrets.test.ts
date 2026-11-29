import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import Fastify from "fastify";
import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import type { Block } from "@dispatch/shared";

import { SecretFiles } from "../src/chat/secret-files.js";
import {
  StreamConflictError,
  StreamService,
  StreamValidationError,
  type StreamAgent,
} from "../src/chat/service.js";
import { OPEN_INPUT_SQL } from "../src/chat/store.js";
import { registerStreamRoutes } from "../src/routes/streams.js";
import {
  httpLoggingOptions,
  registerHttpLogging,
} from "../src/server/http-logging.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";

const A = "agt_secret_svc";
const VALUE = "sk-test-VALUE-5f0c2a91d7e34b8c";
const AGENTS: Record<string, StreamAgent> = {
  [A]: { id: A, name: "Svc", filesDir: null, status: "running" },
};

let pool: Pool;
let root: string;
let files: SecretFiles;
let svc: StreamService;
let events: unknown[];
let injected: string[];
let logged: unknown[];

function build(): StreamService {
  return new StreamService({
    pool,
    publishUiEvent: (event) => events.push(event),
    getAgent: async (id) => AGENTS[id] ?? null,
    filesRoot: "/files-root",
    secrets: files,
    log: {
      warn: (obj, msg) => logged.push([obj, msg]),
      error: (obj, msg) => logged.push([obj, msg]),
    },
    delivery: {
      access: async () => ({ mode: "live" as const }),
      inject: async (_agentId, text) => {
        injected.push(text);
      },
      held: () => false,
      activeTurn: () => false,
      commands: () => [],
      cancel: async () => undefined,
    },
  });
}

async function mode(p: string): Promise<number> {
  return (await stat(p)).mode & 0o777;
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false
  );
}

async function settle(): Promise<void> {
  await svc.waitForInFlightDeliveries(1_000);
}

/** Every row the stream writes, as text. */
async function allRows(): Promise<string> {
  const blocks = await pool.query("SELECT * FROM blocks");
  const events = await pool.query("SELECT * FROM agent_stream_events");
  return JSON.stringify([blocks.rows, events.rows]);
}

async function provide(
  ttlSeconds?: number
): Promise<{ block: Block; filePath: string }> {
  const request = await svc.requestSecret(A, {
    name: "openai_key",
    label: "OpenAI API key",
    purpose: "To run the eval suite",
    ...(ttlSeconds ? { ttlSeconds } : {}),
  });
  const res = await svc.submitSecret(A, request.id, VALUE);
  await settle();
  return { block: res.block, filePath: files.pathFor(A, "openai_key") };
}

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    `INSERT INTO agents (id, name, cwd, status) VALUES ($1, 'Svc', '/tmp', 'running')`,
    [A]
  );
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await pool.query("DELETE FROM blocks");
  root = path.join(
    await mkdtemp(path.join(os.tmpdir(), "dispatch-secrets-test-")),
    "secrets"
  );
  files = new SecretFiles(root);
  events = [];
  injected = [];
  logged = [];
  svc = build();
});

afterEach(async () => {
  await rm(path.dirname(root), { recursive: true, force: true });
});

describe("request_secret", () => {
  it("posts an open secret block that keeps the agent waiting", async () => {
    const block = await svc.requestSecret(A, {
      name: "openai_key",
      label: "OpenAI API key",
    });
    expect(block).toMatchObject({
      kind: "secret",
      toAgentId: null,
      data: { name: "openai_key", label: "OpenAI API key", ttlSeconds: 3600 },
    });
    const open = await pool.query(
      `SELECT b.id FROM blocks b WHERE b.author_agent_id = $1 AND ${OPEN_INPUT_SQL}`,
      [A]
    );
    expect(open.rows.map((r) => r.id)).toEqual([block.id]);
    // Asking again for the same open name returns the same request.
    const again = await svc.requestSecret(A, {
      name: "openai_key",
      label: "OpenAI API key",
    });
    expect(again.id).toBe(block.id);
  });

  it("rejects names that are not plain file names", async () => {
    for (const name of ["../x", "a/b", ".hidden", "", "x".repeat(65)]) {
      await expect(
        svc.requestSecret(A, { name, label: "Key" })
      ).rejects.toBeInstanceOf(StreamValidationError);
    }
  });

  it("is refused when the server has no secrets dir", async () => {
    const bare = new StreamService({
      pool,
      publishUiEvent: () => undefined,
      getAgent: async (id) => AGENTS[id] ?? null,
      filesRoot: "/files-root",
    });
    await expect(
      bare.requestSecret(A, { name: "k", label: "Key" })
    ).rejects.toThrow(/not available/);
  });

  it("cannot be posted or edited through the generic tools", async () => {
    await expect(svc.post(A, { kind: "secret", text: "x" })).rejects.toThrow(
      /request_secret/
    );
    const block = await svc.requestSecret(A, { name: "k", label: "Key" });
    await expect(
      svc.update(A, block.id, {
        state: { submission: { path: "/etc/passwd" } },
      })
    ).rejects.toBeInstanceOf(StreamValidationError);
    await expect(
      svc.setState(
        A,
        block.id,
        { submission: { path: "/x" } },
        { kind: "user" }
      )
    ).rejects.toBeInstanceOf(StreamValidationError);
  });
});

describe("submitting a secret", () => {
  it("writes a 0600 file in a 0700 dir and sends the agent only the path", async () => {
    const { block, filePath } = await provide();
    expect(await readFile(filePath, "utf8")).toBe(VALUE);
    expect(await mode(filePath)).toBe(0o600);
    expect(await mode(path.dirname(filePath))).toBe(0o700);
    expect(await mode(root)).toBe(0o700);
    expect(block.kind === "secret" && block.state.submission).toMatchObject({
      path: filePath,
      by: { kind: "user" },
    });

    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain(filePath);
    expect(injected[0]).toContain("openai_key");
    expect(injected[0]).not.toContain(VALUE);

    // Not in any stored row, published event or log line.
    expect(await allRows()).not.toContain(VALUE);
    expect(JSON.stringify(events)).not.toContain(VALUE);
    expect(JSON.stringify(logged)).not.toContain(VALUE);

    // Closed: no longer an open input.
    const open = await pool.query(
      `SELECT 1 FROM blocks b WHERE ${OPEN_INPUT_SQL}`
    );
    expect(open.rows).toHaveLength(0);
  });

  it("refuses a second submission and keeps the first file", async () => {
    const { block, filePath } = await provide();
    await expect(
      svc.submitSecret(A, block.id, "another")
    ).rejects.toBeInstanceOf(StreamConflictError);
    expect(await readFile(filePath, "utf8")).toBe(VALUE);
  });

  it("writes nothing when the agent cannot be reached", async () => {
    const request = await svc.requestSecret(A, { name: "k", label: "Key" });
    const offline = new StreamService({
      pool,
      publishUiEvent: () => undefined,
      getAgent: async (id) => AGENTS[id] ?? null,
      filesRoot: "/files-root",
      secrets: files,
      delivery: {
        access: async () => {
          throw new Error("Agent is stopped.");
        },
        inject: async () => undefined,
        held: () => false,
        activeTurn: () => false,
        commands: () => [],
        cancel: async () => undefined,
      },
    });
    await expect(offline.submitSecret(A, request.id, VALUE)).rejects.toThrow();
    expect(await exists(files.pathFor(A, "k"))).toBe(false);
  });
});

describe("declining a secret", () => {
  it("closes the block and tells the agent", async () => {
    const block = await svc.requestSecret(A, { name: "k", label: "Key" });
    const closed = await svc.setState(
      A,
      block.id,
      { cancellation: true },
      { kind: "user" }
    );
    await settle();
    expect(closed.kind === "secret" && closed.state.cancellation).toBeTruthy();
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatch(/Declined/);
    await expect(svc.submitSecret(A, block.id, VALUE)).rejects.toBeInstanceOf(
      StreamConflictError
    );
  });
});

describe("secret cleanup", () => {
  async function deletion(blockId: string) {
    const row = await svc.store.getById(blockId);
    return row?.kind === "secret" ? row.state.deletion : undefined;
  }

  it("delete_secret removes the file and records it", async () => {
    const { block, filePath } = await provide();
    expect(await svc.deleteSecret(A, "openai_key")).toEqual({
      name: "openai_key",
      deleted: true,
    });
    expect(await exists(filePath)).toBe(false);
    expect(await deletion(block.id)).toMatchObject({ reason: "deleted" });
  });

  it("expires a secret past its TTL, and only then", async () => {
    const { block, filePath } = await provide(60);
    expect(await svc.expireSecrets(new Date(Date.now() + 30_000))).toBe(0);
    expect(await exists(filePath)).toBe(true);
    expect(await svc.expireSecrets(new Date(Date.now() + 61_000))).toBe(1);
    expect(await exists(filePath)).toBe(false);
    expect(await deletion(block.id)).toMatchObject({ reason: "expired" });
  });

  it("removes an agent's secrets when it stops or is archived", async () => {
    const { block, filePath } = await provide();
    await svc.deleteAgentSecrets(A);
    expect(await exists(filePath)).toBe(false);
    expect(await exists(path.dirname(filePath))).toBe(false);
    expect(await deletion(block.id)).toMatchObject({
      reason: "agent_stopped",
    });
  });

  it("sweeps every secret at server start", async () => {
    const { block, filePath } = await provide();
    await svc.sweepSecrets();
    expect(await exists(filePath)).toBe(false);
    expect(await exists(root)).toBe(false);
    expect(await deletion(block.id)).toMatchObject({
      reason: "server_restart",
    });
  });
});

describe("POST /streams/:rootId/blocks/:id/secret", () => {
  it("never logs the value, on success or failure", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const options = httpLoggingOptions({ DISPATCH_HTTP_DEBUG: "1" });
    const app = Fastify({
      ...options,
      logger: { ...(options.logger as object), stream },
    });
    registerHttpLogging(app);
    await registerStreamRoutes(app, {
      pool,
      streams: svc,
      handleAgentError: (reply) => reply.code(500).send({ error: "failed" }),
    });
    await app.ready();
    const request = await svc.requestSecret(A, { name: "k", label: "Key" });
    const url = `/api/v1/streams/${A}/blocks/${request.id}/secret`;

    const ok = await app.inject({
      method: "POST",
      url,
      payload: { value: VALUE },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain(VALUE);
    await settle();
    const again = await app.inject({
      method: "POST",
      url,
      payload: { value: VALUE },
    });
    expect(again.statusCode).toBe(409);
    expect(again.body).not.toContain(VALUE);
    const bad = await app.inject({
      method: "POST",
      url,
      headers: { "content-type": "application/json" },
      payload: `{"value": "${VALUE}"`,
    });
    expect(bad.statusCode).toBe(400);
    await app.close();

    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("")).not.toContain(VALUE);
    expect(await allRows()).not.toContain(VALUE);
  });
});
