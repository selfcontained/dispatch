import { listAttentionHistory } from "../notifications/attention-history.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool } from "pg";
import * as z from "zod/v4";
import type {
  AgentTurnResponse,
  ChatUnreadSummary,
  StreamAnswerRequest,
  StreamPostRequest,
  StreamSecretRequest,
  StreamSubmitRequest,
  StreamThreadResponse,
} from "@dispatch/shared";
import { BLOCK_ATTACHMENTS_MAX, BLOCK_TEXT_MAX_CHARS } from "@dispatch/shared";

import { agentNamesFor } from "../chat/agent-names.js";
import {
  attachShown,
  compactFeedTurnDetails,
  decodeFeedCursor,
  loadBlockEntry,
} from "../chat/feed.js";
import {
  StreamServiceError,
  TASK_ROOT_PREFIX,
  type StreamService,
} from "../chat/service.js";
import { isBlockId } from "../chat/store.js";
import { attachTurns } from "../chat/turns.js";
import { attachRoutingDiagnostics } from "../chat/routing-diagnostics.js";
import { attachmentCaptionSchema, chatUrlSchema } from "../chat/validation.js";

type StreamRouteDeps = {
  pool: Pool;
  streams: StreamService;
  /** Maps `AgentError` (and anything else) from the service to a response. */
  handleAgentError: (reply: FastifyReply, error: unknown) => FastifyReply;
  /** Stop and start an agent, so its engine picks up a new sign-in. */
  restartAgent?: (agentId: string) => Promise<void>;
};

/**
 * `POST /streams/:rootId/blocks` body. Shape only: the cross-field rule
 * (blank text needs an attachment) and attachment resolution live in the
 * service. The user path takes files by `fileId` only — the row came from
 * `POST /agents/:id/files` moments ago.
 */
const userAttachmentSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("file"),
    fileId: z.int().positive(),
    caption: attachmentCaptionSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("link"),
    url: chatUrlSchema,
    title: z.string().max(200).optional(),
  }),
]);

const reviewBodySchema = z.object({
  summary: z.string().min(1).max(4000),
  findings: z
    .array(
      z.object({
        severity: z.enum(["blocker", "major", "minor", "nit"]),
        title: z.string().min(1).max(300),
        body: z.string().min(1).max(BLOCK_TEXT_MAX_CHARS),
        path: z.string().max(1000).optional(),
        line: z.int().positive().optional(),
      })
    )
    .max(50),
});

const postBodySchema = z.object({
  id: z.uuid().optional(),
  to: z.string().min(1).optional(),
  /** A review left by hand (the Changes tab): the block is a `review`. */
  review: reviewBodySchema.optional(),
  task: z.object({ id: z.string() }).optional(),
  text: z
    .string()
    .max(
      BLOCK_TEXT_MAX_CHARS,
      `text must be ${BLOCK_TEXT_MAX_CHARS} characters or fewer.`
    )
    .default(""),
  replyTo: z.uuid().optional(),
  attachments: z
    .array(userAttachmentSchema)
    .max(BLOCK_ATTACHMENTS_MAX)
    .optional(),
  interrupt: z.boolean().optional(),
  delivery: z.enum(["auto", "queue", "interrupt"]).optional(),
}) satisfies z.ZodType<StreamPostRequest, unknown>;

const answerBodySchema = z.object({
  delivery: z.enum(["auto", "queue", "interrupt"]).optional(),
  id: z.uuid().optional(),
  value: z.string("value is required."),
  label: z.string("label must be a string.").optional(),
  attachments: z
    .array(userAttachmentSchema)
    .max(BLOCK_ATTACHMENTS_MAX)
    .optional(),
}) satisfies z.ZodType<StreamAnswerRequest, unknown>;

const submitBodySchema = z.object({
  id: z.uuid().optional(),
  values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
}) satisfies z.ZodType<StreamSubmitRequest, unknown>;

const sendNowBodySchema = z
  .object({
    /** Stop the running turn and give the queued post its own turn next. */
    interrupt: z.boolean().optional(),
    keepDelivery: z.boolean().optional(),
  })
  .refine((body) => !body.keepDelivery || body.interrupt, {
    message: "keepDelivery requires interrupt",
  });

