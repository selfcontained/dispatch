import {
  RUNNER_TUNNEL_PROTOCOL,
  RUNNER_TUNNEL_SIGNATURE,
} from "@dispatch/runner-protocol/distribution";
import {
  sign,
  verify,
  randomBytes,
  createPrivateKey,
  X509Certificate,
} from "node:crypto";
import { Carrier, byteAdapter, idleDeadline, type Clock } from "./websocket.js";
import {
  CONTRACT_VERSION,
  SUPPORTED_CONTRACT_VERSIONS,
} from "@dispatch/runner-protocol/contract";

export const tunnelProtocol = `${RUNNER_TUNNEL_PROTOCOL}.${CONTRACT_VERSION}`;
export function tunnelSignature(
  nonce: string,
  origin: string,
  registration: string,
  contract: number = CONTRACT_VERSION
) {
  return Buffer.from(
    `${RUNNER_TUNNEL_SIGNATURE}/${contract}\n${nonce}\n${origin}\n${registration}`
  );
}
export const tunnelClock: Clock = {
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** Ping is below the operation protocol; either peer may initiate it. */
export function tunnelStream(carrier: Carrier, clock: Clock = tunnelClock) {
  const io = byteAdapter(carrier);
  idleDeadline(carrier, io, clock, 60_000);
  let cancel = () => {};
  const sendControl = (bytes: string) => {
    try {
      carrier.send(bytes);
    } catch {
      io.destroy(new Error("WebSocket transport failed"));
    }
  };
  const beat = () => {
    if (io.destroyed) return;
    sendControl('{"type":"tunnel_ping"}');
    cancel = clock.after(30_000, beat);
  };
  const control = (bytes: string | Buffer | ArrayBuffer) => {
    const text =
      typeof bytes === "string"
        ? bytes
        : Buffer.from(bytes as ArrayBuffer).toString();
    if (text === '{"type":"tunnel_ping"}')
      sendControl('{"type":"tunnel_pong"}');
  };
  // Filter control messages before the byte adapter sees them, while retaining
  // them as idle-deadline activity. Operation data never uses these envelopes.
  const deliver = carrier.deliver.bind(carrier);
  carrier.deliver = (bytes) => {
    const size = typeof bytes === "string" ? bytes.length : bytes.byteLength;
    if (size > 32) return deliver(bytes);
    const text =
      typeof bytes === "string"
        ? bytes
        : Buffer.from(bytes as ArrayBuffer).toString();
    if (
      text === '{"type":"tunnel_ping"}' ||
      text === '{"type":"tunnel_pong"}'
    ) {
      control(bytes);
      carrier.emit("activity");
    } else deliver(bytes);
  };
  cancel = clock.after(30_000, beat);
  io.once("close", () => {
    cancel();
  });
  return io;
}

export function authenticateTunnelClient(
  carrier: Carrier,
  input: {
    origin: string;
    cert: string;
    key: string;
    build: { version: string; revision?: string };
    contract?: number;
  },
  clock: Clock = tunnelClock
) {
  const contract = input.contract ?? CONTRACT_VERSION;
  return new Promise<ReturnType<typeof tunnelStream>>((resolve, reject) => {
    let challenged = false;
    const cancel = clock.after(10_000, () =>
      fail(new Error("Runner tunnel handshake timed out"))
    );
    const fail = (error: Error) => {
      cleanup();
      carrier.terminate();
      reject(error);
    };
    const closed = () =>
      fail(new Error("Runner tunnel closed during authentication"));
    const cleanup = () => {
      cancel();
      carrier.off("message", receive);
      carrier.off("close", closed);
      carrier.off("error", closed);
    };
    const receive = (bytes: string | Buffer | ArrayBuffer) => {
      try {
        const frame = JSON.parse(
          typeof bytes === "string"
            ? bytes
            : Buffer.from(bytes as ArrayBuffer).toString()
        );
        if (frame.type === "refused")
          throw new Error(
            `Runner tunnel refused: ${frame.reason}. Update the runner from Settings → Runners.`
          );
        if (
          !challenged &&
          frame.type === "challenge" &&
          typeof frame.nonce === "string"
        ) {
          challenged = true;
          const registration = new X509Certificate(input.cert).subject.replace(
            /^CN=/,
            ""
          );
          carrier.send(
            JSON.stringify({
              type: "hello",
              registration,
              cert: input.cert,
              contract,
              build: input.build,
              sig: sign(
                createPrivateKey(input.key).asymmetricKeyType === "ed25519"
                  ? null
                  : "sha256",
                tunnelSignature(
                  frame.nonce,
                  input.origin,
                  registration,
                  contract
                ),
                input.key
              ).toString("base64"),
            })
          );
        } else if (
          challenged &&
          frame.type === "welcome" &&
          frame.contract === contract
        ) {
          cleanup();
          resolve(tunnelStream(carrier, clock));
        } else throw new Error("Invalid runner tunnel handshake");
      } catch (error) {
        fail(error as Error);
      }
    };
    carrier.on("message", receive);
    carrier.once("close", closed);
    carrier.once("error", closed);
  });
}

export type TunnelHello = {
  type: "hello";
  registration: string;
  cert: string;
  contract: number;
  build?: unknown;
  sig: string;
};
export function authenticateTunnelServer(
  carrier: Carrier,
  input: {
    origin: string;
    epoch: number;
    identify(cert: X509Certificate, registration: string): boolean;
    refused(reason: string, hello?: TunnelHello): void;
    accepted(io: ReturnType<typeof tunnelStream>, hello: TunnelHello): void;
  },
  clock: Clock = tunnelClock
) {
  const nonce = randomBytes(32).toString("base64");
  let used = false;
  const cancel = clock.after(10_000, () => refuse("handshake_timeout", 4408));
  const cleanup = () => {
    cancel();
    carrier.off("message", receive);
    carrier.off("close", cleanup);
    carrier.off("error", failed);
  };
  const failed = () => {
    cleanup();
    carrier.terminate();
  };
  const refuse = (reason: string, code = 4401, frame?: TunnelHello) => {
    cleanup();
    input.refused(reason, frame);
    carrier.send(
      JSON.stringify({
        type: "refused",
        reason,
        supported: SUPPORTED_CONTRACT_VERSIONS,
      })
    );
    carrier.close(code);
  };
  const receive = (bytes: string | Buffer | ArrayBuffer) => {
    if (used) return refuse("replayed_hello");
    used = true;
    let frame: TunnelHello;
    try {
      frame = JSON.parse(
        typeof bytes === "string"
          ? bytes
          : Buffer.from(bytes as ArrayBuffer).toString()
      );
      if (
        frame.type !== "hello" ||
        typeof frame.cert !== "string" ||
        frame.cert.length > 16384 ||
        typeof frame.registration !== "string" ||
        typeof frame.sig !== "string"
      )
        return refuse("invalid_hello");
      const cert = new X509Certificate(frame.cert);
      if (!input.identify(cert, frame.registration))
        return refuse("unknown_runner", 4401, frame);
      const algorithm =
        cert.publicKey.asymmetricKeyType === "ed25519" ? null : "sha256";
      if (
        !verify(
          algorithm,
          tunnelSignature(
            nonce,
            input.origin,
            frame.registration,
            frame.contract
          ),
          cert.publicKey,
          Buffer.from(frame.sig, "base64")
        )
      )
        return refuse("bad_signature", 4403, frame);
      if (
        !Number.isInteger(frame.contract) ||
        frame.contract < SUPPORTED_CONTRACT_VERSIONS.min ||
        frame.contract > SUPPORTED_CONTRACT_VERSIONS.max
      )
        return refuse("unsupported_contract", 4426, frame);
    } catch {
      return refuse("invalid_hello");
    }
    cleanup();
    carrier.send(
      JSON.stringify({
        type: "welcome",
        contract: frame.contract,
        epoch: input.epoch,
      })
    );
    input.accepted(tunnelStream(carrier, clock), frame);
  };
  carrier.on("message", receive);
  carrier.once("close", cleanup);
  carrier.once("error", failed);
  carrier.send(
    JSON.stringify({ type: "challenge", nonce, contract: CONTRACT_VERSION })
  );
}
