/**
 * Managed previews: the logical lifecycle (open/close, ownership, cards in the
 * stream) over the store, and the waking path over the proxy manager.
 * Repo-agnostic: nothing here knows what the target serves.
 */
import type {
  Block,
  ChatPreviewAttachment,
  PreviewMetadata,
  PreviewSessionResponse,
  PreviewUiEvent,
} from "@dispatch/shared";
import { previewOpenUrl } from "@dispatch/shared";
import { formatAuthority } from "./header-hygiene.js";
import {
  PreviewProxyError,
  wakeFailureOf,
  type PreviewProxyManager,
} from "./proxy-manager.js";
import {
  previewMetadata,
  previewSnapshot,
  type PreviewRecord,
  type PreviewStore,
} from "./store.js";
import {
  PreviewInputError,
  validatePreviewHost,
  validatePreviewPath,
  validatePreviewPort,
  validatePreviewTitle,
} from "./targets.js";

export class PreviewNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message = "Preview not found.") {
    super(message);
    this.name = "PreviewNotFoundError";
  }
}

export { PreviewInputError };

export type OpenPreviewInput = {
  port: number;
  title: string;
  path?: string;
  host?: string;
  postToStream?: boolean;
  requestId?: string;
};

export type OpenPreviewResult = {
  previewId: string;
  title: string;
  port: number;
  path: string;
  openUrl: string;
  /** The card posted (or reused) for this request; absent when not posted. */
  postId?: string;
  /**
   * Whether this call posted a new card. False when it reused this
   * requestId's card, did not post, or a concurrent call is still posting.
   */
  posted: boolean;
};

type PreviewAgent = { id: string; status: string };

/** The stream operations previews use; StreamService provides them. */
export type PreviewStreams = {
  post(
    agentId: string,
    input: { attachments: Array<{ type: "preview"; previewId: string }> }
  ): Promise<Pick<Block, "id">>;
  republishBlocks(
    blocks: Array<{ id: string; streamId: string }>
  ): Promise<void>;
};

export type PreviewServiceDeps = {
  store: PreviewStore;
  /** null when this server cannot proxy previews at all. */
  proxy: PreviewProxyManager | null;
  getAgent: (agentId: string) => Promise<PreviewAgent | null>;
  /** The runner an agent's session lives on. */
  runnerIdFor: (agentId: string) => Promise<string | null>;
  publishUiEvent: (event: PreviewUiEvent) => void;
  log?: { warn(obj: unknown, msg?: string): void };
};

export type PreviewWakeContext = {
  /** The scheme browsers use for the proxy listener. */
  scheme: "http" | "https";
  /** The validated hostname the browser reached Dispatch by. */
  hostname: string;
  /** Set when this server cannot serve preview ports to this browser. */
  unavailable?: string;
  /**
   * Origin of the Dispatch page asking, when the request was same-origin:
   * the frame's injected helper answers that page.
   */
  controllerOrigin?: string;
};

export class PreviewService {
  private streams: PreviewStreams | null = null;

  constructor(private readonly deps: PreviewServiceDeps) {}

  /** Wired after construction: the stream service also resolves previews. */
  attachStreams(streams: PreviewStreams): void {
    this.streams = streams;
  }

  get proxy(): PreviewProxyManager | null {
    return this.deps.proxy;
  }

  // ── Agent tools ────────────────────────────────────────────────────

