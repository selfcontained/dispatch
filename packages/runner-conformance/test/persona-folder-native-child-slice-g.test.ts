import { pathFromWire } from "@dispatch/runner-protocol/contract";
import { afterEach, expect, it, vi } from "vitest";
import { scriptedCarrier } from "./helpers/scripted-carrier.js";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/operation-directory-slice-g.js";
afterEach(() => vi.useRealTimers());
it.each(["checkout.list", "checkout.read"] as const)(
  "native %s waits, cancels and loses its carrier without fallback",
  async (op) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const carrier = scriptedCarrier();
    const runner = runnerDirectory({ child: () => carrier.session }).for(
      controllerPlacement()
    );
    const request = {
      target: { path: pathFromWire("/virtual/personas") },
      path: op === "checkout.read" ? "a.md" : "",
      mode: "native",
      ...(op === "checkout.read" ? { encoding: "utf8", maxBytes: null } : {}),
    };
    try {
      await carrier.ready();
      const first = carrier.sent(),
        controller = new AbortController();
      const cancelled = expect(
        runner.call(op, request as never, { signal: controller.signal })
      ).rejects.toMatchObject({ code: "cancelled" });
      await first;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(carrier.requests).toHaveLength(1);
      controller.abort();
      await cancelled;
      const second = carrier.sent();
      const lost = expect(
        runner.call(op, request as never)
      ).rejects.toMatchObject({ code: "unavailable" });
      await second;
      carrier.disconnect();
      await lost;
      await expect(runner.call(op, request as never)).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(carrier.requests).toHaveLength(2);
      carrier.replace();
      await carrier.ready();
      const third = carrier.sent(),
        recovered = runner.call(op, request as never);
      const response =
        op === "checkout.read"
          ? { data: "preserved native bytes" }
          : {
              entries: [{ name: "a.md", path: "a.md", kind: "file" }],
              truncated: false,
            };
      carrier.ack(await third, response);
      await expect(recovered).resolves.toEqual(response);
      expect(carrier.requests).toHaveLength(3);
    } finally {
      carrier.close();
    }
  }
);
