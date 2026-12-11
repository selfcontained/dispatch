import { fencedError, type WriteFence } from "./fence.js";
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

/** Built-in probation starts no endpoint. Startup is a fenced write, so an
 * update waits for port publication and conflict recovery before backing up. */
export function fencedMcpEndpoint(
  fence: WriteFence,
  options: Parameters<typeof startMcpEndpoint>[0],
  hooks: Parameters<typeof startMcpEndpoint>[1],
  factory: typeof createMcpEndpoint = createMcpEndpoint
) {
  let lifecycle: ReturnType<typeof startMcpEndpoint> | undefined;
  let release: (() => void) | undefined;
  let stopped = false;
  return {
    start() {
      if (stopped || lifecycle) return;
      const admitted = fence.enter("mcp.start");
      if (!admitted) return;
      release = admitted;
      lifecycle = startMcpEndpoint(
        options,
        {
          ready(endpoint) {
            try {
              hooks.ready(endpoint);
            } finally {
              admitted();
            }
          },
          failed(error) {
            try {
              hooks.failed(error);
            } finally {
              admitted();
            }
          },
        },
        factory
      );
    },
    origin(timeoutMs?: number) {
      if (fence.frozen) return Promise.reject(fencedError());
      if (!lifecycle)
        return Promise.reject(
          new RunnerCallError({
            code: "unavailable",
            message: "Runner-local agent tools are not running. Retry shortly.",
          })
        );
      return lifecycle.origin(timeoutMs);
    },
    async stop() {
      stopped = true;
      try {
        await lifecycle?.stop();
      } finally {
        release?.();
      }
    },
  };
}
