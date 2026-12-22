/**
 * `/api/v1/previews/*`: the non-waking metadata read, the waking session
 * endpoint, the shareable `/open` navigation and the dev-stack cookie.
 *
 * `/session`, `/open` and `/dev-session` carry `previewBrowserAuth`: the
 * global auth hook skips them and they authenticate here with explicit
 * browser credentials only (never `Authorization`), so a signed-out `/open`
 * becomes a login redirect instead of a JSON 401.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPreviewId, type PreviewSessionResponse } from "@dispatch/shared";
import { canonicalHostname } from "../previews/header-hygiene.js";
import { isControllerOrigin } from "../previews/helper-injection.js";
import type { PreviewService } from "../previews/service.js";
import type {
  PreviewAuthResult,
  PreviewSessionAuth,
} from "../previews/session-auth.js";
import { terminalOriginAllowed } from "./human-terminals.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Preview browser routes authenticate themselves (see routes/previews.ts). */
    previewBrowserAuth?: boolean;
  }
}

export type PreviewRouteDeps = {
  previews: PreviewService;
  auth: Pick<
    PreviewSessionAuth,
    "authenticate" | "mode" | "setDevCookie" | "hasDevCookie"
  >;
  /** Whether Dispatch itself serves TLS (proxy listeners match it). */
  tls: boolean;
  /** Set when TLS terminates in front of Dispatch (proxy ports unreachable). */
  externalTls?: boolean;
  devStack?: boolean;
};

const BATCH_MAX = 50;

function noStore(reply: FastifyReply): FastifyReply {
  return reply
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer");
}

function wantsHtml(request: FastifyRequest): boolean {
  return /\btext\/html\b/i.test(String(request.headers.accept ?? ""));
}

function isPrefetch(request: FastifyRequest): boolean {
  const purpose = [
    request.headers["sec-purpose"],
    request.headers.purpose,
    request.headers["x-purpose"],
    request.headers["x-moz"],
  ]
    .flat()
    .filter(Boolean)
    .join(",")
    .toLowerCase();
  return /prefetch|prerender|preview/.test(purpose);
}

