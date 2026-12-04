import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import {
  RetainedRequests,
  retainMutationHandlers,
} from "../src/local/request-results.js";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "runner-requests-"));
  roots.push(root);
  return root;
}
it("returns a remembered result for the same request ID, including after restart, and rejects changed input", async () => {
  const root = await fixture();
  const run = vi.fn(async () => ({
    stdout: "answer",
    stderr: "",
    exitCode: 0,
  }));
  const first = new RetainedRequests(root);
  const input = { requestId: "one", argv: ["effect"] };
  expect(await first.result("checkout.exec", input, run)).toEqual(
    await first.result("checkout.exec", input, run)
  );
  expect(
    await new RetainedRequests(root).result("checkout.exec", input, run)
  ).toEqual({ stdout: "answer", stderr: "", exitCode: 0 });
  await expect(
    first.result("checkout.exec", { ...input, argv: ["different"] }, run)
  ).rejects.toMatchObject({ code: "conflict" });
  expect(run).toHaveBeenCalledTimes(1);
});
it("never executes an interrupted request again after process replacement", async () => {
  const root = await fixture();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const run = vi.fn(async () => {
    entered();
    return new Promise<never>(() => {});
  });
  void new RetainedRequests(root).result(
    "checkout.exec",
    { requestId: "lost" },
    run
  );
  await started;
  await expect(
    new RetainedRequests(root).result(
      "checkout.exec",
      { requestId: "lost" },
      run
    )
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  expect(run).toHaveBeenCalledTimes(1);
});
it("collects streamed command output into its receipt and creates only one terminal", async () => {
  const root = await fixture();
  const terminal = vi.fn(async () => ({
    info: { cwd: "/tmp", host: "test", user: "test" },
    channel: new PassThrough(),
  }));
  const command = vi.fn(async (_input: unknown, context: any) => {
    await context.sendOutput(
      "stdout",
      Readable.from(["hello"]),
      new AbortController().signal
    );
    return { stdout: "", stderr: "", exitCode: 0 };
  });
  const handlers = retainMutationHandlers(new RetainedRequests(root), {
    calls: { "checkout.exec": command },
    opens: { "terminal.open": terminal },
  });
  const context = {
    emit() {},
    receiveBlob: async () => {},
    signal: new AbortController().signal,
  };
  const input = { requestId: "exec", maxOutput: null } as never;
  expect(await handlers.calls["checkout.exec"]!(input, context)).toMatchObject({
    stdout: "hello",
  });
  expect(await handlers.calls["checkout.exec"]!(input, context)).toMatchObject({
    stdout: "hello",
  });
  const open = { requestId: "pty" } as never;
  const first = await handlers.opens!["terminal.open"]!(open, context);
  first.channel.destroy();
  const replay = await handlers.opens!["terminal.open"]!(open, context);
  expect(replay.info).toEqual(first.info);
  expect(terminal).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledTimes(1);
  replay.channel.resume();
});

it("keeps expired and refused request IDs from being executed again", async () => {
  const root = await fixture();
  const receipts = new RetainedRequests(root, {
    retentionMs: 0,
    maxRequestIds: 1,
  });
  const run = vi.fn(async () => "done");
  expect(
    await receipts.result("checkout.exec", { requestId: "one" }, run)
  ).toBe("done");
  await expect(
    receipts.result("checkout.exec", { requestId: "one" }, run)
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  await expect(
    receipts.result("checkout.exec", { requestId: "two" }, run)
  ).rejects.toMatchObject({ code: "busy" });
  expect(run).toHaveBeenCalledTimes(1);
});

it("does not write a late result through a closed update fence", async () => {
  const root = await fixture();
  let writable = true;
  let complete!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const receipts = new RetainedRequests(root, {
    write: () => (writable ? () => {} : null),
  });
  const run = vi.fn(async () => {
    entered();
    await new Promise<void>((resolve) => (complete = resolve));
    return "effect";
  });
  const pending = receipts.result(
    "checkout.exec",
    { requestId: "fenced" },
    run
  );
  await started;
  writable = false;
  complete();
  await expect(pending).rejects.toMatchObject({ code: "unknown_outcome" });
  writable = true;
  await expect(
    receipts.result("checkout.exec", { requestId: "fenced" }, run)
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  expect(run).toHaveBeenCalledTimes(1);
});

it("bounds retained output without allowing an oversized result to execute twice", async () => {
  const root = await fixture();
  const receipts = new RetainedRequests(root, { maxRetainedBytes: 16 });
  const run = vi.fn(async () => "x".repeat(32));
  await expect(
    receipts.result("checkout.exec", { requestId: "large" }, run)
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  await expect(
    receipts.result("checkout.exec", { requestId: "large" }, run)
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  expect(run).toHaveBeenCalledTimes(1);
});

it("retains every contract-keyed handler, including plugin apply, rather than an operation allowlist", async () => {
  const receipts = new RetainedRequests(await fixture());
  const apply = vi.fn(async () => ({ installed: true }));
  const launch = vi.fn(async () => ({ started: true }));
  const handlers = retainMutationHandlers(receipts, {
    calls: {
      "engine.plugin.apply": apply as never,
      "session.launch": launch as never,
    },
  });
  const context = { emit() {}, receiveBlob: async () => {} };
  const input = {
    requestId: "plugin",
    engine: "codex",
    plugin: "test",
    action: "install",
  } as never;
  await handlers.calls["engine.plugin.apply"]!(input, context);
  await handlers.calls["engine.plugin.apply"]!(input, context);
  expect(apply).toHaveBeenCalledTimes(1);
  const request = { launchId: "launch", session: "one" } as never;
  await handlers.calls["session.launch"]!(request, context);
  await handlers.calls["session.launch"]!(request, context);
  await handlers.calls["session.launch"]!(
    { launchId: "launch", session: "two" } as never,
    context
  );
  expect(launch).toHaveBeenCalledTimes(2);
});

it("uses the contract compound key and session namespace, independent of a transfer's blob ID", async () => {
  const receipts = new RetainedRequests(await fixture());
  const run = vi.fn(async () => ({ path: "/tmp/file" }));
  await receipts.result(
    "files.put",
    {
      session: "one",
      name: "f",
      digest: "hash",
      size: 4,
      blob: "transfer-one",
    },
    run
  );
  await receipts.result(
    "files.put",
    {
      session: "one",
      name: "f",
      digest: "hash",
      size: 4,
      blob: "transfer-two",
    },
    run
  );
  await receipts.result(
    "files.put",
    {
      session: "two",
      name: "f",
      digest: "hash",
      size: 4,
      blob: "transfer-three",
    },
    run
  );
  expect(run).toHaveBeenCalledTimes(2);
});

it("does not retain inline command output above the existing 32 MiB collection ceiling", async () => {
  const command = vi.fn(async () => ({
    stdout: "x".repeat(32 * 1024 * 1024 + 1),
    stderr: "",
    exitCode: 0,
  }));
  const handlers = retainMutationHandlers(
    new RetainedRequests(await fixture()),
    { calls: { "checkout.exec": command } }
  );
  const input = { requestId: "oversized-inline", maxOutput: null } as never;
  const context = { emit() {}, receiveBlob: async () => {} };
  await expect(
    handlers.calls["checkout.exec"]!(input, context)
  ).rejects.toMatchObject({ code: "too_large" });
  await expect(
    handlers.calls["checkout.exec"]!(input, context)
  ).rejects.toMatchObject({ code: "too_large" });
  expect(command).toHaveBeenCalledTimes(1);
});

it("registers and drains file transfers before durable intent awaits, including receipt replays", async () => {
  const run = vi.fn(async (input: any, context: any) => {
    let value = "";
    await context.receiveBlob(
      input.blob,
      new Writable({
        write(chunk, _, done) {
          value += chunk.toString();
          done();
        },
      })
    );
    expect(value).toBe("body");
    return { path: "/tmp/file" };
  });
  const receiveBlob = vi.fn(
    (_id, sink) =>
      new Promise<void>((resolve, reject) => {
        sink.once("end", resolve).once("error", reject);
        queueMicrotask(() => sink.end("body"));
      })
  );
  const handlers = retainMutationHandlers(
    new RetainedRequests(await fixture()),
    { calls: { "files.put": run as never } }
  );
  const input = {
    session: "one",
    name: "file",
    digest: "hash",
    size: 4,
    blob: "upload:one",
  } as never;
  const context = { emit() {}, receiveBlob };
  const first = handlers.calls["files.put"]!(input, context);
  expect(receiveBlob).toHaveBeenCalledTimes(1);
  await first;
  await handlers.calls["files.put"]!(
    {
      session: "one",
      name: "file",
      digest: "hash",
      size: 4,
      blob: "upload:two",
    } as never,
    context
  );
  expect(receiveBlob).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(1);
});

it("retains protected-update acknowledgements across the operation's own fence transition", async () => {
  let writable = true;
  const write = vi.fn(() => (writable ? () => {} : null));
  const run = vi.fn(async () => {
    writable = false;
    return { state: "fenced" };
  });
  const receipts = new RetainedRequests(await fixture(), { write });
  const input = { attempt: "update", retained: true };
  expect(await receipts.result("update.fence", input, run)).toEqual({
    state: "fenced",
  });
  expect(await receipts.result("update.fence", input, run)).toEqual({
    state: "fenced",
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

it("preserves request-ID receipt identity when replacing the earlier exec/terminal dispatcher", async () => {
  const root = await fixture();
  const input = { requestId: "prior", argv: ["once"] };
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const key = hash("checkout.exec\0prior");
  const fingerprint = hash(
    JSON.stringify({ argv: ["once"], requestId: "prior" })
  );
  const finishedAt = Date.now();
  const body = JSON.stringify({
    value: { stdout: "saved", stderr: "", exitCode: 0 },
  });
  const name = `${finishedAt}-${Buffer.byteLength(body)}-${key}.json`;
  await mkdir(join(root, "request-results", "results"), { recursive: true });
  await writeFile(
    join(root, "request-results", key + ".json"),
    JSON.stringify({ fingerprint, finishedAt, result: name })
  );
  await writeFile(join(root, "request-results", "results", name), body);
  const run = vi.fn(async () => ({
    stdout: "duplicate",
    stderr: "",
    exitCode: 0,
  }));
  expect(
    await new RetainedRequests(root).result("checkout.exec", input, run)
  ).toEqual({ stdout: "saved", stderr: "", exitCode: 0 });
  expect(run).not.toHaveBeenCalled();
});