  async open(
    agentId: string,
    input: OpenPreviewInput
  ): Promise<OpenPreviewResult> {
    const port = validatePreviewPort(input.port);
    const title = validatePreviewTitle(input.title);
    const path = validatePreviewPath(input.path);
    const host = validatePreviewHost(input.host);
    const requestId = input.requestId?.trim() || "default";
    if (requestId.length > 200)
      throw new PreviewInputError("requestId must be at most 200 characters.");
    const agent = await this.deps.getAgent(agentId);
    if (!agent || agent.status === "archiving")
      throw new PreviewInputError(`Agent ${agentId} cannot open previews.`);
    const runnerId = await this.deps.runnerIdFor(agentId);
    if (!runnerId)
      throw new PreviewInputError("Your session has no runner to preview on.");
    const { record, created } = await this.deps.store.upsertOpen({
      agentId,
      runnerId,
      host,
      port,
      path,
      title,
    });
    let postId: string | undefined;
    let postedNew = false;
    let refreshed = false;
    if (input.postToStream !== false) {
      const posted =
        record.postRequestId === requestId &&
        record.postedBlockId !== null &&
        (await this.deps.store.blockExists(record.postedBlockId));
      if (posted) {
        // A retry of a request that already posted: never post twice.
        postId = record.postedBlockId!;
      } else {
        if (!this.streams)
          throw new Error("Posting previews is not available here.");
        if (await this.deps.store.claimPost(record.id, requestId)) {
          let block: { id: string };
          try {
            block = await this.streams.post(agentId, {
              attachments: [{ type: "preview", previewId: record.id }],
            });
          } catch (error) {
            await this.deps.store
              .releasePostClaim(record.id, requestId)
              .catch(() => {});
            throw error;
          }
          await this.deps.store.markPosted(record.id, requestId, block.id);
          postId = block.id;
          postedNew = true;
          // The new card already carries this snapshot.
          refreshed = created;
        } else {
          // Lost the claim: a concurrent call with this requestId posted (or
          // is posting) the card. Report it when it has landed.
          const current = await this.deps.store.get(record.id);
          if (
            current?.postRequestId === requestId &&
            current.postedBlockId !== null
          )
            postId = current.postedBlockId;
        }
      }
    }
    if (!refreshed && !created) await this.refresh(record);
    // A close may have raced this call: never announce a closed preview open.
    const current = (await this.deps.store.get(record.id)) ?? record;
    if (current.status === "open")
      this.deps.publishUiEvent({
        type: "preview.updated",
        preview: previewMetadata(current),
      });
    return {
      previewId: record.id,
      title: record.title,
      port: record.port,
      path: record.path,
      openUrl: previewOpenUrl(record.id),
      ...(postId ? { postId } : {}),
      posted: postedNew,
    };
  }

  /** `close_preview`: only the preview's own agent may close it. */
  async closeForAgent(
    agentId: string,
    previewId: string
  ): Promise<PreviewMetadata> {
    const record = await this.deps.store.get(previewId);
    if (!record || record.agentId !== agentId)
      throw new PreviewNotFoundError(`Preview ${previewId} not found.`);
    if (record.status === "closed") return previewMetadata(record);
    const closed = await this.deps.store.close({ id: previewId });
    await this.closed(closed, { tombstone: true });
    return previewMetadata(
      closed[0] ?? (await this.deps.store.get(previewId)) ?? record
    );
  }

  /**
   * The stored card for `{ type: "preview", previewId }` in a post or
   * update: the author must own the preview and it must be open.
   */
  async resolveAttachment(
    agentId: string,
    previewId: string
  ): Promise<ChatPreviewAttachment> {
    const record = await this.deps.store.get(previewId);
    if (!record || record.agentId !== agentId)
      throw new PreviewInputError(
        `Preview ${previewId} not found among your previews; open one with open_preview.`
      );
    if (record.status !== "open")
      throw new PreviewInputError(
        `Preview ${previewId} is closed; open it again with open_preview.`
      );
    return previewSnapshot(record);
  }

  // ── Browser reads ─────────────────────────────────────────────────

  async metadata(
    ids: readonly string[]
  ): Promise<Record<string, PreviewMetadata>> {
    const records = await this.deps.store.getMany(ids);
    return Object.fromEntries(
      records.map((record) => [record.id, previewMetadata(record)])
    );
  }

  async get(id: string): Promise<PreviewRecord | null> {
    return this.deps.store.get(id);
  }

  async currentForAgent(agentId: string): Promise<PreviewRecord | null> {
    return this.deps.store.currentPosted(agentId);
  }

