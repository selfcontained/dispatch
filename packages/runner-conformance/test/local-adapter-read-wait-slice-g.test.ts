import { pathFromWire } from "@dispatch/runner-protocol/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/operation-directory-slice-g.js";
import { scriptedCarrier } from "./helpers/scripted-carrier.js";
let carrier: ReturnType<typeof scriptedCarrier>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  carrier = scriptedCarrier();
  await carrier.ready();
});
afterEach(() => {
  carrier.close();
  vi.useRealTimers();
});
const read = (signal?: AbortSignal) =>
  runnerDirectory({ child: () => carrier.session })
    .for(controllerPlacement())
    .call(
      "checkout.read",
      {
        target: { path: pathFromWire("/virtual/checkout") },
        path: "slow.fifo",
        mode: "native",
        encoding: "utf8",
        maxBytes: null,
      },
      { signal }
    );
it("waits for a live slow reader without starting a second read", async () => {
  const sent = carrier.sent();
  let settled = false;
  const pending = read().finally(() => {
    settled = true;
  });
  const request = await sent;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(settled).toBe(false);
  expect(carrier.requests).toHaveLength(1);
  const data = "x".repeat(1024);
  carrier.ack(request, { data });
  await expect(pending).resolves.toEqual({ data });
});
it("cancels a sent read while its carrier remains unresponsive", async () => {
  const controller = new AbortController();
  const sent = carrier.sent();
  const pending = expect(read(controller.signal)).rejects.toMatchObject({
    code: "cancelled",
  });
  await sent;
  controller.abort();
  await pending;
  expect(carrier.requests).toHaveLength(1);
  expect(carrier.session.connection.state).toBe("ready");
});
it("reports a lost read without replay", async () => {
  const sent = carrier.sent();
  const pending = expect(read()).rejects.toMatchObject({ code: "unavailable" });
  await sent;
  carrier.disconnect();
  await pending;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(carrier.requests).toHaveLength(1);
});
it("reports an absent carrier without executing a controller read", async () => {
  carrier.disconnect();
  await expect(read()).rejects.toMatchObject({ code: "unavailable" });
  expect(carrier.requests).toHaveLength(0);
});
it("preserves a frozen carrier's refusal without controller fallback", async () => {
  const sent = carrier.sent();
  const pending = expect(read()).rejects.toMatchObject({ code: "fenced" });
  carrier.reject(await sent, "fenced");
  await pending;
  expect(carrier.requests).toHaveLength(1);
});
