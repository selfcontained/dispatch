import { once } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import {
  Carrier,
  byteAdapter,
  idleDeadline,
  ManualClock,
} from "./fixtures/runner-tunnel-adapter.js";

// Ordinary Node suite: real ws peers supply the same tiny carrier contract as
// Bun's native WebSocket. The byte adapter and deadline have no Bun dependency.
function wrap(raw: WebSocket) {
  const socket = new Carrier(
    (data) => raw.send(data),
    (code) => raw.close(code),
    () => raw.terminate(),
    () => raw.bufferedAmount
  );
  raw.on("message", (data) => socket.deliver(data as Buffer));
  raw.on("close", () => socket.emit("close"));
  raw.on("error", (error) => socket.emit("error", error));
  return socket;
}
it.each(["graceful end", "client idle", "server idle"])(
  "shares the native byte adapter with ws: %s",
  async (mode) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const accepted = once(server, "connection");
    const raw = new WebSocket(
      `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
    );
    const client = wrap(raw);
    const [peer] = await accepted;
    const remote = wrap(peer);
    await once(raw, "open");
    const a = byteAdapter(client),
      b = byteAdapter(remote);
    a.on("error", () => {});
    b.on("error", () => {});
    try {
      const got = once(b, "data");
      a.write(Buffer.from("real ws -> shared adapter"));
      expect(String((await got)[0])).toBe("real ws -> shared adapter");
      const closed = [a, b].map(
        (io) => new Promise<void>((resolve) => io.once("close", resolve))
      );
      if (mode === "graceful end") a.end();
      else {
        const io = mode === "client idle" ? a : b;
        const socket = mode === "client idle" ? client : remote;
        const clock = new ManualClock();
        idleDeadline(socket, io, clock, 60_000);
        client.blackholed = true;
        remote.blackholed = true;
        const error = once(io, "error");
        clock.advance(59_999);
        expect(io.destroyed).toBe(false);
        clock.advance(1);
        expect((await error)[0].message).toMatch(/idle deadline exceeded/);
        await Promise.all(closed);
        expect(clock.pending).toBe(0);
      }
      await Promise.all(closed);
    } finally {
      a.destroy();
      b.destroy();
      raw.terminate();
      peer.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);
