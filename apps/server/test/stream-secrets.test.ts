import "./setup-runner-identity.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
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
import { defaultSecretsRoot } from "../src/config.js";
import { secretRequestMessage } from "../src/notifications/slack-blocks.js";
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
const STOPPED = "agt_secret_stopped";
const VALUE = "sk-test-VALUE-5f0c2a91d7e34b8c";
const AGENTS: Record<string, StreamAgent> = {
  [A]: { id: A, name: "Svc", filesDir: null, status: "running" },
  [STOPPED]: { id: STOPPED, name: "Gone", filesDir: null, status: "running" },
};

let pool: Pool;
let root: string;
let files: SecretFiles;
let svc: StreamService;
let events: unknown[];
let injected: string[];
let injectedOpts: unknown[];
let injectFails: boolean;
/** When set, the next delivery check waits on it: holds one submit mid-flight. */
let accessGate: Promise<void> | null;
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
      access: async () => {
        const gate = accessGate;
        accessGate = null;
        if (gate) await gate;
        return { mode: "live" as const };
      },
      inject: async (_agentId, text, opts) => {
        if (injectFails) throw new Error("host gone");
        injected.push(text);
        injectedOpts.push(opts);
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
  return {
    block: res.block,
    filePath: files.pathFor(A, request.id, "openai_key"),
  };
}

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    `INSERT INTO agents (id, name, cwd, status) VALUES ($1, 'Svc', '/tmp', 'running')`,
    [A]
  );
  await pool.query(
    `INSERT INTO agents (id, name, cwd, status) VALUES ($1, 'Gone', '/tmp', 'running')`,
    [STOPPED]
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
  injectedOpts = [];
  injectFails = false;
  accessGate = null;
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
    expect(await exists(files.pathFor(A, request.id, "k"))).toBe(false);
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
    expect(await exists(path.join(root, A))).toBe(false);
    expect(await deletion(block.id)).toMatchObject({
      reason: "agent_stopped",
    });
  });

  it("sweeps every secret at server start, and only what it wrote", async () => {
    const { block, filePath } = await provide();
    const unrelated = path.join(root, "notes.txt");
    await writeFile(unrelated, "keep");
    await mkdir(path.join(root, ".hidden"));
    await mkdir(path.join(root, "Documents", "notes"), { recursive: true });
    // agt_-named but holding something that isn't a request directory.
    await mkdir(path.join(root, "agt_lookalike", "photos"), {
      recursive: true,
    });
    await svc.sweepSecrets();
    expect(await exists(path.join(root, "Documents", "notes"))).toBe(true);
    expect(await exists(path.join(root, "agt_lookalike", "photos"))).toBe(true);
    expect(await exists(filePath)).toBe(false);
    expect(await exists(path.join(root, A))).toBe(false);
    expect(await readFile(unrelated, "utf8")).toBe("keep");
    expect(await exists(path.join(root, ".hidden"))).toBe(true);
    expect(await deletion(block.id)).toMatchObject({
      reason: "server_restart",
    });
  });
});

