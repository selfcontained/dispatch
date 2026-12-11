import { X509Certificate } from "node:crypto";
import {
  issueAuthority,
  issueClient,
  issueServer,
  runnerPublicKey,
} from "../../../runner-host/src/agents/remote/certificate-authority.js";
import { generateRunnerKey } from "../../../runner/src/workload/agents/remote/x509.js";
import type {
  RunnerRegistry,
  Registration,
} from "../../../runner-host/src/runners/registrations.js";

/** Deterministic enrollment storage port; real keys, authority and service. */
export function memoryEnrollment() {
  const ca = issueAuthority("Tunnel test CA");
  const server = issueServer(ca, ["127.0.0.1"]);
  let port = 0;
  const key = generateRunnerKey();
  const id = "rnr_test";
  const cert = issueClient(ca, id, runnerPublicKey(key.publicKey));
  const entry = {
    id,
    name: "test",
    endpointHost: "127.0.0.1",
    enrolled: true,
    fingerprint: new X509Certificate(cert).fingerprint256,
    revoked: false,
    automaticUpdates: false,
  } as unknown as Registration;
  const registry = {
    verifyAuthorityKeys: async () => {},
    hasActive: async () => true,
    authority: async () => ({ ca, server, port }),
    active: async () => (entry.revoked ? [] : [entry]),
    list: async () => [entry],
    savePort: async (value: number) => {
      port = value;
    },
    ownsSessions: async () => true,
    seen: async () => {},
    recordHealth: async () => {},
    revoke: async () => {
      entry.revoked = true;
      return entry;
    },
    redeem: async (_code: string, publicKey: string) => {
      if (_code !== "test-code") throw new Error("Invalid code");
      const previousFingerprint = entry.fingerprint;
      const cert = issueClient(ca, id, runnerPublicKey(publicKey));
      entry.fingerprint = new X509Certificate(cert).fingerprint256;
      return { registration: entry, previousFingerprint, cert, ca: ca.cert };
    },
    createConnectRequest: async () => ({
      id: "conn_test",
      code: "1234",
      expiresAt: new Date("2099-01-01"),
    }),
    pollConnectRequest: async () => undefined,
    isRevoked: async () => entry.revoked,
  } as unknown as RunnerRegistry;
  return {
    registry,
    ca,
    server,
    cert,
    key: key.key,
    publicKey: key.publicKey,
    entry,
    id,
  };
}
