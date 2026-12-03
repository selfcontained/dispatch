import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  signingProblems,
  trustedKeyIdFor,
  trustedKeyProblems,
} from "./runner-update-keys.mjs";

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }),
    publicPem: publicKey.export({ format: "pem", type: "spki" }),
  };
};
const a = pair();
const b = pair();
const trusted = new Map([
  ["runner-a", a.publicPem],
  ["runner-b", b.publicPem],
]);

test("a release needs two distinct, parseable public keys", () => {
  assert.deepEqual(trustedKeyProblems(trusted), []);
  assert.match(trustedKeyProblems(new Map()).join("\n"), /holds 0 usable keys/);
  assert.match(
    trustedKeyProblems(new Map([["runner-a", a.publicPem]])).join("\n"),
    /holds 1 usable key;/
  );
  assert.match(
    trustedKeyProblems(
      new Map([
        ["runner-a", a.publicPem],
        ["runner-b", a.publicPem],
      ])
    ).join("\n"),
    /"runner-a" and "runner-b" are the same key[\s\S]*holds 1 usable key;/
  );
  assert.match(
    trustedKeyProblems(
      new Map([
        ["runner-a", a.publicPem],
        [
          "runner-b",
          "-----BEGIN PUBLIC KEY-----\nnope\n-----END PUBLIC KEY-----",
        ],
      ])
    ).join("\n"),
    /"runner-b" is not a parseable Ed25519 public key/
  );
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  assert.match(
    trustedKeyProblems(
      new Map([
        ["runner-a", a.publicPem],
        ["runner-b", rsa.export({ format: "pem", type: "spki" })],
      ])
    ).join("\n"),
    /"runner-b" is not a parseable Ed25519 public key/
  );
});

test("a committed private key is never accepted as a trusted key", () => {
  const problems = trustedKeyProblems(
    new Map([
      ["runner-a", a.publicPem],
      ["runner-b", b.privatePem],
    ])
  ).join("\n");
  assert.match(problems, /"runner-b" is not a public key PEM/);
  assert.ok(!problems.includes(b.privatePem.split("\n")[1]));
});

test("signing needs the secret and a key ID from the committed list", () => {
  const ready = { keyId: "runner-a", secretPresent: true };
  assert.deepEqual(signingProblems(trusted, ready), []);
  assert.match(
    signingProblems(trusted, { ...ready, secretPresent: false }).join("\n"),
    /RUNNER_UPDATE_SIGNING_KEY Actions secret is not set/
  );
  assert.match(
    signingProblems(trusted, { ...ready, keyId: "" }).join("\n"),
    /RUNNER_UPDATE_SIGNING_KEY_ID Actions variable is not set/
  );
  assert.match(
    signingProblems(trusted, { ...ready, keyId: "runner-c" }).join("\n"),
    /"runner-c", which is not in productionRunnerUpdateKeys \(runner-a, runner-b\)/
  );
});

test("a private key is matched to the committed key it signs for", () => {
  assert.equal(trustedKeyIdFor(a.privateKey, trusted), "runner-a");
  assert.equal(trustedKeyIdFor(b.privateKey, trusted), "runner-b");
  assert.equal(trustedKeyIdFor(pair().privateKey, trusted), undefined);
});

const node = (script, args, env = {}) =>
  spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", script, ...args],
    { encoding: "utf8", env: { ...process.env, ...env } }
  );

test("the release check fails while the production key slots are unprovisioned or the settings are missing", () => {
  // The committed list is whatever this checkout holds; both states must name the cause.
  const keysOnly = node("scripts/check-runner-update-keys.mjs", [
    "--keys-only",
  ]);
  const full = node("scripts/check-runner-update-keys.mjs", [], {
    RUNNER_UPDATE_SIGNING_KEY_PRESENT: "false",
    RUNNER_UPDATE_SIGNING_KEY_ID: "",
  });
  assert.equal(full.status, 1);
  assert.match(
    full.stderr,
    /RUNNER_UPDATE_SIGNING_KEY Actions secret is not set/
  );
  assert.match(
    full.stderr,
    /RUNNER_UPDATE_SIGNING_KEY_ID Actions variable is not set/
  );
  assert.match(full.stderr, /docs\/runner-update-signing\.md/);
  if (keysOnly.status !== 0) assert.match(keysOnly.stderr, /usable key/);
});

