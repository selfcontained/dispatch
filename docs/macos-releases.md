# macOS releases and updates

The Mac app ships from the same release as Linux: every `vX.Y.Z` GitHub
release carries `dispatch-server.tar.gz` (Linux and standalone binaries) and
the signed, notarized `dispatch-macos-<build>-arm64.zip`. Builds are **arm64
only**; Intel delivery is not implemented. The app is `Dispatch.app` with bundle
ID `dev.bradharris.dispatch.mac`; see [macOS app](macos-app.md) for its service,
data folder, and processes.

## Channels

Stable and Preview share the main Sparkle appcast:

- `https://dispatch.berad.dev/updates/macos/appcast-arm64.xml`

A new release enters tagged `<sparkle:channel>preview</sparkle:channel>`.
Promoting it removes the tag. The app tells Sparkle which channels it accepts
through `allowedChannels(for:)`: Stable accepts none beyond the untagged
default, Preview accepts `preview`. Sparkle offers the highest eligible build,
so Preview installs also receive promoted releases and nobody is offered a
downgrade. One archive serves both channels; promotion never rebuilds.

The channel is a per-install setting (Settings → Support → Updates, stored as
the `DispatchUpdateChannel` user default). Until someone picks one, the app
follows the build's `DispatchDefaultUpdateChannel` Info.plist value, set from
the repository variable `MACOS_DEFAULT_UPDATE_CHANNEL` (default `stable`). Before the first Stable
promotion, the Stable channel offers no update. Test hosts must explicitly
choose Preview to receive candidate builds; publishing a Preview build does
not make it eligible for Stable.

The retired `/updates/macos/preview/appcast-arm64.xml` compatibility feed is
no longer published. Older builds using it need a manual installation of the
current app. The GitHub `macos-acp-runtime` feed is also retired.

