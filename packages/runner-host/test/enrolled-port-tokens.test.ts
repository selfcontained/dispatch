import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { grantedPortStream } from "../../runner-client/src/transport/port-connect.js";
import { PortTokenStore } from "../src/runners/enrolled/port-tokens.js";

const binding = {
  runnerId: "rnr_a",
  registrationId: "reg",
  fingerprint: "fp",
  epoch: 1,
  peer: {},
  target: "127.0.0.1:5173",
  session: "agt_a",
};
const hello = { token: "t".repeat(32), registration: "reg", fingerprint: "fp" };

describe("enrolled port tokens", () => {
  it("closes a carrier the runner sent when the grant then fails", () => {
    const store = new PortTokenStore();
    const pending = store.expect(hello.token, binding);
    const attach = store.claim(hello as never, () => true);
    const io = new PassThrough();
    attach!(io);
    expect(store.activeCount("rnr_a")).toBe(1);
    // The port.connect reply failed or was aborted: nobody waits for it.
    pending.drop();
    expect(io.destroyed).toBe(true);
  });

  it("leaves a carrier the caller took alone", async () => {
    const store = new PortTokenStore();
    const pending = store.expect(hello.token, binding);
    const io = new PassThrough();
    store.claim(hello as never, () => true)!(io);
    await expect(pending.wait(new AbortController().signal)).resolves.toBe(io);
    pending.drop();
    expect(io.destroyed).toBe(false);
    io.destroy();
  });
});

describe("grantedPortStream", () => {
  it("cancels the grant when the port.connect call itself fails", async () => {
    const cancel = vi.fn(async () => undefined);
    await expect(
      grantedPortStream({
        grant: async () => {
          throw new Error("aborted mid-call");
        },
        carrier: async () => new PassThrough(),
        cancel,
      })
    ).rejects.toThrow("aborted mid-call");
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