/** The hostname this browser reached Dispatch by, validated and canonical. */
export function requestHostname(request: FastifyRequest): string | null {
  const raw = request.headers.host;
  if (typeof raw !== "string" || !/^[A-Za-z0-9.\-:[\]]+$/.test(raw))
    return null;
  let url: URL;
  try {
    url = new URL(`http://${raw}/`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== "/") return null;
  return canonicalHostname(url.hostname);
}

/** Why this browser cannot reach proxy ports, if it cannot. */
function transportProblem(
  request: FastifyRequest,
  deps: PreviewRouteDeps
): string | undefined {
  if (deps.externalTls) return "external_tls";
  if (deps.tls) return undefined;
  // Plain-HTTP Dispatch reached over HTTPS: TLS ends in front of it, and
  // the proxy's ephemeral ports are not behind that terminator.
  const forwarded = String(request.headers["x-forwarded-proto"] ?? "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  if (request.protocol === "https" || forwarded === "https")
    return "external_tls";
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin.startsWith("https:"))
    return "external_tls";
  return undefined;
}

/**
 * The Dispatch page origin behind a same-origin browser request, for the
 * preview's injected helper to trust. Only an exact match of this request's
 * own scheme and Host counts: a page on another port of the same host
 * (another preview, the app itself) never qualifies.
 */
export function controllerOriginOf(
  request: Pick<FastifyRequest, "protocol" | "headers">
): string | undefined {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (typeof origin !== "string" || typeof host !== "string") return undefined;
  if (origin !== `${request.protocol}://${host.toLowerCase()}`)
    return undefined;
  return isControllerOrigin(origin) ? origin : undefined;
}

function authorizationOf(request: FastifyRequest) {
  return request.headers.authorization;
}

export async function registerPreviewRoutes(
  app: FastifyInstance,
  deps: PreviewRouteDeps
): Promise<void> {
  const { previews } = deps;
  const devStack = () =>
    deps.devStack ?? process.env.DISPATCH_DEV_STACK === "1";
  const originAllowed = (request: FastifyRequest) =>
    terminalOriginAllowed(
      request.headers.origin,
      request.headers.host,
      request.protocol,
      devStack()
    );

  /**
   * Authenticate a preview browser route. In a passwordless dev stack an
   * origin-checked POST may mint the dev cookie on the way.
   */
  async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    options: { mintDevCookie: boolean }
  ): Promise<PreviewAuthResult> {
    const headers = {
      cookie: request.headers.cookie,
      authorization: authorizationOf(request),
    };
    const result = await deps.auth.authenticate(headers);
    if (
      !result.ok &&
      result.code === "dev_session_required" &&
      options.mintDevCookie &&
      originAllowed(request)
    ) {
      deps.auth.setDevCookie(reply, request.protocol === "https");
      return { ok: true, kind: "dev", tag: "dev:minted" };
    }
    return result;
  }

  async function wake(
    request: FastifyRequest,
    id: string,
    options: { controller: boolean }
  ): Promise<PreviewSessionResponse | null> {
    const hostname = requestHostname(request);
    if (!hostname) return null;
    // An authenticated browser reached Dispatch by this name; its proxy
    // listeners accept it too.
    previews.proxy?.allowHostname(hostname);
    return previews.session(id, {
      scheme: deps.tls ? "https" : "http",
      hostname,
      unavailable: transportProblem(request, deps),
      controllerOrigin: options.controller
        ? controllerOriginOf(request)
        : undefined,
    });
  }

  // Non-waking, authoritative batch read (ordinary API auth).
  app.get<{ Querystring: { ids?: string } }>(
    "/api/v1/previews",
    async (request, reply) => {
      noStore(reply);
      const ids = [
        ...new Set(
          String(request.query.ids ?? "")
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        ),
      ];
      if (ids.length > BATCH_MAX)
        return reply
          .code(400)
          .send({ error: `At most ${BATCH_MAX} ids per request.` });
      return { previews: await previews.metadata(ids.filter(isPreviewId)) };
    }
  );

  app.post(
    "/api/v1/previews/dev-session",
    { config: { previewBrowserAuth: true } },
    async (request, reply) => {
      noStore(reply);
      if (authorizationOf(request) !== undefined)
        return reply.code(403).send({ error: "Use the browser." });
      if ((await deps.auth.mode()) !== "dev")
        return reply.code(404).send({ error: "Not a passwordless dev stack." });
      if (!originAllowed(request))
        return reply
          .code(403)
          .send({ error: "Same-origin browser request required." });
      if (
        !deps.auth.hasDevCookie({
          cookie: request.headers.cookie,
        })
      )
        deps.auth.setDevCookie(reply, request.protocol === "https");
      return { ok: true };
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/previews/:id/session",
    { config: { previewBrowserAuth: true } },
    async (request, reply) => {
      noStore(reply);
      const auth = await authenticate(request, reply, { mintDevCookie: true });
      if (!auth.ok && auth.code !== "password_required")
        return reply.code(auth.status).send({
          error:
            auth.code === "bearer_refused"
              ? "Previews open in the browser only."
              : "Sign in to open previews.",
          code: auth.code,
        });
      if (!isPreviewId(request.params.id))
        return reply.code(404).send({ error: "Preview not found." });
      if (!auth.ok) {
        // Passwordless LAN: never expose runner ports until a password is set.
        const record = await previews.metadata([request.params.id]);
        const preview = record[request.params.id];
        if (!preview)
          return reply.code(404).send({ error: "Preview not found." });
        return {
          status: preview.status === "closed" ? "closed" : "proxy_unavailable",
          preview,
          reason: "password_required",
        } satisfies PreviewSessionResponse;
      }
      // The page asking will frame the preview: its helper answers it.
      const result = await wake(request, request.params.id, {
        controller: true,
      });
      if (!result) return reply.code(404).send({ error: "Preview not found." });
      return result;
    }
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/previews/:id/open",
    { config: { previewBrowserAuth: true } },
    async (request, reply) => {
      noStore(reply);
      const id = request.params.id;
      // Navigations only: a HEAD or speculative load never wakes anything.
      if (request.method === "HEAD")
        return reply.code(405).header("Allow", "GET").send();
      if (isPrefetch(request))
        return reply.code(403).send({ error: "Prefetch is not served." });
      const html = wantsHtml(request);
      const auth = await authenticate(request, reply, { mintDevCookie: false });
      if (!auth.ok) {
        if (auth.code === "session_required" && html)
          return reply.redirect(
            `/login?next=${encodeURIComponent(`/api/v1/previews/${encodeURIComponent(id)}/open`)}`,
            302
          );
        if (auth.code === "dev_session_required" && html)
          return reply.redirect(`/preview-open/${encodeURIComponent(id)}`, 302);
        return reply.code(auth.status).send({
          error:
            auth.code === "password_required"
              ? "Set a Dispatch password to open previews."
              : auth.code === "bearer_refused"
                ? "Previews open in the browser only."
                : "Sign in to open previews.",
          code: auth.code,
        });
      }
      if (!isPreviewId(id))
        return reply.code(404).send({ error: "Preview not found." });
      // A top-level open has no framing Dispatch page to trust.
      const result = await wake(request, id, { controller: false });
      if (!result) return reply.code(404).send({ error: "Preview not found." });
      if (result.status !== "ready") {
        const status = result.status === "closed" ? 410 : 503;
        return reply.code(status).send({
          error: `Preview unavailable: ${result.status}`,
          status: result.status,
          ...("reason" in result && result.reason
            ? { reason: result.reason }
            : {}),
        });
      }
      // The redirect must land exactly on the proxy origin we bound.
      const target = new URL(result.frameUrl);
      if (target.origin !== result.frameOrigin)
        return reply.code(502).send({ error: "Preview redirect refused." });
      return reply.redirect(target.href, 302);
    }
  );
}
