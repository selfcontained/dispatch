/*
 * The enrolled port carrier: a runner dials one outbound WebSocket per
 * granted stream, separate from its control tunnel, and proves its
 * enrollment key over a fresh challenge before any byte flows:
 *
 *   controller → {type: "challenge", nonce, purpose: "preview-tunnel"}
 *   runner     → {type: "hello", purpose, registration, cert, token, sig}
 *   controller → {type: "accepted"}            (or {type: "refused", reason})
 *
 * The signature binds the nonce, origin, registration and a digest of the
 * token under a purpose distinct from the control tunnel, so neither can be
 * replayed as the other. The token travels only in the signed hello, never
 * in a URL. After `accepted`, every message is binary port frames.
 */
import {
  RUNNER_PORT_TUNNEL_PATH,
  RUNNER_PORT_TUNNEL_PROTOCOL,
  RUNNER_TUNNEL_SIGNATURE,
} from "@dispatch/runner-protocol/distribution";
import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from "node:crypto";
import type { Duplex } from "node:stream";
import { byteAdapter, type Carrier, type Clock } from "./websocket.js";
import { PORT_FRAME_VERSION, PORT_HANDSHAKE_MS } from "./port-stream.js";

export const PORT_TUNNEL_PURPOSE = "preview-tunnel";
export const PORT_TUNNEL_PATH = RUNNER_PORT_TUNNEL_PATH;
/** Versioned with the port frames (`PORT_FRAME_VERSION`). */
export const portTunnelProtocol = RUNNER_PORT_TUNNEL_PROTOCOL;

export function portTunnelSignature(
  nonce: string,
  origin: string,
  registration: string,
  token: string
) {
  const digest = createHash("sha256").update(token).digest("hex");
  return Buffer.from(
    `${RUNNER_TUNNEL_SIGNATURE}/${PORT_TUNNEL_PURPOSE}/${PORT_FRAME_VERSION}\n${nonce}\n${origin}\n${registration}\n${digest}`
  );
}

const clockOf = (clock?: Clock): Clock =>
  clock ?? {
    after(ms, callback) {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
  };

const text = (bytes: string | Buffer | ArrayBuffer) =>
  typeof bytes === "string"
    ? bytes
    : Buffer.from(bytes as ArrayBuffer).toString("utf8");

/** Runner end: answer the challenge; resolves with the frame carrier. */
export function authenticatePortTunnelClient(
  carrier: Carrier,
  input: { origin: string; cert: string; key: string; token: string },
  clock?: Clock
): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    let challenged = false;
    const cancel = clockOf(clock).after(PORT_HANDSHAKE_MS, () =>
      fail(new Error("Port tunnel handshake timed out"))
    );
    const cleanup = () => {
      cancel();
      carrier.off("message", receive);
      carrier.off("close", closed);
      carrier.off("error", closed);
    };
    const fail = (error: Error) => {
      cleanup();
      carrier.terminate();
      reject(error);
    };
    const closed = () => fail(new Error("Port tunnel closed during handshake"));
    const receive = (bytes: string | Buffer | ArrayBuffer) => {
      try {
        const frame = JSON.parse(text(bytes)) as Record<string, unknown>;
        if (frame.type === "refused")
          throw new Error(`Port tunnel refused: ${String(frame.reason)}`);
        if (
          !challenged &&
          frame.type === "challenge" &&
          frame.purpose === PORT_TUNNEL_PURPOSE &&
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
              purpose: PORT_TUNNEL_PURPOSE,
              registration,
              cert: input.cert,
              token: input.token,
              sig: sign(
                createPrivateKey(input.key).asymmetricKeyType === "ed25519"
                  ? null
                  : "sha256",
                portTunnelSignature(
                  frame.nonce,
                  input.origin,
                  registration,
                  input.token
                ),
                input.key
              ).toString("base64"),
            })
          );
        } else if (challenged && frame.type === "accepted") {
          cleanup();
          // Synchronously, so the first frame after `accepted` is not lost.
          resolve(byteAdapter(carrier));
        } else throw new Error("Invalid port tunnel handshake");
      } catch (error) {
        fail(error as Error);
      }
    };
    carrier.on("message", receive);
    carrier.once("close", closed);
    carrier.once("error", closed);
  });
}

export type PortTunnelHello = {
  registration: string;
  /** SHA-256 fingerprint of the presented, verified certificate. */
  fingerprint: string;
  token: string;
};

/**
 * Controller end. `identify` checks the certificate against the enrolled
 * registrations; `claim` consumes the token for that exact identity and
 * returns where the carrier goes, or undefined to refuse.
 */
export function authenticatePortTunnelServer(
  carrier: Carrier,
  input: {
    origin: string;
    identify(cert: X509Certificate, registration: string): boolean;
    claim(hello: PortTunnelHello): ((io: Duplex) => void) | undefined;
    refused(reason: string): void;
  },
  clock?: Clock
) {
  const nonce = randomBytes(32).toString("base64");
  let used = false;
  const cancel = clockOf(clock).after(PORT_HANDSHAKE_MS, () =>
    refuse("handshake_timeout", 4408)
  );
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
  const refuse = (reason: string, code = 4401) => {
    cleanup();
    input.refused(reason);
    try {
      carrier.send(JSON.stringify({ type: "refused", reason }));
      carrier.close(code);
    } catch {
      carrier.terminate();
    }
  };
  const receive = (bytes: string | Buffer | ArrayBuffer) => {
    if (used) return refuse("replayed_hello");
    used = true;
    let hello: PortTunnelHello;
    try {
      const size = typeof bytes === "string" ? bytes.length : bytes.byteLength;
      if (size > 24 * 1024) return refuse("invalid_hello");
      const frame = JSON.parse(text(bytes)) as Record<string, unknown>;
      if (
        frame.type !== "hello" ||
        frame.purpose !== PORT_TUNNEL_PURPOSE ||
        typeof frame.cert !== "string" ||
        frame.cert.length > 16384 ||
        typeof frame.registration !== "string" ||
        typeof frame.token !== "string" ||
        frame.token.length < 16 ||
        frame.token.length > 128 ||
        typeof frame.sig !== "string"
      )
        return refuse("invalid_hello");
      const cert = new X509Certificate(frame.cert);
      if (!input.identify(cert, frame.registration))
        return refuse("unknown_runner");
      const algorithm =
        cert.publicKey.asymmetricKeyType === "ed25519" ? null : "sha256";
      if (
        !verify(
          algorithm,
          portTunnelSignature(
            nonce,
            input.origin,
            frame.registration,
            frame.token
          ),
          cert.publicKey,
          Buffer.from(frame.sig, "base64")
        )
      )
        return refuse("bad_signature", 4403);
      hello = {
        registration: frame.registration,
        fingerprint: cert.fingerprint256,
        token: frame.token,
      };
    } catch {
      return refuse("invalid_hello");
    }
    const deliver = input.claim(hello);
    if (!deliver) return refuse("invalid_token", 4403);
    cleanup();
    carrier.send(JSON.stringify({ type: "accepted" }));
    deliver(byteAdapter(carrier));
  };
  carrier.on("message", receive);
  carrier.once("close", cleanup);
  carrier.once("error", failed);
  carrier.send(
    JSON.stringify({ type: "challenge", nonce, purpose: PORT_TUNNEL_PURPOSE })
  );
}