test("the verify script reports a mismatch without printing key material", () => {
  const root = mkdtempSync(path.join(tmpdir(), "runner-key-verify-"));
  try {
    const file = path.join(root, "stranger.private.pem");
    writeFileSync(file, pair().privatePem, { mode: 0o600 });
    const stranger = node("scripts/verify-runner-update-key.mjs", [file]);
    assert.equal(stranger.status, 1);
    assert.match(stranger.stderr, /does not sign for any committed key/);
    const garbage = path.join(root, "garbage.pem");
    writeFileSync(garbage, "not a key", { mode: 0o600 });
    const unreadable = node("scripts/verify-runner-update-key.mjs", [garbage]);
    assert.equal(unreadable.status, 1);
    assert.match(unreadable.stderr, /is not a readable private key PEM/);
    const body = readFileSync(file, "utf8").split("\n")[1];
    for (const result of [stranger, unreadable])
      assert.ok(!(result.stdout + result.stderr).includes(body));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const openssl = process.env.OPENSSL ?? "openssl";
const canProvision =
  spawnSync(openssl, ["genpkey", "-algorithm", "Ed25519", "-out", "/dev/null"])
    .status === 0;

test(
  "provisioning creates both pairs, gives GitHub only the active key on stdin, refuses to run twice, and adds a standby without touching GitHub",
  { skip: !canProvision && "openssl cannot create Ed25519 keys here" },
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "runner-key-provision-"));
    try {
      const bin = path.join(root, "bin");
      const log = path.join(root, "gh.log");
      mkdirSync(bin);
      // Records every argument and, for `secret set`, what arrived on stdin.
      writeFileSync(
        path.join(bin, "gh"),
        `#!/usr/bin/env bash
printf 'argv:%s\\n' "$*" >> "${log}"
case "$1 $2" in
  "secret list"|"variable list") cat "${root}/existing" 2>/dev/null || true ;;
  "secret set") cat > "${root}/secret-stdin" ;;
esac
`
      );
      chmodSync(path.join(bin, "gh"), 0o755);
      const run = (...args) =>
        spawnSync(
          "bash",
          ["scripts/provision-runner-update-keys.sh", ...args],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: root,
              PATH: `${bin}:${process.env.PATH}`,
              OPENSSL: openssl,
            },
          }
        );
      const directory = path.join(
        root,
        ".local/state/dispatch/runner-update-production"
      );

      writeFileSync(path.join(root, "existing"), "RUNNER_UPDATE_SIGNING_KEY\n");
      const configured = run();
      assert.equal(configured.status, 1);
      assert.match(
        configured.stderr,
        /already has the RUNNER_UPDATE_SIGNING_KEY secret/
      );
      assert.throws(() => statSync(directory), { code: "ENOENT" });
      rmSync(path.join(root, "existing"));

      const first = run();
      assert.equal(first.status, 0, first.stderr);
      assert.deepEqual(readdirSync(directory).sort(), [
        "runner-a.private.pem",
        "runner-a.public.pem",
        "runner-b.private.pem",
        "runner-b.public.pem",
      ]);
      assert.equal(statSync(directory).mode & 0o777, 0o700);
      const read = (name) => readFileSync(path.join(directory, name), "utf8");
      for (const id of ["runner-a", "runner-b"]) {
        assert.equal(
          statSync(path.join(directory, `${id}.private.pem`)).mode & 0o777,
          0o600
        );
        assert.equal(
          createPrivateKey(read(`${id}.private.pem`)).asymmetricKeyType,
          "ed25519"
        );
        assert.ok(first.stdout.includes(read(`${id}.public.pem`).trim()));
      }
      assert.deepEqual(
        trustedKeyProblems(
          new Map([
            ["runner-a", read("runner-a.public.pem")],
            ["runner-b", read("runner-b.public.pem")],
          ])
        ),
        []
      );

      // GitHub receives the active private key on stdin and nothing else.
      assert.equal(
        readFileSync(path.join(root, "secret-stdin"), "utf8"),
        read("runner-a.private.pem")
      );
      const calls = readFileSync(log, "utf8");
      assert.match(
        calls,
        /argv:secret set RUNNER_UPDATE_SIGNING_KEY --repo selfcontained\/dispatch\n/
      );
      assert.match(
        calls,
        /argv:variable set RUNNER_UPDATE_SIGNING_KEY_ID --repo selfcontained\/dispatch --body runner-a\n/
      );
      const output = first.stdout + first.stderr + calls;
      assert.ok(!output.includes("PRIVATE KEY"));
      for (const id of ["runner-a", "runner-b"])
        assert.ok(!output.includes(read(`${id}.private.pem`).split("\n")[1]));

      const before = read("runner-a.private.pem");
      const second = run();
      assert.equal(second.status, 1);
      assert.match(
        second.stderr,
        /already exists; refusing to replace a signing key/
      );
      assert.equal(read("runner-a.private.pem"), before);

      // A replacement standby is one more pair and no GitHub call.
      const standby = run("--standby", "runner-c");
      assert.equal(standby.status, 0, standby.stderr);
      assert.equal(readdirSync(directory).length, 6);
      assert.equal(
        statSync(path.join(directory, "runner-c.private.pem")).mode & 0o777,
        0o600
      );
      assert.ok(standby.stdout.includes(read("runner-c.public.pem").trim()));
      assert.match(standby.stdout, /GitHub was not changed/);
      assert.ok(!(standby.stdout + standby.stderr).includes("PRIVATE KEY"));
      assert.ok(
        !(standby.stdout + standby.stderr).includes(
          read("runner-c.private.pem").split("\n")[1]
        )
      );
      assert.deepEqual(
        trustedKeyProblems(
          new Map([
            ["runner-b", read("runner-b.public.pem")],
            ["runner-c", read("runner-c.public.pem")],
          ])
        ),
        []
      );
      assert.equal(readFileSync(log, "utf8"), calls);
      assert.equal(run("--standby", "runner-c").status, 1);
      for (const bad of [
        ["--standby", "../runner-d"],
        ["--standby"],
        ["runner-d"],
      ]) {
        const refused = run(...bad);
        assert.equal(refused.status, 1);
        assert.equal(readdirSync(directory).length, 6);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
