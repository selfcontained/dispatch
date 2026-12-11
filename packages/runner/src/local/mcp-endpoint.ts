import {
  RUNNER_PRODUCT,
  RUNNER_COMMAND,
} from "@dispatch/runner-protocol/distribution";
/** Tool-agnostic loopback relay. Authorization and placement belong to the controller. */
import { createServer, type ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  UpcallFailure,
  type UpcallSender,
} from "@dispatch/runner-client/transport/local-socket";
import {
  MAX_UPCALL_BODY_BYTES,
  MAX_UPCALLS,
  type AgentMcpInput,
} from "@dispatch/runner-protocol/contract";

type Sender = Pick<UpcallSender, "request">;
export class McpRelay {
  private sender?: Sender;
  private waiters = new Set<() => void>();
  private active = 0;
  constructor(private clock = { setTimeout, clearTimeout }) {}
  connect(sender: Sender) {
    this.sender = sender;
    for (const wake of [...this.waiters]) wake();
    return () => {
      if (this.sender === sender) this.sender = undefined;
    };
  }
  private available(signal: AbortSignal): Promise<Sender> {
    if (signal.aborted) return Promise.reject(new Error("Cancelled"));
    if (this.sender) return Promise.resolve(this.sender);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.clock.clearTimeout(timer);
        this.waiters.delete(wake);
        signal.removeEventListener("abort", cancel);
      };
      const wake = () => {
        if (this.sender) {
          cleanup();
          resolve(this.sender);
        }
      };
      const cancel = () => {
        cleanup();
        reject(new Error("Cancelled"));
      };
      const timer = this.clock.setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `${RUNNER_PRODUCT} is not reachable from this runner. Retry shortly.`
          )
        );
      }, 60_000);
      this.waiters.add(wake);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  async relay(
    input: AgentMcpInput,
    response: ServerResponse,
    signal: AbortSignal
  ) {
    let envelope: { id?: unknown; method?: string } = {};
    try {
      envelope = JSON.parse(input.body) ?? {};
    } catch {
      /* controller handles invalid JSON */
    }
    const error = (status: number, code: string, message: string) => {
      if (response.headersSent) {
        response.destroy(new Error(message));
        return;
      }
      response.writeHead(status, {
        "content-type": "application/json",
        ...(status === 503 ? { "retry-after": "1" } : {}),
      });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: envelope.id ?? null,
          error: { code: -32000, message, data: { code } },
        })
      );
    };
    if (this.active >= MAX_UPCALLS) {
      error(
        503,
        `${RUNNER_COMMAND}_unreachable`,
        "Runner tool queue is full. Retry shortly."
      );
      return;
    }
    this.active++;
    try {
      for (let attempt = 0; ; attempt++) {
        const sender = await this.available(signal);
        // The stream can open before the response-head promise callback runs.
        let start!: () => void;
        const headReady = new Promise<void>((resolve) => {
          start = resolve;
        });
        const sink = new Writable({
          write(chunk, _, done) {
            void headReady.then(() => {
              if (response.write(chunk)) done();
              else response.once("drain", done);
            });
          },
        });
        sink.on("error", () => {});
        try {
          const result = await sender.request(input, sink, signal);
          response.writeHead(result.head.status, {
            "content-type": result.head.contentType,
          });
          start();
          await result.finished;
          response.end();
          return;
        } catch (failure) {
          start();
          if (
            failure instanceof UpcallFailure &&
            failure.delivery !== "failed"
          ) {
            if (this.sender === sender) this.sender = undefined;
            const safe =
              envelope.method === "initialize" ||
              envelope.method === "tools/list" ||
              envelope.method === "ping" ||
              (typeof envelope.method === "string" &&
                envelope.id === undefined);
            if (
              !response.headersSent &&
              (failure.delivery === "not_sent" || (safe && attempt === 0))
            )
              continue;
            error(
              502,
              "outcome_unknown",
              `The connection to ${RUNNER_PRODUCT} dropped while this call ran. It may have completed; check before retrying.`
            );
          } else if (failure instanceof UpcallFailure) {
            const status =
              {
                unauthenticated: 401,
                forbidden: 403,
                not_found: 404,
                too_large: 413,
              }[
                failure.code as
                  | "unauthenticated"
                  | "forbidden"
                  | "not_found"
                  | "too_large"
              ] ?? 503;
            error(status, failure.code, failure.message);
          } else throw failure;
          return;
        }
      }
    } catch (failure) {
      error(
        503,
        `${RUNNER_COMMAND}_unreachable`,
        failure instanceof Error
          ? failure.message
          : `${RUNNER_PRODUCT} is unreachable. Retry shortly.`
      );
    } finally {
      this.active--;
    }
  }
}

