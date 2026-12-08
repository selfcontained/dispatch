import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  createMcpEndpoint,
  persistMcpPort,
  McpRelay,
} from "../src/local/mcp-endpoint.js";
import { startMcpEndpoint } from "../src/local/mcp-lifecycle.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(["before", "after"] as const)(
  "stop drains %s port publication and leaves absent or complete state",
  async (phase) => {
    const root = await mkdtemp(path.join(tmpdir(), "mcp-stop-"));
    const stateFile = path.join(root, "port");
    const entered = deferred();
    const release = deferred();
    let writes = 0;
    const ready = vi.fn();
    const failed = vi.fn();
    const lifecycle = startMcpEndpoint(
      { stateFile },
      { ready, failed },
      (options) =>
        createMcpEndpoint(options, async (file, port, signal) => {
          if (phase === "after") {
            await persistMcpPort(file, port, signal);
            writes++;
          }
          entered.resolve();
          await release.promise;
          signal?.throwIfAborted();
          if (phase === "before") {
            await persistMcpPort(file, port, signal);
            writes++;
          }
        })
    );
    try {
      await entered.promise;
      let stopped = false;
      const stopping = lifecycle.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      release.resolve();
      await stopping;
      const completedWrites = writes;
      await Promise.resolve();
      await lifecycle.stop();
      expect(writes).toBe(completedWrites);
      expect(ready).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual(phase === "before" ? [] : ["port"]);
      if (phase === "after") {
        const port = Number(await readFile(stateFile, "utf8"));
        expect(port).toBeGreaterThan(0);
        expect(port).toBeLessThanOrEqual(65535);
        expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
      }
    } finally {
      release.resolve();
      await lifecycle.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it("stop awaits a late startup result and its asynchronous close", async () => {
  const startup = deferred<Awaited<ReturnType<typeof createMcpEndpoint>>>();
  const closing = deferred();
  const closeStarted = deferred();
  const ready = vi.fn();
  const failed = vi.fn();
  const lifecycle = startMcpEndpoint(
    {},
    { ready, failed },
    () => startup.promise
  );
  await Promise.resolve();
  let stopped = false;
  const stopping = lifecycle.stop().then(() => {
    stopped = true;
  });
  startup.resolve({
    origin: "http://127.0.0.1:1",
    relay: new McpRelay(),
    close: async () => {
      closeStarted.resolve();
      await closing.promise;
    },
  });
  await closeStarted.promise;
  expect(stopped).toBe(false);
  closing.resolve();
  await stopping;
  expect(ready).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it("launch readiness waits for publication and returns the endpoint origin", async () => {
  const startup = deferred<Awaited<ReturnType<typeof createMcpEndpoint>>>();
  const lifecycle = startMcpEndpoint(
    {},
    { ready() {}, failed() {} },
    () => startup.promise
  );
  let completed = false;
  const waiting = lifecycle.origin().then((origin) => {
    completed = true;
    return origin;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  startup.resolve({
    origin: "http://127.0.0.1:12345",
    relay: new McpRelay(),
    close: async () => {},
  });
  try {
    await expect(waiting).resolves.toBe("http://127.0.0.1:12345");
  } finally {
    await lifecycle.stop();
  }
});

it.each(["failed", "timeout", "stop"] as const)(
  "launch readiness rejects %s without hanging",
  async (reason) => {
    vi.useFakeTimers();
    const startup = deferred<Awaited<ReturnType<typeof createMcpEndpoint>>>();
    const lifecycle = startMcpEndpoint({}, { ready() {}, failed() {} }, () =>
      reason === "failed"
        ? Promise.reject(new Error("listen failed"))
        : startup.promise
    );
    try {
      const rejected = expect(lifecycle.origin(50)).rejects.toMatchObject({
        code: "unavailable",
      });
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(50);
      if (reason === "stop") void lifecycle.stop();
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      startup.resolve({
        origin: "http://127.0.0.1:12345",
        relay: new McpRelay(),
        close: async () => {},
      });
      await lifecycle.stop();
      vi.useRealTimers();
    }
  }
);
