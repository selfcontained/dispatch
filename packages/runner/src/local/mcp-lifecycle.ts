import { createMcpEndpoint } from "./mcp-endpoint.js";

/** Startup stays independent of control traffic, but stop drains every startup
 * effect before returning, including aborted persistence and socket cleanup. */
export function startMcpEndpoint(
  options: Parameters<typeof createMcpEndpoint>[0],
  hooks: {
    ready(endpoint: Awaited<ReturnType<typeof createMcpEndpoint>>): void;
    failed(error: unknown): void;
  },
  factory: typeof createMcpEndpoint = createMcpEndpoint
) {
  const cancellation = new AbortController();
  let endpoint: Awaited<ReturnType<typeof createMcpEndpoint>> | undefined;
  let stopping: Promise<void> | undefined;
  const startup = Promise.resolve()
    .then(() => {
      cancellation.signal.throwIfAborted();
      return factory({ ...options, signal: cancellation.signal });
    })
    .then(async (created) => {
      if (cancellation.signal.aborted) {
        await created.close();
        return;
      }
      endpoint = created;
      hooks.ready(created);
    })
    .catch((error) => {
      if (!cancellation.signal.aborted) hooks.failed(error);
    });
  return {
    stop() {
      return (stopping ??= (async () => {
        cancellation.abort();
        await startup;
        await endpoint?.close();
      })());
    },
  };
}
