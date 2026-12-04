import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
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
