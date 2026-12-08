import { createMcpEndpoint } from "./mcp-endpoint.js";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";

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
    /** Launches wait for tools, while health and update traffic stay independent. */
    async origin(timeoutMs = 10_000): Promise<string> {
      const unavailable = () =>
        new RunnerCallError({
          code: "unavailable",
          message:
            "Runner-local agent tools could not become ready. Retry shortly.",
        });
      if (cancellation.signal.aborted) throw unavailable();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancelled: () => void = () => {};
      try {
        return await Promise.race([
          startup.then(() => {
            if (!endpoint || cancellation.signal.aborted) throw unavailable();
            return endpoint.origin;
          }),
          new Promise<never>((_resolve, reject) => {
            cancelled = () => reject(unavailable());
            cancellation.signal.addEventListener("abort", cancelled, {
              once: true,
            });
            timer = setTimeout(() => reject(unavailable()), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        cancellation.signal.removeEventListener("abort", cancelled);
      }
    },
    stop() {
      return (stopping ??= (async () => {
        cancellation.abort();
        await startup;
        await endpoint?.close();
      })());
    },
  };
}
