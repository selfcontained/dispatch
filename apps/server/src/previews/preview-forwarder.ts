/**
 * Glue between the browser listener, header hygiene and the stream-only
 * client: a `BrowserHandler` that validates, authenticates and forwards one
 * preview target. Repo-agnostic; authentication is injected.
 */
import type {
  BrowserHandler,
  BrowserRequest,
  Denial,
} from "./browser-listener.js";
import {
  buildDownstreamResponseHeaders,
  buildUpstreamRequestHeaders,
  checkFetchPolicy,
  checkServiceWorker,
  validateListenerHost,
  type PreviewTarget,
} from "./header-hygiene.js";
import {
  helperTag,
  HELPER_PATH,
  injectedResponseHeaders,
  injectHelper,
  isDocumentNavigation,
  planInjection,
  restrictAcceptEncoding,
} from "./helper-injection.js";
import { getHeader } from "./http1.js";
import {
  StreamHttpError,
  type StreamHttpClient,
} from "./stream-http-client.js";

export interface PreviewForwarderOptions {
  client: StreamHttpClient;
  target: PreviewTarget;
  /** Names/IPs the browser may use to reach this listener (read per request). */
  allowedHostnames:
    | readonly string[]
    | ReadonlySet<string>
    | (() => readonly string[] | ReadonlySet<string>);
  /** The listener's bound port (read lazily: it is known only after bind). */
  listenerPort: () => number;
  /**
   * Async session check run after Host and Fetch Metadata policy, before any
   * byte is forwarded. Return a denial (e.g. 401/403) to refuse.
   */
  authenticate?: (
    request: BrowserRequest,
    context: { proxyOrigin: string }
  ) => Promise<Denial | null> | Denial | null;
  /**
   * Dispatch's preview helper, injected into the HTML documents this
   * listener forwards (see helper-injection.ts). Omit to forward untouched.
   */
  helper?: {
    /** The current `dispatch-preview.js` bytes; null when unavailable. */
    script: () => Buffer | null;
    /** Dispatch page origins the helper may answer (read per document). */
    controllerOrigins: () => readonly string[];
  };
  onError?: (error: unknown, context: string) => void;
}

const proxyOrigins = new WeakMap<BrowserRequest, string>();

function deny(status: number): Denial {
  return {
    status,
    headers: [
      ["Cache-Control", "no-store"],
      ["Content-Type", "text/plain; charset=utf-8"],
    ],
  };
}

function helperResponse(method: string, script: Buffer | null): Denial {
  if (!script || (method !== "GET" && method !== "HEAD")) return deny(404);
  return {
    status: 200,
    headers: [
      ["Cache-Control", "no-store"],
      ["Content-Type", "text/javascript; charset=utf-8"],
      ["X-Content-Type-Options", "nosniff"],
    ],
    body: script,
  };
}

function errorResponse(error: unknown): Denial {
  const status =
    error instanceof StreamHttpError &&
    error.status >= 400 &&
    error.status < 600
      ? error.status
      : 502;
  return deny(status);
}

export function createPreviewForwarder(
  options: PreviewForwarderOptions
): BrowserHandler {
  const { client, target } = options;
  return {
    async authorize(request) {
      const host = validateListenerHost(getHeader(request.headers, "host"), {
        port: options.listenerPort(),
        allowedHostnames:
          typeof options.allowedHostnames === "function"
            ? options.allowedHostnames()
            : options.allowedHostnames,
        scheme: request.secure ? "https" : "http",
      });
      if (!host.ok) return deny(host.status);
      const proxyOrigin = `${request.secure ? "https" : "http"}://${host.authority}`;
      const serviceWorker = checkServiceWorker(request.headers);
      if (!serviceWorker.ok) return deny(serviceWorker.status);
      const fetchPolicy = checkFetchPolicy({
        method: request.method,
        headers: request.headers,
        proxyOrigin,
        webSocket: request.webSocket,
      });
      if (!fetchPolicy.ok) return deny(fetchPolicy.status);
      const denial = await options.authenticate?.(request, { proxyOrigin });
      if (denial) return denial;
      proxyOrigins.set(request, proxyOrigin);
      return null;
    },

    async onHttpRequest(exchange) {
      const { request } = exchange;
      const proxyOrigin = proxyOrigins.get(request);
      if (!proxyOrigin) return exchange.respond(deny(403));
      const { helper } = options;
      // The helper's own path is the listener's: it never reaches the app.
      if (helper && request.target.split("?", 1)[0] === HELPER_PATH)
        return exchange.respond(
          helperResponse(request.method.toUpperCase(), helper.script())
        );
      const origins = helper?.controllerOrigins() ?? [];
      const inject =
        helper !== undefined &&
        origins.length > 0 &&
        isDocumentNavigation(request.method, request.headers) &&
        helper.script() !== null;
      const upstreamHeaders = buildUpstreamRequestHeaders(request.headers, {
        target,
        proxyOrigin,
      });
      let response;
      try {
        response = await client.request(
          {
            method: request.method,
            target: request.target,
            headers: inject
              ? restrictAcceptEncoding(upstreamHeaders)
              : upstreamHeaders,
            body: request.bodyLength === 0 ? null : request.body,
            bodyLength: request.bodyLength,
          },
          request.signal
        );
      } catch (error) {
        options.onError?.(error, "http");
        if (request.signal.aborted) return;
        return exchange.respond(errorResponse(error));
      }
      const headers = buildDownstreamResponseHeaders(response.headers, {
        target,
        proxyOrigin,
      });
      const plan = inject ? planInjection(response) : null;
      if (plan) {
        await exchange.respond({
          status: response.status,
          statusText: response.statusText,
          headers: injectedResponseHeaders(headers),
          body: injectHelper(response.body, plan, helperTag(origins)),
          bodyLength: null,
        });
        return;
      }
      await exchange.respond({
        status: response.status,
        statusText: response.statusText,
        headers,
        body: response.body,
        bodyLength: response.bodyLength,
      });
    },

    async onWsUpgrade(exchange) {
      const { request } = exchange;
      const proxyOrigin = proxyOrigins.get(request);
      if (!proxyOrigin) return exchange.reject(deny(403));
      let upstream;
      try {
        upstream = await client.upgradeWebSocket(
          {
            target: request.target,
            headers: buildUpstreamRequestHeaders(request.headers, {
              target,
              proxyOrigin,
              webSocket: true,
            }),
          },
          request.signal
        );
      } catch (error) {
        options.onError?.(error, "upgrade");
        return exchange.reject(errorResponse(error));
      }
      const headers = buildDownstreamResponseHeaders(upstream.headers, {
        target,
        proxyOrigin,
        webSocket: true,
      });
      if (upstream.status === 101 && "stream" in upstream) {
        if (request.signal.aborted) {
          upstream.stream.destroy();
          return;
        }
        exchange.accept({
          headers,
          stream: upstream.stream,
          head: upstream.head,
        });
        return;
      }
      if ("body" in upstream)
        await exchange.reject({
          status: upstream.status,
          statusText: upstream.statusText,
          headers,
          body: upstream.body,
          bodyLength: upstream.bodyLength,
        });
    },
  };
}