describe("secret lifecycle races", () => {
  it("a losing concurrent submit keeps the winner's file", async () => {
    const request = await svc.requestSecret(A, { name: "k", label: "Key" });
    let release!: () => void;
    accessGate = new Promise((resolve) => (release = resolve));
    const first = svc.submitSecret(A, request.id, "first-value");
    const second = svc.submitSecret(A, request.id, "second-value");
    // Let the second get as far as it can while the first is held.
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    const results = await Promise.allSettled([first, second]);
    await settle();
    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const file = files.pathFor(A, request.id, "k");
    expect(await readFile(file, "utf8")).toBe("first-value");
    expect(injected).toHaveLength(1);
  });

  it("an earlier request's expiry leaves a newer secret of the same name", async () => {
    const first = await provide(60);
    const again = await svc.requestSecret(A, {
      name: "openai_key",
      label: "OpenAI API key",
    });
    expect(again.id).not.toBe(first.block.id);
    await svc.submitSecret(A, again.id, "newer-value");
    await settle();
    const newer = files.pathFor(A, again.id, "openai_key");
    expect(newer).not.toBe(first.filePath);
    expect(await svc.expireSecrets(new Date(Date.now() + 61_000))).toBe(1);
    expect(await exists(first.filePath)).toBe(false);
    expect(await readFile(newer, "utf8")).toBe("newer-value");
  });

  it("removes secrets of an agent that is no longer running", async () => {
    const request = await svc.requestSecret(STOPPED, {
      name: "k",
      label: "Key",
    });
    await svc.submitSecret(STOPPED, request.id, VALUE);
    await settle();
    const file = files.pathFor(STOPPED, request.id, "k");
    expect(await svc.expireSecrets()).toBe(0);
    await pool.query(`UPDATE agents SET status = 'error' WHERE id = $1`, [
      STOPPED,
    ]);
    try {
      expect(await svc.expireSecrets()).toBe(1);
      expect(await exists(file)).toBe(false);
      const row = await svc.store.getById(request.id);
      expect(row?.kind === "secret" && row.state.deletion).toMatchObject({
        reason: "agent_stopped",
      });
    } finally {
      await pool.query(`UPDATE agents SET status = 'running' WHERE id = $1`, [
        STOPPED,
      ]);
    }
  });

  it("refuses to write through a symlinked secrets dir", async () => {
    const elsewhere = await mkdtemp(
      path.join(os.tmpdir(), "dispatch-elsewhere-")
    );
    try {
      await symlink(elsewhere, root);
      const request = await svc.requestSecret(A, { name: "k", label: "Key" });
      await expect(svc.submitSecret(A, request.id, VALUE)).rejects.toThrow(
        /not a directory/
      );
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("secret delivery", () => {
  it("resumes the agent's own conversation, not a thread under the card", async () => {
    await provide();
    const opts = injectedOpts[0] as {
      source?: {
        steeringExcluded?: boolean;
        conversation?: { threadId: string | null };
      };
    };
    expect(opts.source?.steeringExcluded).toBe(true);
    expect(opts.source?.conversation?.threadId ?? null).toBeNull();
    expect(injected[0]).not.toMatch(/userThreadTurn|in a thread/i);
  });

  it("quotes the path in the suggested command", async () => {
    await provide();
    expect(injected[0]).toMatch(/"\$\(cat '[^']+openai_key'\)"/);
    expect(injected[0]).toMatch(/Dispatch restarts/);
  });

  it("shows the reply on the card, and won't resend a deleted path", async () => {
    injectFails = true;
    const { block } = await provide();
    const feed = await svc.feed(A, { limit: 20 });
    const card = feed.entries
      .map((e) => (e.type === "block" ? e.block : null))
      .find((b) => b?.id === block.id);
    expect(card?.inputReply?.id).toBe(
      block.kind === "secret" ? block.state.submission?.blockId : undefined
    );
    await svc.deleteSecret(A, "openai_key");
    injectFails = false;
    const replyId =
      block.kind === "secret" ? block.state.submission!.blockId : "";
    await expect(svc.retryDelivery(A, replyId)).rejects.toThrow(/deleted/);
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

describe("secret request surroundings", () => {
  it("defaults the root to a directory named for the files root", () => {
    expect(defaultSecretsRoot("/srv/app/files")).toBe("/srv/app/files-secrets");
    expect(defaultSecretsRoot("/tmp/dispatch-files-run1/")).toBe(
      "/tmp/dispatch-files-run1-secrets"
    );
  });

  it("alerts Slack with a link only, never an input", () => {
    const message = secretRequestMessage(
      { name: "k", label: "OpenAI key", purpose: "Evals", ttlSeconds: 3600 },
      { ref: "r", agentName: "Svc", text: "", openUrl: "https://x/agents/a" }
    );
    expect(
      message.blocks.some((b) => b.type === "actions" || b.type === "input")
    ).toBe(false);
    expect(JSON.stringify(message.blocks)).toContain("OpenAI key");
  });
});
