import {
  applied,
  operations,
  type OperationSpec,
} from "@dispatch/runner-protocol/contract";
import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";

import { LocalSocketConnection } from "../src/transport/local-socket.js";

describe("contract delivery policy", () => {
  it("declares a retry class for every operation", () => {
    for (const spec of Object.values(operations))
      expect(["repeat-safe", "key", "state", "none"]).toContain(
        spec.retry.kind
      );
  });

  it.each(["repeat-safe", "none"] as const)(
    "uses the table after a lost %s reply",
    async (kind) => {
      const spec: OperationSpec = operations["runner.health"];
      const original = spec.retry;
      const socket = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          done();
        },
      });
      const connection = LocalSocketConnection.fromAuthenticatedSocket(socket);
      try {
        spec.retry = { kind };
        const reply = connection.call("runner.health", {});
        const assertion =
          kind === "repeat-safe"
            ? expect(reply).rejects.toMatchObject({ code: "unavailable" })
            : expect(reply).resolves.toMatchObject({
                outcome: "unknown_outcome",
                error: { code: "unknown_outcome" },
              });
        socket.destroy();
        await assertion;
      } finally {
        spec.retry = original;
        socket.destroy();
      }
    }
  );
});

it("preserves a runner's named manifest limit error during command collection", async () => {
  const message =
    ".dispatch/tools.json exceeds the 256 KiB manifest limit (262144 bytes).";
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const frame = JSON.parse(chunk.toString());
      if (frame.op === "checkout.exec")
        queueMicrotask(() =>
          socket.push(
            JSON.stringify({
              id: frame.id,
              ok: false,
              error: { code: "too_large", message },
            }) + "\n"
          )
        );
      done();
    },
  });
  const connection = LocalSocketConnection.fromAuthenticatedSocket(socket);
  try {
    await expect(
      connection
        .call("checkout.exec", {
          target: { session: "fixture" as never, checkout: "current" },
          guard: { path: ".dispatch/tools.json", digest: "a".repeat(64) },
          argv: ["true"],
          env: {},
          timeoutMs: 1000,
          maxOutput: null,
          shell: "direct",
        })
        .then(applied)
    ).rejects.toMatchObject({ code: "too_large", message });
  } finally {
    socket.destroy();
  }
});