const stateBodySchema = z.object({
  state: z.record(z.string(), z.unknown()),
});

/** First zod issue as a 400 message, pointing at the offending attachment. */
function bodyIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  const where =
    issue?.path[0] === "attachments" ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue?.message ?? "Invalid body."}`;
}

/**
 * HTTP surface over `StreamService`: body shape checks and status-code
 * mapping live here; the workflows live in the service. `:rootId` is the
 * stream's root: an agent, or a task (`tsk_…`) whose conversation it is.
 */
export async function registerStreamRoutes(
  app: FastifyInstance,
  deps: StreamRouteDeps
): Promise<void> {
  const { streams } = deps;
  const store = streams.store;
  app.get("/api/v1/notifications/recent", () =>
    listAttentionHistory(deps.pool)
  );

  async function agentExists(id: string): Promise<boolean> {
    const result = await deps.pool.query("SELECT 1 FROM agents WHERE id = $1", [
      id,
    ]);
    return result.rows.length > 0;
  }

  /** 404s unless `rootId` is a stream root: an agent, or a task. */
  async function requireRoot(
    reply: FastifyReply,
    rootId: string
  ): Promise<boolean> {
    if (await streams.rootExists(rootId)) return true;
    await reply.code(404).send({
      error: rootId.startsWith(TASK_ROOT_PREFIX)
        ? "Task not found."
        : "Agent not found.",
    });
    return false;
  }

  function sendError(reply: FastifyReply, error: unknown): FastifyReply {
    if (error instanceof StreamServiceError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    return deps.handleAgentError(reply, error);
  }

  app.get("/api/v1/chat/unread", async (): Promise<ChatUnreadSummary> => {
    return store.unreadSummary();
  });

  app.get("/api/v1/chat/reviews", async () => store.reviewSummary());

  app.get("/api/v1/agents/:id/turn", async (request, reply) => {
    const id = (request.params as { id?: string }).id ?? "";
    if (!(await agentExists(id))) {
      return reply.code(404).send({ error: "Agent not found." });
    }
    return {
      entry: await streams.turnEntry(id),
    } satisfies AgentTurnResponse;
  });

  app.get("/api/v1/agents/:id/chat-location", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { blockId } = request.query as { blockId?: string };
    if (blockId !== undefined && !isBlockId(blockId))
      return reply.code(400).send({ error: "blockId must be a block id." });
    try {
      return await streams.chatLocation(id, blockId);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/v1/streams/:rootId/blocks", async (request, reply) => {
    const rootId = (request.params as { rootId?: string }).rootId ?? "";
    const query = request.query as {
      cursor?: string;
      limit?: string;
      fullTurnDetails?: string;
      launchReplies?: string;
      reviewsOnly?: string;
    };
    if (!(await requireRoot(reply, rootId))) return reply;
    const rawCursor = query.cursor || null;
    const cursor = rawCursor ? decodeFeedCursor(rawCursor) : null;
    if (rawCursor && !cursor) {
      return reply.code(400).send({ error: "cursor is not valid." });
    }
    const limit = query.limit === undefined ? undefined : Number(query.limit);
    if (limit !== undefined && !Number.isFinite(limit)) {
      return reply.code(400).send({ error: "limit must be a number." });
    }
    return streams.feed(rootId, {
      reviewsOnly: query.reviewsOnly === "1",
      cursor,
      limit,
      includeLaunchReplies:
        query.launchReplies === "all" ? true : query.launchReplies || false,
      compactTurns:
        process.env.DISPATCH_DEV_STACK === "1" && query.fullTurnDetails === "1"
          ? false
          : true,
    });
  });

  app.get(
    "/api/v1/streams/:rootId/blocks/:blockId/turn",
    async (request, reply) => {
      const { rootId = "", blockId = "" } = request.params as {
        rootId?: string;
        blockId?: string;
      };
      if (!isBlockId(blockId)) {
        return reply.code(400).send({ error: "blockId must be a UUID." });
      }
      const entry = await loadBlockEntry(store.db, rootId, blockId);
      if (!entry?.block.turn) {
        return reply.code(404).send({ error: "Turn not found." });
      }
      return { turn: entry.block.turn };
    }
  );

  app.get(
    "/api/v1/streams/:rootId/blocks/:blockId/thread",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      const rootId = params.rootId ?? "";
      const blockId = params.blockId ?? "";
      if (!isBlockId(blockId)) {
        return reply.code(400).send({ error: "blockId must be a UUID." });
      }
      const thread = await streams.threadForUi(blockId);
      if (!thread || thread.root.streamId !== rootId) {
        return reply.code(404).send({ error: "Block not found." });
      }
      // A turn answered into the thread carries its turn like any feed
      // row, and a block that shows others arrives with them.
      const blocks = [thread.root, ...thread.replies];
      await attachShown(store.db, rootId, blocks);
      const [agentNames] = await Promise.all([
        agentNamesFor(store.db, [
          ...blocks,
          ...blocks.flatMap((block) => block.blocks ?? []),
        ]),
        attachTurns(store.db, blocks),
      ]);
      // Threads use the same closed activity folds as the feed. Keep large
      // tool payloads behind the turn-detail route, including shown blocks.
      compactFeedTurnDetails(blocks);
      return {
        ...thread,
        agentNames,
        recipients: await streams.userThreadRecipients(rootId, blockId),
      } satisfies StreamThreadResponse;
    }
  );

  app.get(
    "/api/v1/streams/:rootId/blocks/:blockId/metadata",
    async (request, reply) => {
      const { rootId = "", blockId = "" } = request.params as {
        rootId?: string;
        blockId?: string;
      };
      if (!isBlockId(blockId))
        return reply.code(400).send({ error: "blockId must be a UUID." });
      if (!(await requireRoot(reply, rootId))) return reply;
      const block = await store.getById(blockId);
      if (!block || block.streamId !== rootId)
        return reply.code(404).send({ error: "Block not found." });
      await attachRoutingDiagnostics(store.db, [block]);
      return { routing: block.routing ?? [] };
    }
  );

  app.post("/api/v1/streams/:rootId/blocks", async (request, reply) => {
    const rootId = (request.params as { rootId?: string }).rootId ?? "";
    const parsed = postBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: bodyIssueMessage(parsed.error) });
    }
    if (!(await requireRoot(reply, rootId))) return reply;
    try {
      return await streams.sendUserPost(rootId, {
        id: parsed.data.id,
        to: parsed.data.to ?? null,
        text: parsed.data.text,
        replyTo: parsed.data.replyTo ?? null,
        attachments: parsed.data.attachments ?? [],
        ...(parsed.data.review ? { review: parsed.data.review } : {}),
        ...(parsed.data.task ? { task: parsed.data.task } : {}),
        ...(parsed.data.delivery ? { delivery: parsed.data.delivery } : {}),
        allowInert: true,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/answer",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      const parsed = answerBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: bodyIssueMessage(parsed.error) });
      }
      const { value, label, attachments, id, delivery } = parsed.data;
      try {
        return await streams.answerQuestion(
          params.rootId ?? "",
          params.blockId ?? "",
          {
            value,
            ...(delivery !== undefined ? { delivery } : {}),
            ...(id !== undefined ? { id } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
          }
        );
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  // Send a post the agent never took, again. The block is the one already
  // in the stream: its row goes back to pending and the same words are
  // queued once more.
  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/retry",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      try {
        return await streams.retryDelivery(
          params.rootId ?? "",
          params.blockId ?? ""
        );
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  // Send now steers the post into the running turn; with `interrupt: true`
  // it stops that turn and the post opens the next one.
  for (const action of ["delete", "send-now"] as const) {
    app.route({
      method: action === "delete" ? "DELETE" : "POST",
      url: `/api/v1/streams/:rootId/blocks/:blockId${action === "delete" ? "" : "/send-now"}`,
      handler: async (request, reply) => {
        const params = request.params as { rootId: string; blockId: string };
        const parsed =
          action === "send-now"
            ? sendNowBodySchema.safeParse(request.body ?? {})
            : null;
        if (parsed && !parsed.success) {
          return reply
            .code(400)
            .send({ error: bodyIssueMessage(parsed.error) });
        }
        try {
          return await streams.controlQueuedMessage(
            params.rootId,
            params.blockId,
            parsed?.data.interrupt ? "interrupt" : action,
            parsed?.data.keepDelivery
          );
        } catch (error) {
          return sendError(reply, error);
        }
      },
    });
  }

  // Run a failed turn again. The block is the turn's own answer block;
  // the agent is told the turn broke off and continues from there.
  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/retry-turn",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      try {
        await streams.retryTurn(params.rootId ?? "", params.blockId ?? "");
        return { ok: true };
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  // The engine is signed in again: restart the agent on the new sign-in and
  // send the turn that failed on the old one again. The block is the
  // turn's own answer block.
  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/resend-after-sign-in",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      try {
        await streams.resendAfterSignIn(
          params.rootId ?? "",
          params.blockId ?? "",
          deps.restartAgent ?? (async () => {})
        );
        return { ok: true };
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/submit",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      const parsed = submitBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: bodyIssueMessage(parsed.error) });
      }
      try {
        return await streams.submitForm(
          params.rootId ?? "",
          params.blockId ?? "",
          parsed.data
        );
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  // A secret the agent asked for. The value is written to a private file
  // and never stored, echoed or logged: request logging carries no body
  // (see http-logging.ts), and no error below quotes it.
  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/secret",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      const body = request.body as Partial<StreamSecretRequest> | null;
      try {
        return await streams.submitSecret(
          params.rootId ?? "",
          params.blockId ?? "",
          body?.value
        );
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  app.patch(
    "/api/v1/streams/:rootId/blocks/:blockId/state",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      const parsed = stateBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: bodyIssueMessage(parsed.error) });
      }
      try {
        const block = await streams.setState(
          params.rootId ?? "",
          params.blockId ?? "",
          parsed.data.state,
          { kind: "user" }
        );
        return { block };
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/reactions",
    async (request, reply) => {
      const params = request.params as { rootId?: string; blockId?: string };
      const body = request.body as { emoji?: unknown } | null;
      try {
        return await streams.addReaction(
          params.rootId ?? "",
          params.blockId ?? "",
          body?.emoji
        );
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  app.delete(
    "/api/v1/streams/:rootId/blocks/:blockId/reactions/:emoji",
    async (request, reply) => {
      const params = request.params as {
        rootId?: string;
        blockId?: string;
        emoji?: string;
      };
      try {
        return await streams.removeReaction(
          params.rootId ?? "",
          params.blockId ?? "",
          params.emoji
        );
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  app.post(
    "/api/v1/streams/:rootId/blocks/:blockId/read",
    async (request, reply) => {
      const { rootId = "", blockId = "" } = request.params as {
        rootId?: string;
        blockId?: string;
      };
      if (!isBlockId(blockId)) {
        return reply.code(400).send({ error: "blockId must be a UUID." });
      }
      if (!(await requireRoot(reply, rootId))) return reply;
      const marked = await store.markThreadRead(rootId, blockId);
      return { ids: marked.ids, readAt: marked.readAt };
    }
  );

  app.post("/api/v1/streams/:rootId/read", async (request, reply) => {
    const rootId = (request.params as { rootId?: string }).rootId ?? "";
    const body = request.body as { upTo?: unknown } | null;
    const upTo = body?.upTo;
    if (upTo != null && !isBlockId(upTo)) {
      return reply.code(400).send({ error: "upTo must be a block id (UUID)." });
    }
    if (!(await requireRoot(reply, rootId))) return reply;
    const marked = await store.markRead(rootId, upTo ?? undefined);
    const unreadCount = await store.countUnread(rootId);
    if (marked.updated > 0 && marked.readAt !== null) {
      streams.publishRead(rootId, {
        unreadCount,
        readAt: marked.readAt,
        upToAt: marked.upToAt,
      });
    }
    return { unreadCount };
  });
}
