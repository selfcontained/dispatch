import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  operations,
  type OperationSpec,
} from "@dispatch/runner-protocol/contract";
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
        const assertion = expect(reply).rejects.toMatchObject({
          code: kind === "repeat-safe" ? "unavailable" : "unknown_outcome",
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
