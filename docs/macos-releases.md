# macOS releases and updates

The Mac app ships from the same release as Linux: every `vX.Y.Z` GitHub
release carries `dispatch-server.tar.gz` (Linux and standalone binaries) and
the signed, notarized `dispatch-macos-<build>-arm64.zip`. Builds are **arm64
only**; Intel delivery is not implemented. The app is `Dispatch.app` with bundle
ID `dev.bradharris.dispatch.mac`; see [macOS app](macos-app.md) for its service,
data folder, and processes.

## Channels

The temporary **v2 beta** choice follows its own signed feed at
`https://dispatch.berad.dev/updates/v2/macos/appcast-arm64.xml` with no extra Sparkle channels. It is removed when v2 reaches preview. Installing v2 migrates your database and merges projects that use the same repository. Returning to 1.8.x requires restoring a backup.

The Mac picker always shows **v2 beta** because the app cannot tell whether a beta exists. Publish the signed v2 feed before shipping the bridge. An empty signed feed is sufficient. A missing feed causes an update error when someone selects v2.

Remove the `v2` case from `UpdateChannel` in the final 2.0.0 Mac app. As long as the case exists, a Mac with a saved v2 preference keeps reading the v2 feed.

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
An existing bridge install can also opt into v2 beta in Settings → Updates
once a beta with a server artifact is published.

## Workflows

**Release** (`.github/workflows/release.yml`) runs on a manual dispatch
(bump `patch`/`minor`/`major`, commit, tag `main`) or on a pushed
`vX.Y.Z` tag that points at `main` and matches `package.json`. Manual dispatch
is allowed only from `main`.
It verifies, builds the Bun binaries and the Mac app, smoke-tests both, creates one GitHub **prerelease**
with both assets, and only then adds the Mac build to the appcast on the
preview channel. The Mac build number is `build_id.github.run_attempt`.
For release major >= 2 (beta and final alike), `build_id` is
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
documented in the restore guide. The stable and v2 feeds are pruned independently;
a lower restored bundle build therefore does not remove the retained pre-v2 point
or require a feed downgrade.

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
everything live, writes the current appcast as one Worker deployment, and verifies
the public bytes afterwards.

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

## v2 beta releases

1. Merge the bridge PR to main before tagging the first beta so main’s release tooling ignores suffixed tags.
2. Cut `v2.0.0-beta.1` from the runner branch to create the v2 Worker and publish its first feed.
3. Release the bridge on main once the feed is live so Macs that select “v2 beta” can fetch it immediately.

From the repository, cut the next beta with:

```sh
gh workflow run release.yml --ref agt_6500d94e4ff5/agent-4e4ff5 -f version=beta
```

The runner branch publishes the usual signed assets in a GitHub prerelease tagged
`v2.0.0-beta.N`. Beta Macs use the untagged newest build in
`https://dispatch.berad.dev/updates/v2/macos/appcast-arm64.xml` regardless of their channel preference.
The `dispatch-update-feeds-v2` Worker serves its own asset directory. Cloudflare's
[route matching rules](https://developers.cloudflare.com/workers/configuration/routing/routes/#matching-behavior)
give `dispatch.berad.dev/updates/v2/*` precedence over `dispatch.berad.dev/updates/*`.

After releasing plain `v2.0.0` from main, download that run's macOS artifact and
run this command from a checkout containing the v2 publisher, in the usual
authenticated feed-publishing environment, with the artifact extracted to `macos/`:

```sh
python3 scripts/macos_appcast.py publish --v2 --item macos/macos-item.json
```

That build embeds the normal feed URL. Keep the v2 Worker and this final item
available for Macs still running a beta. Remove beta dispatch, tag routing,
version mapping and v2 publication support when retiring the channel. Remove
the Worker, route and `apps/update-feeds-v2` after ending migration support.
