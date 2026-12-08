# Runner update signing

Native releases publish one signed manifest beside each Linux runner archive.
The signed SHA-256 identifies the executable inside the archive. The controller
checks the phase 2 archive attestation, revision and platform, verifies the
manifest signature, and compares the extracted executable to the signed digest
before serving either update file.

## Keys

There are two Ed25519 key pairs from the first native release:

| Key ID     | Role    | Private key lives                                                                                                      |
| ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `runner-a` | Active  | The `RUNNER_UPDATE_SIGNING_KEY` Actions secret, the owner's password manager, and a mode-0600 file on the owner's Mac. |
| `runner-b` | Standby | The owner's password manager and a second location that is offline. Never GitHub, never CI, and not left on the Mac.   |

Both public keys are committed in `productionRunnerUpdateKeys` in
[update-format.ts](../packages/runner-protocol/src/update-format.ts): `runner-a`
in the active slot and `runner-b` in the standby slot. They must be in the tree
before the first native release is cut, so every runner ever installed trusts
both. A lost or leaked `runner-a` can then be replaced without reinstalling
runners.

Releases sign with `runner-a` only. The verifier accepts a valid signature from
either trusted key.

Beta and production releases share this one key set. A beta version such as
`2.0.0-beta.3` sorts below its release `2.0.0`, so a runner's persisted version
floor keeps an old beta from being served to it again later.

## Provision the production keys

Run once, by the repository owner, on a trusted machine with OpenSSL 3 and the
GitHub CLI signed in as a repository admin:

```sh
scripts/provision-runner-update-keys.sh
```

With no arguments the script:

- refuses to run if any key file, the Actions secret or the Actions variable
  already exists;
- creates both pairs under `~/.local/state/dispatch/runner-update-production/`
  with `umask 077`;
- sets `RUNNER_UPDATE_SIGNING_KEY` from `runner-a.private.pem` on stdin and
  `RUNNER_UPDATE_SIGNING_KEY_ID` to `runner-a`;
- prints the two public PEMs and the file paths, and nothing private.

If macOS's own `openssl` cannot create Ed25519 keys, name another binary:
`OPENSSL="$(brew --prefix openssl@3)/bin/openssl" scripts/provision-runner-update-keys.sh`.

### After provisioning

1. Commit both public PEMs with their key IDs in `productionRunnerUpdateKeys`,
   and merge them before cutting the first native release.
2. From the checkout root, confirm the committed list and both private keys:

   ```sh
   keys="$HOME/.local/state/dispatch/runner-update-production"
   node --experimental-strip-types scripts/check-runner-update-keys.mjs --keys-only
   node --experimental-strip-types scripts/verify-runner-update-key.mjs "$keys/runner-a.private.pem" runner-a
   node --experimental-strip-types scripts/verify-runner-update-key.mjs "$keys/runner-b.private.pem" runner-b
   ```

3. Save both private files in the password manager as file attachments, not
   as pasted text.
4. Move `runner-b.private.pem` to its second, offline location and delete it
   from the Mac. `runner-a.private.pem` stays where it is, mode 0600.

Never paste a private key into a chat, an issue, a terminal command or a
secret-sharing tool. The only path into GitHub is `gh secret set … < file`.

### Use a key from the password manager

When a procedure below needs a private key as a file, save the attachment
straight into the key directory, which only the owner can read, and remove it
when the step is done:

```sh
keys="$HOME/.local/state/dispatch/runner-update-production"
chmod 700 "$keys"
# Save the attachment as "$keys/runner-b.private.pem", then:
chmod 600 "$keys/runner-b.private.pem"
# … use the file …
rm "$keys/runner-b.private.pem"
```

Do not save it to Downloads, the desktop or a temporary directory.

## Release checks

The release workflow stops before it creates a commit or a tag unless:

- `productionRunnerUpdateKeys` holds at least two distinct, parseable Ed25519
  public keys;
- the `RUNNER_UPDATE_SIGNING_KEY` secret is set;
- `RUNNER_UPDATE_SIGNING_KEY_ID` is set and names a committed key.

`scripts/check-runner-update-keys.mjs` makes this check. It is a release-build
check, not a unit test: it fails for as long as the production slots are empty.
The job that runs it sees only whether the secret is set, never its value.

The publish job then signs each manifest and verifies the signature against the
committed public keys before anything is published. A secret that holds a
different key than its ID names fails there.

## Yearly check of the standby key

Once a year, prove the standby key still works. From the checkout root, with
the offline copy mounted:

```sh
node --experimental-strip-types scripts/verify-runner-update-key.mjs /path/to/runner-b.private.pem runner-b
```

The script signs a dummy manifest and checks it against the committed public
keys through the verifier runners use. It prints the matching key ID and never
the key or the signature. Run it for `runner-a` as well when convenient.

## Create a replacement standby key

Whenever a key is lost or leaked, the list needs a new standby. Create it with
the same script, which makes one pair and changes nothing in GitHub:

```sh
scripts/provision-runner-update-keys.sh --standby runner-c
```

Use a key ID that has never been used. Then:

1. Commit the printed public key in `productionRunnerUpdateKeys`, in the slot
   of the key that is being retired.
