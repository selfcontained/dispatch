import { fakeRunner, memoryChannel } from "./helpers/fake-runner.js";
import { placementForRunner } from "./helpers/runner-host-public.js";
import { PassThrough } from "node:stream";
import type { CallerChannel } from "@dispatch/runner-protocol/contract";
import { expect, it, vi } from "vitest";
import { CheckoutObservers } from "../src/agents/checkout-observers.js";

it("reconnects interested sessions and releases leases that stop receiving reads", async () => {
  vi.useFakeTimers();
  const listeners = new Set<(id: string) => void>();
  const ready = (id: string) => {
    for (const listener of [...listeners]) listener(id);
  };
  const open = vi.fn(async () => {
    const stream = new PassThrough();
    return {
      info: {},
      channel: {
        write() {},
        close() {
          stream.destroy();
        },
        onData(listener) {
          const data = () => listener({ changed: true });
          stream.on("data", data);
          return () => {
            stream.off("data", data);
          };
        },
        onClose(listener) {
          stream.on("close", listener);
          return () => {
            stream.off("close", listener);
          };
        },
      } satisfies CallerChannel<"checkout.watch">,
      stream,
    };
  });
  const changed = vi.fn();
  const remote = {
    onConnectionChange(listener: (id: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open,
  };
  const observers = new CheckoutObservers(
    () => ({ local: undefined, remote: remote as never }),
    changed
  );
  const agent = {
    id: "author",
    cwd: "/runner/checkout",
    placement: placementForRunner("alpha"),
    worktreePath: null,
    workspacePath: null,
    baseBranch: null,
  };
  try {
    observers.observe(agent);
    observers.observe(agent);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]).toEqual([
      "alpha",
      "checkout.watch",
      { target: { session: "author", checkout: "current" } },
      undefined,
    ]);
    const channel = (await open.mock.results[0]!.value).stream;
    channel.write(JSON.stringify({ changed: true }) + "\n");
    channel.write(JSON.stringify({ changed: true }) + "\n");
    await vi.advanceTimersByTimeAsync(150);
    expect(changed.mock.calls).toEqual([["author"]]);
    ready("beta");
    expect(channel.destroyed).toBe(false);
    ready("alpha");
    expect(channel.destroyed).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    observers.observe(agent);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = (await open.mock.results[1]!.value).stream;
    await vi.advanceTimersByTimeAsync(95_000);
    expect(replacement.destroyed).toBe(true);
    ready("alpha");
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    observers.close();
    vi.useRealTimers();
  }
  expect(listeners.size).toBe(0);
});

it("watches local sessions through memory streams and renews only one lease per session", async () => {
  vi.useFakeTimers();
  const fake = fakeRunner({ now: () => Date.now() });
  const channels: Array<ReturnType<typeof memoryChannel>> = [];
  fake.stream("checkout.watch", () => {
    const channel = memoryChannel();
    channels.push(channel);
    return { info: {}, channel: channel.client };
  });
  const changed = vi.fn();
  const observers = new CheckoutObservers(
    () => ({ child: () => fake.runner }),
    changed
  );
  const agent = (id: string) => ({
    id,
    cwd: "/fixture/checkout",
    worktreePath: null,
    workspacePath: null,
    baseBranch: null,
  });
  try {
    observers.observe(agent("author"));
    observers.observe(agent("author"));
    observers.observe(agent("reviewer"));
    await vi.advanceTimersByTimeAsync(0);
    expect(channels).toHaveLength(2);
    expect(fake.calls.map((call) => call.input)).toEqual([
      { target: { session: "author", checkout: "current" } },
      { target: { session: "reviewer", checkout: "current" } },
    ]);
    for (const channel of channels)
      channel.incoming.write(JSON.stringify({ changed: true }) + "\n");
    await vi.advanceTimersByTimeAsync(99);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed.mock.calls.sort()).toEqual([["author"], ["reviewer"]]);
    observers.close();
    expect(channels.every((channel) => channel.client.destroyed)).toBe(true);
  } finally {
    observers.close();
    fake.close();
    vi.useRealTimers();
  }
});