Pre-release installs with bundle ID `dev.bradharris.dispatch.preview` require
manual installation too, since Sparkle refuses a bundle ID change. The current
app's first launch migrates the old service, data folder and database
([details](macos-app.md#migrating-a-pre-release-install)).

On Linux, the installer offers Stable and Preview for plain version tags.
The v2 beta channel is closed; see [Closing the v2 beta](#closing-the-v2-beta).

## Workflows

**Release** (`.github/workflows/release.yml`) runs on a manual dispatch
(bump `patch`/`minor`/`major`, commit, tag `main`) or on a pushed
`vX.Y.Z` tag that points at `main` and matches `package.json`. Manual dispatch
is allowed only from `main`.
It verifies, builds the Bun binaries and the Mac app, smoke-tests both, creates one GitHub **prerelease**
with both assets, and only then adds the Mac build to the appcast on the
preview channel. The Mac build number is `build_id.github.run_attempt`.
For release major >= 2, `build_id` is
`github.run_id + 1000000000000`; 1.x retains the unmodified run ID.
`scripts/macos-build-number.mjs` owns this calculation using BigInt, rejects
components above signed Int64, and supplies the same identity to packaging,
archive naming and appcast metadata. Local builds still default to build `1`
and accept `DISPATCH_MAC_BUILD` when no GitHub run ID is present.

Sparkle 2.10's [SUStandardVersionComparator](https://github.com/sparkle-project/Sparkle/blob/2.10.0/Sparkle/SUStandardVersionComparator.m)
splits numeric components and compares `longLongValue`; it does not compare
marketing versions or decimal fractions. The offset puts new v2 builds above
both bridge `47595555601.1` and existing beta `47545232204.1`, even for an older
run retried after the bridge. Ordering within v2 remains run ID, then attempt.
This reserves a practical range, not an unlimited mathematical epoch: unmodified
1.x workflows must remain below run ID `1000000000000`. Revisit the scheme before
that bound; a fixed offset cannot outrank arbitrarily large future legacy IDs.

Recovery treats builds as opaque equality identities. Crossing retention reads
marketing versions, and expiry uses dates. A restore copies the old bundle and
state, permits the old build after terminal recovery, and selects Stable as
documented in the restore guide. A restored lower build needs no feed
downgrade: it simply sees newer items again.

A rerun of the same release replaces that release's older build.

For an interrupted release whose tag already exists but whose GitHub release does
not, dispatch Release from `main` with `recovery_tag` and `recovery_commit` (the
full expected tag commit SHA), plus `recovery_tag_object` (the tag object SHA).
GitHub also requires `version=patch` on the dispatch request even for recovery;
the recovery path ignores that input and never bumps the version. Omitting it
returns HTTP 422 before creating a run. Recovery validates the
unchanged tag object/commit/version and main ancestry, and rebuilds all artifacts from that
commit using the current workflow. Do not rerun an old workflow to pick up a
routing fix: reruns retain the old workflow definition. Recovery refuses an
existing GitHub release. Retain any release freeze and obtain its explicit
exception before dispatching recovery. Record the workflow SHA separately from
the released application SHA; artifacts include the new run ID and attempt.
Publication rechecks the remote tag object before creating the release and before
updating the appcast.

After pinning `TAG`, `RELEASE_COMMIT`, and `TAG_OBJECT` to the reviewed existing
tag and obtaining any required freeze exception, send one recovery dispatch:

```sh
gh workflow run release.yml --repo selfcontained/dispatch --ref main \
  -f version=patch \
  -f recovery_tag="$TAG" \
  -f recovery_commit="$RELEASE_COMMIT" \
  -f recovery_tag_object="$TAG_OBJECT"
```

Record its run ID and attempt. If the response is uncertain, inspect the run list
before taking any further action; do not blindly resend the dispatch.

The macOS jobs require `[self-hosted, macOS, ARM64]`. Checkout cleans persistent
workspace outputs; the PostgreSQL cache remains architecture-specific and is
verified by the downloader. Signing uses a private, unique temporary directory,
never changes the default keychain, restores the original user search list, and
removes only the job's own certificate and keychain. Cleanup attempts credential
deletion even if search-list restoration fails, and reports any cleanup failure
with a nonzero exit status. Abrupt host termination may prevent an
`always()` step; never clean unrelated keychains or change runner services to
recover it.

**Promote Release** (`.github/workflows/promote-release.yml`, main only)
takes a tag, removes its appcast entry's channel tag, then marks the GitHub
release non-prerelease and latest. Settings → Releases → Promote dispatches
it. Rerunning is safe.

Both share the `dispatch-release` concurrency group and never cancel each
other. The appcast is read back from the domain before every change; a
network, auth, or schema failure stops publication, and only a confirmed 404
starts an empty appcast. The publisher refuses a build that is not newer than
everything live, writes the current appcast and its
[v2 path](#closing-the-v2-beta) as one Worker deployment, and verifies both
public files afterwards.

## Hosting and credentials

`apps/update-feeds/wrangler.jsonc` deploys a static-assets Worker,
`dispatch-update-feeds`, on `dispatch.berad.dev/updates/*`. Site deployments
never touch it. `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` must allow
Worker deployments and Worker Routes on the `berad.dev` zone.

Signing uses the Apple secrets `APPLE_DEVELOPER_ID_CERT_P12`,
`APPLE_DEVELOPER_ID_CERT_PASSWORD`, `APPLE_ID`, `APPLE_NOTARY_PASSWORD`, and
`APPLE_TEAM_ID`. Sparkle uses repository variable `MACOS_SPARKLE_PUBLIC_KEY`
and secret `MACOS_SPARKLE_PRIVATE_KEY` (base64 Ed25519 public key and 32-byte
seed). Keep the seed across releases. `scripts/sign-macos-archive.mjs` checks
the seed against the public key, signs from a private temporary file, and
verifies the signature before the appcast entry is written.

The Sparkle SDK is **2.10.0**, pinned to SHA-256
`c2bf58aa8387266ac179357b1415d6f2635f044da8be41042af32425dae6da0c` and
verified both in CI and by `scripts/build-macos-app.mjs`.

## Installing an update

Before installation, the app persists the intended running/stopped state and
stops its owned service. If saving or stopping fails, Retry Update Recovery
finishes the same postponed Sparkle installation. After replacement or an
aborted installation, restoration requires the exact service-request
acknowledgment and, for a running server, instance-matched health. Unresolved
restoration retains `app-update-recovery.json` for explicit retry.

## Local tests

- `python3 scripts/test_macos_appcast.py` — appcast schema, channel tagging,
  promotion, removal of retired assets, and publication safety.
- `swift test --package-path apps/macos` — app and core tests; set
  `DISPATCH_SPARKLE_SDK` to compile the Sparkle updater too.

## History

Validation of the pre-1.0 per-channel feeds. The update handoff it exercised is
unchanged; the feed layout it describes has been replaced by the channels above.

### Native update validation — 2026-09-30

The normal app (not `SPARKLE_PROBE`) passed two automatic updates from the public,
persistent-key dogfood feed in a disposable macOS 15.7.7 arm64 VM (2 CPUs, 4 GiB):

| Transition                                        | Result                                                                                                                           |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `36674904540.1` → `36675474533.1`, server running | Automatic download, installation, relaunch, exact-request restoration and same-instance health passed.                           |
| `36675474533.1` → `36675474533.2`, server stopped | Automatic replacement passed; server remained stopped, with no transient PostgreSQL startup. Manual Start afterward was healthy. |

Published builds came from [the initial run](https://github.com/selfcontained/dispatch/actions/runs/36674904540),
[the second build](https://github.com/selfcontained/dispatch/actions/runs/36675474533/attempts/1),
and [its newer attempt](https://github.com/selfcontained/dispatch/actions/runs/36675474533/attempts/2).
All passed Developer ID signing, notarization, stapling, Gatekeeper assessment,
archive signature verification, and publication. Both installed replacements
also passed `codesign --verify --deep --strict` and Gatekeeper inside the VM.

The test used native Save, Start/Stop, startup preference, and menu interactions.
Automatic updates stayed enabled. To avoid waiting for the normal scheduled
interval, it cleared Sparkle's documented `SULastCheckTime` preference before
reopening the GUI. It did not press Check for Updates or Install, change the feed,
inject an updater, or enable proof-only code.

Configuration, database credentials, selected ports/addresses, instance identity,
and the disabled start-at-login preference were preserved. Seeded application
settings, a login-session row, and an agent engine-session record survived both
updates. Pending recovery records cleared only after acknowledgment. JSON object
key ordering can change when Swift rewrites settings; preservation checks compare
values without exporting plaintext credentials. Live in-flight ACP continuity
and interruption/failure scenarios remain covered by the separate notarized proof
in `macos-sparkle-service-proof.md`.

Evidence and native screenshots were exported before cleanup. The guest server
and PostgreSQL were stopped, VNC closed, and the disposable VM deleted. The source
VM remained stopped; the host's installed app and databases were untouched.

Validation also passed 29 Sparkle-enabled native tests with real PostgreSQL,
8 publisher tests, type checks, web finalization, unit suites, and 169 E2E tests
with one worker (8 skipped). PR CI passed on `ae77ab83`.

### Domain feed validation — 2026-09-30

[Build 36772644428.1](https://github.com/selfcontained/dispatch/actions/runs/36772644428)
passed the signing/notarization/stapling pipeline and deployed both domain feeds
using the existing Cloudflare credentials. Preview serves that build; Stable
serves a valid empty feed. Both return XML with cache revalidation headers. A
headless browser loaded each feed and navigated back successfully; screenshots
and HTTP evidence were exported, and the browser was closed.

The public legacy GitHub feed exactly matches Preview. The downloaded ZIP's
Ed25519 signature verifies against the existing public key. Its embedded
`SUFeedURL` points to the domain Preview feed, its channel is `preview`, and its
bundle identity is unchanged. The website homepage bytes are unchanged by feed
deployment. This establishes publication and bridge metadata; no additional VM
or installed-app update was run for this hosting-only change. Earlier native
running/stopped update validation is recorded above.

The hosting change passed 20 focused publisher/domain tests, type checks,
formatting, 169 E2E tests (8 skipped, one worker), and two source reviews.

## Closing the v2 beta

Dispatch 2.0 shipped first as `v2.0.0-beta.N` from the runner branch, on a
separate signed feed at `/updates/v2/macos/appcast-arm64.xml`. 2.0.x now ships
from `main` like any release: Preview, then promotion to Stable. The beta
workflow mode, beta tags and the `dispatch-update-feeds-v2` Worker are gone.

Two kinds of Mac still read the v2 path:

- **2.0 betas**, whatever their channel: the beta builds baked that URL in.
- **1.x installs that picked "v2 beta"**.

Neither allows extra Sparkle channels. So every publish and promotion also
writes the v2 path from the main Worker, signed on its own: the same items, with
every 2.x build untagged. Beta Macs install each 2.x release silently as soon as
it reaches Preview. That's the same major, a higher build, and above the 2.x
`minimumAutoupdateVersion`. Once on a release build they read the main feed. 1.x
Macs are offered 2.x behind the usual major-version ask.

A saved `v2` channel, on the Mac or the server, now reads as Preview.

Every publish and promotion verifies both public files byte for byte. While the
old `dispatch-update-feeds-v2` Worker exists, its more specific `/updates/v2/*`
route serves the last beta there. So **any appcast write from `main` fails**:
release and promote alike, 1.8.x included. A rerun can't recover a failed
publish, because the build is already in the main feed.

Order of the switch-over:

1. Merge the runner branch to `main`.
2. Delete the old Worker immediately before dispatching the first release or
   promotion from `main`:

   ```sh
   pnpm --filter @dispatch/site exec wrangler delete --name dispatch-update-feeds-v2
   ```

   The v2 path returns 404 until that job deploys. Background checks retry
   later; a manual check shows an error.

3. Cut the first 2.x release from `main`. Any bump turns `2.0.0-beta.N` into
   `2.0.0`. Its publish job writes both feed paths to the main Worker.
4. Check that `https://dispatch.berad.dev/updates/v2/macos/appcast-arm64.xml`
   lists the 2.x release untagged.

Keep writing the v2 path for as long as 1.x installs might still read it.