  /**
   * Wake a preview for a browser: recheck the agent and placement, dial the
   * target once, then bind or reuse the listener. Null when the preview does
   * not exist.
   */
  async session(
    previewId: string,
    context: PreviewWakeContext
  ): Promise<PreviewSessionResponse | null> {
    let record = await this.deps.store.get(previewId);
    if (!record) return null;
    const unavailable = (
      status: Exclude<PreviewSessionResponse["status"], "ready">,
      reason?: string
    ): PreviewSessionResponse => ({
      status,
      preview: previewMetadata(record!),
      ...(reason ? { reason } : {}),
    });
    if (record.status === "closed") return unavailable("closed");
    const agent = await this.deps.getAgent(record.agentId);
    if (!agent || agent.status === "archiving") {
      const closed = await this.deps.store.close({ id: record.id });
      await this.closed(closed, { tombstone: false });
      record = closed[0] ?? record;
      return unavailable("closed");
    }
    if ((await this.deps.runnerIdFor(record.agentId)) !== record.runnerId)
      return unavailable("unreachable", "agent_moved");
    const proxy = this.deps.proxy;
    if (!proxy) return unavailable("proxy_unavailable", "proxy_disabled");
    if (context.unavailable)
      return unavailable("proxy_unavailable", context.unavailable);
    const target = {
      id: record.id,
      agentId: record.agentId,
      runnerId: record.runnerId,
      host: record.host,
      port: record.port,
    };
    let port: number;
    try {
      await proxy.probe(target, AbortSignal.timeout(15_000));
      ({ port } = await proxy.ensure(target, {
        controllerOrigin: context.controllerOrigin,
      }));
    } catch (error) {
      const reason = wakeFailureOf(error);
      if (!(error instanceof PreviewProxyError))
        this.deps.log?.warn(
          { err: error, previewId: record.id },
          "Preview wake failed"
        );
      const fresh = await this.deps.store.get(record.id);
      if (fresh) record = fresh;
      return unavailable(
        record.status === "closed" ? "closed" : reason,
        error instanceof Error &&
          "code" in error &&
          typeof error.code === "string"
          ? error.code
          : undefined
      );
    }
    const frameOrigin = `${context.scheme}://${formatAuthority(context.hostname, port)}`;
    const frameUrl = new URL(record.path, `${frameOrigin}/`);
    // The path was validated relative; the origin must not have moved.
    if (frameUrl.origin !== frameOrigin)
      return unavailable("blocked", "path_authority");
    return {
      status: "ready",
      frameUrl: frameUrl.href,
      frameOrigin,
      preview: previewMetadata(record),
    };
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  async closeForAgents(agentIds: readonly string[]): Promise<void> {
    if (!agentIds.length) return;
    const ids = new Set(agentIds);
    const closed = await this.deps.store.close({ agentIds: [...ids] });
    await this.closed(closed, { tombstone: false });
    // Rows already gone with their agent still have listeners to drop.
    await this.deps.proxy?.closeWhere((preview) => ids.has(preview.agentId));
  }

  async closeForRunner(runnerId: string): Promise<void> {
    const closed = await this.deps.store.close({ runnerId });
    await this.closed(closed, { tombstone: false });
    await this.deps.proxy?.closeWhere(
      (preview) => preview.runnerId === runnerId
    );
  }

  /**
   * Startup: ports a crash left `active` are quarantined, expired quarantine
   * is pruned, and previews whose agent or runner is gone are closed.
   */
  async startup(): Promise<void> {
    await this.deps.store.reconcileOrphans();
    await this.deps.store.prune();
    await this.deps.store.pruneClosed();
    const closed = await this.deps.store.close({
      orphaned: true,
      revokedRunners: true,
    });
    await this.closed(closed, { tombstone: false });
  }

  async shutdown(): Promise<void> {
    await this.deps.proxy?.shutdown();
  }

  private async closed(
    records: PreviewRecord[],
    options: { tombstone: boolean }
  ): Promise<void> {
    for (const record of records) {
      await this.deps.proxy
        ?.close(record.id, options)
        .catch((error) =>
          this.deps.log?.warn({ err: error }, "Preview teardown failed")
        );
      await this.refresh(record).catch((error) =>
        this.deps.log?.warn({ err: error }, "Preview card refresh failed")
      );
      this.deps.publishUiEvent({
        type: "preview.closed",
        previewId: record.id,
        agentId: record.agentId,
      });
    }
  }

  /** Rewrite stored cards for this preview and republish their entries. */
  private async refresh(record: PreviewRecord): Promise<void> {
    const blocks = await this.deps.store.refreshSnapshots(record);
    if (blocks.length) await this.streams?.republishBlocks(blocks);
  }
}
