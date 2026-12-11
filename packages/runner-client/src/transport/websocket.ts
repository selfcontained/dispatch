import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";

// A tiny carrier contract shared by ws in Node and native Bun at either end.
export class Carrier extends EventEmitter {
  closed = false;
  blackholed = false;
  constructor(
    private readonly transmit: (bytes: string | Buffer) => void,
    readonly close: (code?: number) => void,
    readonly terminate: () => void,
    readonly queued: () => number
  ) {
    super();
    this.on("error", () => {});
    this.once("close", () => {
      this.closed = true;
    });
  }
  send(bytes: string | Buffer) {
    if (this.blackholed) {
      this.emit("dropped");
      return;
    }
    this.transmit(bytes);
  }
  deliver(bytes: string | Buffer | ArrayBuffer) {
    if (this.blackholed) {
      this.emit("dropped");
      return;
    }
    this.emit("message", bytes);
  }
  get bufferedAmount() {
    return this.queued();
  }
}

// Native clients expose no drain event. Credit bounds normal traffic; exceeding
// this encoded-byte ceiling fails the connection rather than polling, sleeping,
// spinning or silently accumulating data. Includes one pending encoded frame.
export const SOCKET_CAP = 2 * 1024 * 1024;
export function byteAdapter(socket: Carrier, observe: () => void = () => {}) {
  const fail = () => new Error("WebSocket adapter buffer limit exceeded");
  const io = new Duplex({
    allowHalfOpen: false,
    readableHighWaterMark: 64 * 1024,
    writableHighWaterMark: 64 * 1024,
    read() {},
    write(chunk: Buffer, _encoding, done) {
      observe();
      if (socket.closed) return done(new Error("WebSocket closed"));
      if (socket.bufferedAmount + chunk.length > SOCKET_CAP)
        return done(fail());
      try {
        socket.send(chunk);
        observe();
        if (socket.bufferedAmount > SOCKET_CAP) return done(fail());
        done();
      } catch (error) {
        done(error as Error);
      }
    },
    final(done) {
      socket.close(1000);
      done();
    },
    destroy(error, done) {
      if (!socket.closed) socket.terminate();
      done(error);
    },
  });
  const data = (bytes: string | Buffer | ArrayBuffer) => {
    const chunk =
      typeof bytes === "string"
        ? Buffer.from(bytes)
        : bytes instanceof ArrayBuffer
          ? Buffer.from(bytes)
          : bytes;
    if (io.readableLength + chunk.length > SOCKET_CAP) {
      io.destroy(fail());
      return;
    }
    io.push(chunk);
    observe();
  };
  const close = () => io.destroy();
  const error = () => io.destroy(new Error("WebSocket transport failed"));
  socket.on("message", data);
  socket.once("close", close);
  socket.on("error", error);
  io.once("close", () => {
    socket.off("message", data);
    socket.off("close", close);
    socket.off("error", error);
  });
  return io;
}

export interface Clock {
  after(ms: number, callback: () => void): () => void;
}
export function idleDeadline(
  socket: Carrier,
  io: Duplex,
  clock: Clock,
  ms: number
) {
  let cancel = () => {};
  const touch = () => {
    cancel();
    cancel = clock.after(ms, () =>
      io.destroy(new Error("WebSocket idle deadline exceeded"))
    );
  };
  socket.on("message", touch);
  socket.on("activity", touch);
  io.once("close", () => {
    cancel();
    socket.off("message", touch);
    socket.off("activity", touch);
  });
  touch();
}
