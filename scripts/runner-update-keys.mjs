import { createPublicKey, sign, verify } from "node:crypto";
import {
  canonicalManifestBytes,
  RUNNER_UPDATE_KEY_ID,
  verifySignedManifest,
} from "../packages/runner-protocol/src/update-format.ts";

/** Releases need the signing key and a standby that replaces it without reinstalling runners. */
export const REQUIRED_TRUSTED_KEYS = 2;

export function ed25519Verifies(pem, bytes, signature) {
  const key = createPublicKey(pem);
  return (
    key.asymmetricKeyType === "ed25519" && verify(null, bytes, key, signature)
  );
}

/** Why this key list cannot back a release, one sentence per problem. Empty when it can. */
export function trustedKeyProblems(keys) {
  const problems = [];
  const seen = new Map();
  for (const [id, pem] of keys) {
    if (!RUNNER_UPDATE_KEY_ID.test(id)) {
      problems.push(`Key ID ${JSON.stringify(id)} is not a valid key ID.`);
      continue;
    }
    // createPublicKey derives a public key from a private PEM, so a committed
    // private key would otherwise pass as trusted.
    if (
      typeof pem !== "string" ||
      !pem.includes("-----BEGIN PUBLIC KEY-----")
    ) {
      problems.push(
        `Key "${id}" is not a public key PEM. Never commit a private key.`
      );
      continue;
    }
    let material;
    try {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== "ed25519") throw new Error("not Ed25519");
      material = key.export({ format: "der", type: "spki" }).toString("hex");
    } catch {
      problems.push(`Key "${id}" is not a parseable Ed25519 public key.`);
      continue;
    }
    const twin = seen.get(material);
    if (twin) problems.push(`Keys "${twin}" and "${id}" are the same key.`);
    else seen.set(material, id);
  }
  if (seen.size < REQUIRED_TRUSTED_KEYS)
    problems.push(
      `productionRunnerUpdateKeys holds ${seen.size} usable key${seen.size === 1 ? "" : "s"}; a release needs the active key and a standby.`
    );
  return problems;
}

/** Why this release cannot be signed, given the committed keys and the Actions settings. */
export function signingProblems(keys, { keyId, secretPresent }) {
  const problems = trustedKeyProblems(keys);
  if (!secretPresent)
    problems.push("The RUNNER_UPDATE_SIGNING_KEY Actions secret is not set.");
  if (!keyId)
    problems.push(
      "The RUNNER_UPDATE_SIGNING_KEY_ID Actions variable is not set."
    );
  else if (!keys.has(keyId))
    problems.push(
      `RUNNER_UPDATE_SIGNING_KEY_ID is "${keyId}", which is not in productionRunnerUpdateKeys (${[...keys.keys()].join(", ") || "empty"}).`
    );
  return problems;
}

/**
 * The trusted key ID this private key signs for, through the same verifier
 * runners use. The manifest names no real build: version 0.0.0 is below every
 * runner's floor and the digest matches no executable.
 */
export function trustedKeyIdFor(privateKey, keys) {
  const manifest = {
    version: "0.0.0",
    os: "linux",
    arch: "x64",
    sha256: "0".repeat(64),
  };
  const signature = sign(
    null,
    canonicalManifestBytes(manifest),
    privateKey
  ).toString("base64");
  for (const [keyId, pem] of keys) {
    try {
      verifySignedManifest(
        { manifest, signatures: [{ keyId, signature }] },
        new Map([[keyId, pem]]),
        ed25519Verifies
      );
      return keyId;
    } catch {
      // Not this key.
    }
  }
  return undefined;
}
