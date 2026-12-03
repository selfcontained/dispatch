#!/usr/bin/env node
// Proves a private key file still signs for a committed runner update key,
// without printing the key or the signature. Use it yearly on the standby key.
import { createPrivateKey } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { productionRunnerUpdateKeys } from "../packages/runner-protocol/src/update-format.ts";
import { trustedKeyIdFor } from "./runner-update-keys.mjs";

const [file, expected, ...extra] = process.argv.slice(2);
if (!file || extra.length) {
  console.error(
    "Usage: verify-runner-update-key.mjs PRIVATE_KEY_FILE [EXPECTED_KEY_ID]"
  );
  process.exit(2);
}

let privateKey;
try {
  if (statSync(file).mode & 0o077)
    console.error(`warning: ${file} is readable by other users.`);
  privateKey = createPrivateKey(readFileSync(file));
} catch {
  // The parser's own message is never shown: it describes the file's bytes.
  console.error(`error: ${file} is not a readable private key PEM.`);
  process.exit(1);
}
if (privateKey.asymmetricKeyType !== "ed25519") {
  console.error(`error: ${file} is not an Ed25519 key.`);
  process.exit(1);
}

const trusted = [...productionRunnerUpdateKeys.keys()].join(", ") || "none";
const keyId = trustedKeyIdFor(privateKey, productionRunnerUpdateKeys);
if (!keyId) {
  console.error(
    `error: ${file} does not sign for any committed key (${trusted}).`
  );
  process.exit(1);
}
if (expected && expected !== keyId) {
  console.error(`error: ${file} signs for ${keyId}, not ${expected}.`);
  process.exit(1);
}
console.log(`OK: ${file} signs for the committed key ${keyId}.`);