2. From the checkout root, confirm it:

   ```sh
   keys="$HOME/.local/state/dispatch/runner-update-production"
   node --experimental-strip-types scripts/check-runner-update-keys.mjs --keys-only
   node --experimental-strip-types scripts/verify-runner-update-key.mjs "$keys/runner-c.private.pem" runner-c
   ```

3. Store the private key as for `runner-b`: the password manager and a second,
   offline location. Delete it from the Mac.

Runners trust the new standby once they have updated to a release built with
it.

## Lost active key

If every copy of `runner-a`'s private key is gone, the standby takes over:

1. Put `runner-b.private.pem` in the key directory, as in "Use a key from the
   password manager".
2. Put the standby in the secret and switch the key ID, together:

   ```sh
   keys="$HOME/.local/state/dispatch/runner-update-production"
   gh secret set RUNNER_UPDATE_SIGNING_KEY --repo selfcontained/dispatch < "$keys/runner-b.private.pem"
   gh variable set RUNNER_UPDATE_SIGNING_KEY_ID --repo selfcontained/dispatch --body runner-b
   ```

3. Releases now sign with `runner-b`. Installed runners already trust it.
   `runner-b` is the active key from here on, so its file stays on the Mac,
   mode 0600, like `runner-a`'s did.
4. Create a replacement standby (above) and commit its public key in the slot
   `runner-a` held. Ship it in the next runner release.

## Leaked key

Treat a private key that may have been seen by anyone else as leaked.

**Active key leaked**

1. Switch signing to the standby at once: steps 1 to 3 of "Lost active key".
2. Create a replacement standby and commit its public key in place of the
   leaked one. Ship that runner release promptly.
3. Delete every copy of the leaked private key: the file on the Mac and the
   password manager entry.
4. Check each runner. A runner stops trusting the leaked key only once it has
   updated to the release built without it. Whoever holds the leaked key and
   can act as a controller can sign an update for a very high version; a
   runner that installs it raises its version floor and then refuses the fix
   release as a downgrade. A runner that cannot take the fix release, or that
   reports a version above the latest real release, may have installed a
   forged update. Reinstall it from a trusted release.

**Standby key leaked**

1. Keep signing with the active key.
2. Create a replacement standby and commit its public key in place of the
   leaked one. Ship that runner release promptly.
3. Delete every copy of the leaked private key.
4. Check runners as in step 4 above.

## Signature lifetime and key retirement

Runner update signatures do not expire and cannot be revoked. A compromised
controller can move a runner forward to any previously signed higher version.
The persisted version floor only stops downgrades. To retire a signing key,
remove its public key in a later runner release.

## Sign development artifacts

Compile the Linux binaries with the explicit development trust switch.

```sh
DISPATCH_RUNNER_UPDATE_DEV_BUILD=1 DISPATCH_BUN_TARGETS=bun-linux-x64,bun-linux-arm64 pnpm run build:bun
```

The build creates a dedicated Ed25519 key pair on demand under
`~/.local/state/dispatch/runner-update-dev/` with a mode-0600 private key. The
build embeds the public key. Production binaries have no development key.
An unpackaged controller serves these updates when explicitly configured with
`DISPATCH_RUNNER_ARTIFACT_DEV_DIR` and reads the development public PEM from the
same user's state directory. A production-compiled controller disables update
serving when pointed at a development artifact directory.

Pack the native archives with `bin/pack-release --runner-arch`, then sign the
archive for each architecture into the same directory as the archive and the
bootstrap. Set `artifact_dir` to that directory. Run from the checkout root.

```sh
version=$(node -p "require('./package.json').version")
for arch in x64 arm64; do
  bun scripts/sign-runner-update.mjs --dev "$version" "$arch" \
    "$artifact_dir/dispatch-runner-linux-$arch.tar.gz" \
    "$artifact_dir/dispatch-runner-linux-$arch.manifest.json"
done
```

Both the web origin and runner listener use
`/api/v1/runner-artifacts/<revision>/update/<version>/linux/<arch>/<sha256>/`
with `manifest.json`, `dispatch-runner` and `dispatch-runner.gz` as filenames.
The same files are served without the `<revision>/` segment for the root
updater, which knows only the signed version, platform and digest.
`dispatch-runner.gz` is the executable as a gzip body, about a third of its
size; the updater checks the signed digest of the decompressed bytes. The signed bytes are
the UTF-8 JSON representation of the manifest object, with `version`, `os`,
`arch`, and `sha256` in that order, without whitespace or a trailing newline.
The signature is standard padded Base64 over the 64-byte Ed25519 signature.

## Preserve recovery for runners that skipped releases

Contract-7 and later tunnel runners may have missed every intervening release.
Before retiring a key, check the oldest supported runner's embedded trust set.
The current update envelope must include a signature trusted by that runner;
receiving a new standby requires an update first. Replacing both original public
keys over successive releases does not prove offline runners received either.
Keep an overlap signature or retain a bridge artifact signed by an original
trusted key and an explicit bridge-selection path before retiring the overlap.
The current release signer emits one signature and the controller serves its
current artifact directly: it does not automatically discover a bridge chain.
A rotation that removes all original trusted signatures therefore needs a
separate migration before release. Never bypass signature verification or reset
`floor.json` to recover an offline runner automatically.
