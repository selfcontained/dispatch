import {
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { expect, it } from "vitest";
import {
  canonicalManifestBytes,
  compareRunnerVersions,
  verifySignedManifest,
  type RunnerUpdateManifest,
} from "../src/update-format.js";

const manifest: RunnerUpdateManifest = {
  version: "2.0.0-beta.1",
  os: "linux",
  arch: "x64",
  sha256: "a".repeat(64),
};
const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    pem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    envelope: (keyId: string) => ({
      manifest,
      signatures: [
        {
          keyId,
          signature: sign(
            null,
            canonicalManifestBytes(manifest),
            privateKey
          ).toString("base64"),
        },
      ],
    }),
  };
};
const verifies = (pem: string, bytes: Uint8Array, signature: Uint8Array) =>
  verify(null, bytes, createPublicKey(pem), signature);

it("accepts a manifest signed by either trusted key and no other", () => {
  const active = pair();
  const standby = pair();
  const stranger = pair();
  const trusted = new Map([
    ["runner-a", active.pem],
    ["runner-b", standby.pem],
  ]);
  const check = (envelope: unknown) =>
    verifySignedManifest(envelope, trusted, verifies);

  expect(check(active.envelope("runner-a"))).toEqual(manifest);
  expect(check(standby.envelope("runner-b"))).toEqual(manifest);

  const untrusted = "Runner update manifest has no valid trusted signature";
  expect(() => check(stranger.envelope("runner-c"))).toThrow(untrusted);
  // Claiming a trusted ID does not help a key that is not the one committed for it.
  expect(() => check(stranger.envelope("runner-a"))).toThrow(untrusted);
  expect(() => check(standby.envelope("runner-a"))).toThrow(untrusted);
});

it("orders every beta below its release, so a runner's version floor keeps betas from returning", () => {
  expect(compareRunnerVersions("2.0.0-beta.1", "2.0.0-beta.2")).toBe(-1);
  expect(compareRunnerVersions("2.0.0-beta.9", "2.0.0-beta.10")).toBe(-1);
  expect(compareRunnerVersions("2.0.0-beta.10", "2.0.0")).toBe(-1);
  expect(compareRunnerVersions("1.8.2", "2.0.0-beta.1")).toBe(-1);
});