/** Publication is atomic even if the process is killed mid-write. */
export async function persistMcpPort(
  file: string,
  port: number,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, String(port), {
      mode: 0o600,
      flag: "wx",
      signal,
    });
    signal?.throwIfAborted();
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function createMcpEndpoint(
  options: {
    port?: number;
    signal?: AbortSignal;
    stateFile?: string;
    relay?: McpRelay;
    log?: (message: string) => void;
    onPortChanged?: (oldOrigin: string, newOrigin: string) => Promise<void>;
  } = {},
  persistPort: typeof persistMcpPort = persistMcpPort
) {
  options.signal?.throwIfAborted();
  const relay = options.relay ?? new McpRelay();
  const server = createServer(
    { headersTimeout: 30_000, requestTimeout: 30_000 },
    async (request, response) => {
      if (
        !/^\/mcp\/(?:jobs\/[0-9a-f-]{36}\/)?agt_[a-zA-Z0-9_-]+$/.test(
          request.url ?? ""
        )
      ) {
        response.writeHead(404).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed." },
            id: null,
          })
        );
        return;
      }
      const authorization = request.headers.authorization;
      if (authorization === undefined) {
        response.writeHead(401).end();
        return;
      }
      const aborter = new AbortController();
      response.once("close", () => aborter.abort());
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > MAX_UPCALL_BODY_BYTES) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        await relay.relay(
          {
            path: request.url!,
            authorization,
            body: Buffer.concat(chunks).toString(),
            contentType: request.headers["content-type"] ?? "application/json",
            accept: request.headers.accept,
            protocolVersion: request.headers["mcp-protocol-version"] as
              | string
              | undefined,
          },
          response,
          aborter.signal
        );
      } catch {
        if (!response.destroyed) response.destroy();
      }
    }
  );
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error &&
        (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
          ? reject(error)
          : resolve()
      );
      server.closeAllConnections();
    }));
  const aborted = () => {
    void close().catch(() => {});
  };
  options.signal?.addEventListener("abort", aborted, { once: true });
  try {
    let port = options.port ?? 0;
    if (options.stateFile) {
      try {
        const saved = Number(await readFile(options.stateFile, "utf8"));
        if (Number.isInteger(saved) && saved > 0 && saved <= 65535)
          port = saved;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          server.off("error", fail);
          options.signal?.removeEventListener("abort", abort);
        };
        const fail = (error: Error) => {
          cleanup();
          reject(error);
        };
        const abort = () =>
          fail(options.signal?.reason ?? new Error("Endpoint startup aborted"));
        options.signal?.throwIfAborted();
        server.once("error", fail);
        options.signal?.addEventListener("abort", abort, { once: true });
        server.listen(
          { port, host: "127.0.0.1", signal: options.signal },
          () => {
            cleanup();
            resolve();
          }
        );
      });
    let replacedPort: number | undefined;
    try {
      await listen(port);
    } catch (error) {
      if (!port || (error as NodeJS.ErrnoException).code !== "EADDRINUSE")
        throw error;
      replacedPort = port;
      await listen(0);
    }
    const address = server.address() as import("node:net").AddressInfo;
    options.signal?.throwIfAborted();
    if (replacedPort !== undefined) {
      options.log?.(
        `Runner MCP port changed from ${replacedPort} to ${address.port}. Restart affected agents to restore tools.`
      );
      try {
        await options.onPortChanged?.(
          `http://127.0.0.1:${replacedPort}`,
          `http://127.0.0.1:${address.port}`
        );
      } catch (error) {
        await close();
        throw error;
      }
    }
    options.signal?.throwIfAborted();
    if (options.stateFile)
      await persistPort(options.stateFile, address.port, options.signal);
    options.signal?.throwIfAborted();
    return {
      origin: `http://127.0.0.1:${address.port}`,
      relay,
      close: async () => {
        options.signal?.removeEventListener("abort", aborted);
        await close();
      },
    };
  } catch (error) {
    options.signal?.removeEventListener("abort", aborted);
    await close();
    throw error;
  }
}
