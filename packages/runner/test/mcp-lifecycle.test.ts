import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  createMcpEndpoint,
  persistMcpPort,
  McpRelay,
} from "../src/local/mcp-endpoint.js";
import {
  fencedMcpEndpoint,
  startMcpEndpoint,
} from "../src/local/mcp-lifecycle.js";

import { WriteFence } from "../src/local/fence.js";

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

it("frozen startup, restart and shutdown never enter the endpoint or change state bytes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mcp-frozen-"));
  const stateFile = path.join(root, "mcp-port");
  await writeFile(path.join(root, "receipt"), "rollback bytes\n");
  const factory = vi.fn(createMcpEndpoint);
  const fence = new WriteFence(true);
  const snapshot = async () =>
    Promise.all(
      (await readdir(root))
        .sort()
        .map(async (name) => [
          name,
          await readFile(path.join(root, name), "utf8"),
        ])
    );
  const before = await snapshot();
  try {
    for (const _generation of [0, 1]) {
      const hooks = { ready: vi.fn(), failed: vi.fn() };
      const lifecycle = fencedMcpEndpoint(fence, { stateFile }, hooks, factory);
      lifecycle.start();
      await expect(lifecycle.origin()).rejects.toMatchObject({
        code: "fenced",
      });
      expect(await snapshot()).toEqual(before);
      await lifecycle.stop();
      expect(await snapshot()).toEqual(before);
      expect(hooks.failed).not.toHaveBeenCalled();
    }
    // No factory call means no transient atomic temp file or conflict callback.
    expect(factory).not.toHaveBeenCalled();
  } finally {
    fence.thaw();
    await rm(root, { recursive: true, force: true });
  }
});

it("thaw starts tools, persists the port and reuses it after an ordinary restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mcp-thaw-"));
  const stateFile = path.join(root, "mcp-port");
  const fence = new WriteFence(true);
  const hooks = { ready: vi.fn(), failed: vi.fn() };
  let lifecycle = fencedMcpEndpoint(fence, { stateFile }, hooks);
  try {
    lifecycle.start();
    fence.thaw();
    lifecycle.start();
    const origin = await lifecycle.origin();
    expect(origin).toBe(
      `http://127.0.0.1:${await readFile(stateFile, "utf8")}`
    );
    lifecycle.start();
    expect(hooks.ready).toHaveBeenCalledTimes(1);
    await lifecycle.stop();
    lifecycle = fencedMcpEndpoint(fence, { stateFile }, hooks);
    lifecycle.start();
    expect(await lifecycle.origin()).toBe(origin);
    expect(await readdir(root)).toEqual(["mcp-port"]);
  } finally {
    await lifecycle.stop();
    fence.thaw();
    await rm(root, { recursive: true, force: true });
  }
});

it("freeze drains admitted endpoint publication before confirming the fence", async () => {
  const fence = new WriteFence();
  const entered = deferred();
  const release = deferred();
  const lifecycle = fencedMcpEndpoint(
    fence,
    {},
    { ready() {}, failed() {} },
    async (options) => {
      entered.resolve();
      await release.promise;
      return createMcpEndpoint(options);
    }
  );
  lifecycle.start();
  await entered.promise;
  let frozen = false;
  const freezing = fence.freeze().then(() => {
    frozen = true;
  });
  try {
    await Promise.resolve();
    expect(frozen).toBe(false);
    release.resolve();
    await freezing;
    expect(frozen).toBe(true);
    await expect(lifecycle.origin()).rejects.toMatchObject({ code: "fenced" });
  } finally {
    release.resolve();
    await lifecycle.stop();
    fence.thaw();
  }
});

it("shutdown before thaw cannot start tools and rejects origin with a typed error", async () => {
  const fence = new WriteFence(true);
  const factory = vi.fn(createMcpEndpoint);
  const lifecycle = fencedMcpEndpoint(
    fence,
    {},
    { ready() {}, failed() {} },
    factory
  );
  lifecycle.start();
  await lifecycle.stop();
  fence.thaw();
  lifecycle.start();
  await expect(lifecycle.origin()).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(factory).not.toHaveBeenCalled();
});
