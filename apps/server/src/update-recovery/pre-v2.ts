import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  hashRegular,
  readPrivate,
  syncDirectory,
  writeAtomic,
} from "./files.js";
import {
  RecoveryStore,
  type RecoveryManifest,
  type RecoveryTransaction,
} from "./store.js";

/**
 * The 1.x → 2.x crossing migrates the database one way, so its verified
 * pre-update point is kept for 30 days after commit. Every other update's
 * point is still discarded on commit.
 *
 * Linux: the installed 1.8.x helper commits the crossing and immediately
 * prunes `points/<tx>`; the v2 code cannot change that helper. While the
 * probation server is still unready, every sealed point file is hard-linked
 * into `pre-v2/<tx>/point` on the same filesystem, so the old helper's prune
 * only removes one name of each file. Readiness waits for the links, so the
 * helper cannot commit a crossing without them. The integrity seal (hashing)
 * has no time budget and is finished by a later maintenance run if the
 * probation process is stopped first. Nothing here deletes an unexpired point
 * of a committed crossing.
 */
export const PRE_V2_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface PreV2RecoveryPoint {
  transactionId: string;
  platform: "linux" | "macos";
  status: "kept" | "unverified" | "missing" | "expired";
  previousVersion: string | null;
  targetVersion: string | null;
  /** The folder holding RESTORE.md and the backup itself. */
  path: string | null;
  restoreGuide: string | null;
  sizeBytes: number | null;
  createdAt: string | null;
  expiresAt: string;
  reason: string | null;
  notIncluded: string[];
}

export interface LinuxPreV2Layout {
  stateRoot: string;
  runtime: string;
  envFile: string;
  service: string;
  database: string;
  databaseOwner: string;
  databaseHost: string;
  databasePort: number;
}

export function isCrossing(tx: {
  previous: { version: string };
  target: { version: string };
}) {
  return /^v?1\./.test(tx.previous.version) && /^v?2\./.test(tx.target.version);
}

const archive = (store: RecoveryStore) => path.join(store.root, "pre-v2");
async function privateDirectory(directory: string) {
  await mkdir(directory, { mode: 0o700, recursive: true });
  await RecoveryStore.checkDirectory(directory);
}
async function exists(file: string) {
  return lstat(file).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  );
}

/** Linux exclusions, mirroring the checkpoint's inventory exclusions. */
export function linuxNotIncluded(stateRoot: string): string[] {
  return [
    `${path.join(stateRoot, "cache")} (re-downloadable cache)`,
    `${path.join(stateRoot, "files-secrets")} (short-lived secret values)`,
    "Project repositories and worktrees outside the state directory",
  ];
}

/**
 * Only a 1.x → 2.x crossing may withhold probation readiness. Decide that
 * from the journal alone, before any enrollment checks, so an ordinary update
 * is never rolled back by this step. A journal that cannot be read also stops
 * the helper's own commit (it re-reads and verifies it), so nothing can
 * commit unkept; readiness is not withheld for it here.
 */
export async function keepIfCrossing(
  recoveryRoot: string,
  id: string,
  keep: () => Promise<unknown>
): Promise<boolean> {
  let crossing = false;
  try {
    const tx = await (await RecoveryStore.open(recoveryRoot)).read(id);
    crossing = tx.phase === "probation" && isCrossing(tx);
  } catch {
    return true;
  }
  if (crossing) await keep();
  return true;
}

/**
 * Runs in the probation server before it reports ready. Returns false when
 * the transaction is not a crossing in probation (nothing to keep). Throws
 * when the point cannot be kept: the caller must then withhold readiness so
 * the crossing never commits without it.
 */
export async function keepPreV2(
  store: RecoveryStore,
  id: string,
  instance: string,
  layout: LinuxPreV2Layout
): Promise<boolean> {
  const tx = await store.read(id);
  if (tx.instanceId !== instance || tx.phase !== "probation" || !isCrossing(tx))
    return false;
  // Checks the manifest against the journal digest; hashing the files is the
  // seal's job, so readiness never waits on reading the whole dump.
  const manifest = await store.readManifest(id);
  await privateDirectory(archive(store));
  const directory = path.join(archive(store), id);
  await privateDirectory(directory);
  const point = path.join(directory, "point");
  await privateDirectory(point);
  const source = path.join(store.root, "points", id);
  for (const name of [
    ...manifest.files.map((file) => String(file.slot)),
    "manifest.json",
  ]) {
    const origin = path.join(source, name);
    const destination = path.join(point, name);
    const [from, to] = await Promise.all([
      lstat(origin),
      lstat(destination).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }),
    ]);
    if (!from.isFile()) throw new Error("Recovery point file must be regular");
    if (to && to.isFile() && to.ino === from.ino && to.dev === from.dev)
      continue;
    // Only a partial earlier attempt can leave a different file here; the
    // original point still exists during probation, so replacing it is safe.
    if (to) await rm(destination, { recursive: true, force: true });
    try {
      await link(origin, destination);
    } catch (error) {
      // A filesystem without hard links: a full copy, still before readiness.
      if (
        !["EPERM", "ENOTSUP", "EXDEV", "EMLINK", "EOPNOTSUPP"].includes(
          (error as NodeJS.ErrnoException).code ?? ""
        )
      )
        throw error;
      await copyFile(origin, destination, constants.COPYFILE_EXCL);
      await chmod(destination, 0o600);
      await syncFile(destination);
    }
  }
  await writeGuide(store, directory, tx, manifest, layout);
  await syncDirectory(point);
  await syncDirectory(directory);
  await syncDirectory(archive(store));
  await syncDirectory(store.root);
  return true;
}

async function syncFile(file: string) {
  const handle = await open(file, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function sealed(directory: string, tx: RecoveryTransaction) {
  let marker;
  try {
    marker = await readPrivate(path.join(directory, "complete"), {
      maxBytes: 64,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return (
    marker === tx.manifestSha256 &&
    (await hashRegular(path.join(directory, "point", "manifest.json"))) ===
      marker
  );
}

async function readKeptManifest(
  directory: string,
  tx: RecoveryTransaction
): Promise<RecoveryManifest> {
  const file = path.join(directory, "point", "manifest.json");
  if ((await hashRegular(file)) !== tx.manifestSha256)
    throw new Error("Kept manifest does not match the update journal");
  return JSON.parse(await readPrivate(file)) as RecoveryManifest;
}

/**
 * Hash-verifies the kept files and writes `complete`. Idempotent and never
 * deletes: a mismatch is recorded as the reason and the files stay for
 * inspection. No time budget.
 */
export async function sealPreV2(
  store: RecoveryStore,
  id: string,
  instance: string
): Promise<boolean> {
  const tx = await store.read(id);
  if (tx.instanceId !== instance || !isCrossing(tx)) return false;
  if (!["probation", "committed"].includes(tx.phase)) return false;
  const directory = path.join(archive(store), id);
  await RecoveryStore.checkDirectory(directory);
  if (await sealed(directory, tx)) return true;
  try {
    await RecoveryStore.checkDirectory(path.join(directory, "point"));
    const manifest = await readKeptManifest(directory, tx);
    for (const file of manifest.files) {
      const kept = path.join(directory, "point", String(file.slot));
      const stat = await lstat(kept);
      if (
        !stat.isFile() ||
        stat.size !== file.bytes ||
        (await hashRegular(kept)) !== file.sha256
      )
        throw new Error("Kept file does not match its manifest");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    await writeAtomic(
      path.join(directory, "reason"),
      "The kept files did not match their manifest. They are left in place for inspection."
    );
    return false;
  }
  await writeAtomic(path.join(directory, "complete"), tx.manifestSha256!);
  await rm(path.join(directory, "reason"), { force: true });
  return true;
}

/**
 * Journal timestamps are authoritative even after the pinned helper pruned
 * the original point or moved active.json to a later update. With `cleanup`
 * (maintenance under the instance lease) it removes points of rolled-back or
 * aborted crossings and expired points, and finishes any pending seal.
 */
export async function preV2History(
  store: RecoveryStore,
  instance: string,
  stateRoot: string,
  cleanup = false,
  now = Date.now()
): Promise<PreV2RecoveryPoint[]> {
  const history: PreV2RecoveryPoint[] = [];
  let names: string[];
  try {
    names = await readdir(path.join(store.root, "transactions"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  for (const id of names.sort()) {
    if (!z.string().uuid().safeParse(id).success) continue;
    const tx = await store.read(id).catch(() => null);
    if (!tx || tx.instanceId !== instance || !isCrossing(tx)) continue;
    const directory = path.join(archive(store), id);
    const present = await exists(directory);
    if (tx.phase === "rolled-back" || tx.phase === "aborted") {
      // The update did not happen; 1.8.x still runs on its own database.
      if (cleanup && present) {
        await RecoveryStore.checkDirectory(directory);
        await rm(directory, { recursive: true });
      }
      continue;
    }
    if (tx.phase !== "committed") continue;
    const expires = Date.parse(tx.updatedAt) + PRE_V2_RETENTION_MS;
    const entry: PreV2RecoveryPoint = {
      transactionId: id,
      platform: "linux",
      status: "missing",
      previousVersion: tx.previous.version,
      targetVersion: tx.target.version,
      path: null,
      restoreGuide: null,
      sizeBytes: null,
      createdAt: null,
      expiresAt: new Date(expires).toISOString(),
      reason: null,
      notIncluded: linuxNotIncluded(stateRoot),
    };
    history.push(entry);
    if (now >= expires) {
      if (cleanup && present) {
        await RecoveryStore.checkDirectory(directory);
        await rm(directory, { recursive: true });
      }
      entry.status = "expired";
      entry.reason = "The 30-day retention ended.";
      continue;
    }
    const point = path.join(directory, "point");
    if (!present || !(await exists(path.join(point, "manifest.json")))) {
      entry.reason =
        "The update committed without a kept copy (it predates reliable retention).";
      continue;
    }
    try {
      await RecoveryStore.checkDirectory(directory);
      let ok = await sealed(directory, tx);
      if (!ok && cleanup) ok = await sealPreV2(store, id, instance);
      const manifest = await readKeptManifest(directory, tx);
      entry.path = directory;
      entry.restoreGuide = (await exists(path.join(directory, "RESTORE.md")))
        ? path.join(directory, "RESTORE.md")
        : null;
      entry.createdAt = manifest.createdAt;
      entry.sizeBytes = manifest.files.reduce((sum, f) => sum + f.bytes, 0);
      entry.status = ok ? "kept" : "unverified";
      if (!ok)
        entry.reason = await readPrivate(path.join(directory, "reason"), {
          maxBytes: 4096,
        }).catch(() => "The integrity check has not finished yet.");
    } catch {
      entry.path = directory;
      entry.status = "unverified";
      entry.reason =
        "The kept copy could not be read. It is left in place for inspection.";
    }
  }
  return history;
}

function shell(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** RESTORE.md, files.tsv, dirs.tsv and SHA256SUMS with this point's paths. */
async function writeGuide(
  store: RecoveryStore,
  directory: string,
  tx: RecoveryTransaction,
  manifest: RecoveryManifest,
  layout: LinuxPreV2Layout
) {
  const point = path.join(directory, "point");
  const work = path.join(`${store.root}.staging`, tx.id);
  const slot = (name: string) =>
    manifest.files.find((file) => file.source === path.join(work, name))?.slot;
  const inventorySlot = slot("inventory.json");
  const metadataSlot = slot("database-metadata.json");
  const dumpSlot = manifest.files.find((f) => f.role === "database")?.slot;
  const runtimeFile = manifest.files.find((f) => f.role === "runtime");
  const directories: Array<{ relative: string; mode: number }> = [];
  if (inventorySlot !== undefined) {
    const inventory = JSON.parse(
      await readPrivate(path.join(point, String(inventorySlot)))
    ) as {
      roots?: Array<{
        path: string;
        directories: Array<{ relative: string; mode: number }>;
      }>;
    };
    for (const root of inventory.roots ?? [])
      if (root.path === layout.stateRoot) directories.push(...root.directories);
  }
  const octal = (mode: number) => mode.toString(8).padStart(4, "0");
  await writeAtomic(
    path.join(directory, "files.tsv"),
    manifest.files
      .map((f) =>
        [f.slot, f.role, octal(f.mode), f.sha256, f.bytes, f.source].join("\t")
      )
      .join("\n") + "\n"
  );
  await writeAtomic(
    path.join(directory, "dirs.tsv"),
    directories
      .map((d) => `${octal(d.mode)}\t${d.relative || "."}`)
      .join("\n") + "\n"
  );
  await writeAtomic(
    path.join(directory, "SHA256SUMS"),
    manifest.files.map((f) => `${f.sha256}  point/${f.slot}`).join("\n") +
      `\n${tx.manifestSha256}  point/manifest.json\n`
  );
  const dir = shell(directory);
  const state = shell(layout.stateRoot);
  const recovery = shell(store.root);
  const db = layout.database;
  const guide = `# Restore Dispatch ${tx.previous.version} from before the ${tx.target.version} update

This folder is the verified backup Dispatch took on this machine immediately
before updating from ${tx.previous.version} to ${tx.target.version}
(update transaction \`${tx.id}\`, backup created ${manifest.createdAt}).
The update migrated the database, so ${tx.previous.version} cannot run against the
current database. Restoring puts back the database, the state directory and the
${tx.previous.version} executable exactly as they were before the update.

**Everything done after the update is lost**: projects, agents, tasks, chat,
uploaded files and settings changed since then, and the pairing of any remote
runner. Files uploaded after the update stay on disk but ${tx.previous.version} cannot show
them (step 6). Get the owner's explicit approval for that loss first.

Dispatch keeps this folder for 30 days after the update committed, then deletes
it. Copy it elsewhere first if you need more time.

## What is here

| Path | Contents |
| --- | --- |
| \`point/<slot>\` | Backup files, named by slot number |
| \`point/manifest.json\` | Original manifest (slot, role, source path, size, SHA-256, mode) |
| \`files.tsv\` | The manifest as tab-separated \`slot role mode sha256 bytes source\` |
| \`dirs.tsv\` | State directories to recreate, as \`mode relative-path\` |
| \`SHA256SUMS\` | Checksums for \`sha256sum -c\` |
| \`complete\` | SHA-256 of \`point/manifest.json\` once Dispatch verified every file |

Slots: runtime executable = \`${runtimeFile?.slot ?? "?"}\`, database dump
(pg_dump custom format) = \`${dumpSlot ?? "?"}\`, database metadata =
\`${metadataSlot ?? "?"}\`, state inventory = \`${inventorySlot ?? "?"}\`. All other
\`state\` slots are files under \`${layout.stateRoot}\`.

Not included: ${linuxNotIncluded(layout.stateRoot).join("; ")}.

## Procedure

Run steps 1–7 in one shell, as the user that runs the Dispatch service; step 8
runs on each remote runner. Stop on any error.

\`\`\`sh
DIR=${dir}
STATE=${state}
RECOVERY=${recovery}
SERVICE=${shell(layout.service)}
RUNTIME=${shell(layout.runtime)}
STAMP=$(date +%Y%m%d%H%M%S)
\`\`\`

### 1. Stop Dispatch

\`\`\`sh
systemctl --user stop "$SERVICE"
case "$(systemctl --user is-active "$SERVICE")" in inactive|failed) ;; *) exit 1 ;; esac
\`\`\`

Agent hosts outlive the service by design (\`KillMode=process\`), and they belong
to the v2 install. List every process still running from this install:

\`\`\`sh
pgrep -u "$(id -u)" -fa -- "$RUNTIME" || test "$?" -eq 1
\`\`\`

Each line is an agent host (\`… agent-host --state …\`), the login shell that
started one (\`… runner-agent-host …\`), or the built-in runner
(\`… local-runner\`). If it printed anything, stop them and check again:

\`\`\`sh
pkill -TERM -u "$(id -u)" -f -- "$RUNTIME" || test "$?" -eq 1
sleep 10
if pgrep -u "$(id -u)" -fa -- "$RUNTIME"; then
  pkill -KILL -u "$(id -u)" -f -- "$RUNTIME" || test "$?" -eq 1
  sleep 2
else
  test "$?" -eq 1
fi
if pgrep -u "$(id -u)" -fa -- "$RUNTIME"; then
  false
else
  test "$?" -eq 1
fi
\`\`\`

Stop any other client that writes to the database.

### 2. Verify this backup

\`\`\`sh
cd "$DIR"
sha256sum -c SHA256SUMS     # every line must say OK
if [ -e complete ]; then
  test "$(cat complete)" = "$(sha256sum point/manifest.json | cut -d' ' -f1)"
fi
echo verified
cat "$RECOVERY/transactions/${tx.id}"
# must show "phase":"committed", previous ${tx.previous.version}, target ${tx.target.version}
\`\`\`

If \`complete\` is missing, the \`sha256sum -c\` result alone is the check.

### 3. Put the database back

The backup is a pg_dump of database \`${db}\` (owner \`${layout.databaseOwner}\`). Keep the
migrated v2 database under a new name, then restore the backup under the
original name. Connection settings go in libpq environment variables, never
in command arguments, so the password is not visible in the process list:

\`\`\`sh
export PGHOST=${shell(layout.databaseHost)} PGPORT=${layout.databasePort} PGUSER=${shell(layout.databaseOwner)}
export PGPASSWORD="$(sed -n 's/^DATABASE_URL=//p' ${shell(layout.envFile)} | sed 's/^"//; s/"$//' |
  python3 -c 'import sys, urllib.parse as u; print(u.unquote(u.urlsplit(sys.stdin.read().strip()).password or ""))')"
cat "$DIR/point/${metadataSlot ?? "<metadata slot>"}"
echo   # note serverMajor and toolMajor
pg_restore --version                     # major must equal toolMajor
psql -d postgres -v ON_ERROR_STOP=1 \\
  -c "ALTER DATABASE \\"${db}\\" RENAME TO \\"${db}_v2_$STAMP\\"" \\
  -c "CREATE DATABASE \\"${db}\\" WITH TEMPLATE template0" \\
  -c "REVOKE CONNECT ON DATABASE \\"${db}\\" FROM PUBLIC"
pg_restore --format=custom --exit-on-error --single-transaction \\
  --dbname=${shell(db)} "$DIR/point/${dumpSlot ?? "<dump slot>"}"
psql -d ${shell(db)} -c 'select count(*) from pgmigrations'
\`\`\`

Use the PostgreSQL client tools whose major version matches \`toolMajor\`.

The backup holds the release channel \`v2\`: choosing it is what offered this
update, and no earlier choice is recorded. Set it back to Stable, or the
restored install offers ${tx.target.version} again at once. It prints \`UPDATE 1\`
(\`UPDATE 0\` if the channel was not \`v2\`):

\`\`\`sh
psql -d ${shell(db)} -v ON_ERROR_STOP=1 \\
  -c "UPDATE settings SET value = 'stable', updated_at = now() WHERE key = 'release_channel' AND value = 'v2'"
unset PGPASSWORD
\`\`\`

If the install followed Preview before, pick it again in Settings → Updates
after step 7.

### 4. Put the state directory back

Build the old tree beside the current one, then swap them:

\`\`\`sh
NEW="$STATE.pre-v2-$STAMP"
mkdir -m 700 "$NEW"
while IFS="$(printf '\\t')" read -r mode rel; do
  mkdir -p -m 700 "$NEW/$rel"
done < "$DIR/dirs.tsv"
while IFS="$(printf '\\t')" read -r slot role mode sha bytes source; do
  [ "$role" = state ] || continue
  case "$source" in "$STATE"/*) ;; *) continue ;; esac
  install -m "$mode" "$DIR/point/$slot" "$NEW/\${source#"$STATE"/}"
done < "$DIR/files.tsv"
tac "$DIR/dirs.tsv" | while IFS="$(printf '\\t')" read -r mode rel; do
  chmod "$mode" "$NEW/$rel"
done
mv "$STATE" "$STATE.v2-$STAMP"
mv "$NEW" "$STATE"
\`\`\`

### 5. Put the ${tx.previous.version} executable back

\`\`\`sh
install -m ${runtimeFile ? octal(runtimeFile.mode) : "0755"} "$DIR/point/${runtimeFile?.slot ?? "<runtime slot>"}" "$RUNTIME.restore"
mv "$RUNTIME.restore" "$RUNTIME"
sha256sum "$RUNTIME"                     # must equal ${tx.previous.sha256}
\`\`\`

A later update that rolled back can have pointed the enrollment at another
database. Check which one it names:

\`\`\`sh
grep -o '"database":"[^"]*"' "$RECOVERY/installation.json"   # expected: "database":"${db}"
\`\`\`

**Only if it printed another name**, make it name \`${db}\` again. That other
database is the v2 one in use before this restore, so keep or drop it
deliberately:

\`\`\`sh
python3 -c 'import json, sys; p = sys.argv[1]; d = json.load(open(p)); d["policy"]["database"] = sys.argv[2]; open(p, "w").write(json.dumps(d, separators=(",", ":")))' "$RECOVERY/installation.json" ${shell(db)}
grep -o '"database":"[^"]*"' "$RECOVERY/installation.json"   # must print "database":"${db}"
\`\`\`

Otherwise leave \`$RECOVERY\` (the helper, journals and \`installation.json\`) and
the systemd unit as they are.

### 6. Files uploaded after the update

The restored database has no record of them, so ${tx.previous.version} neither lists nor
serves them, even if they are copied into \`$STATE/files\`. They stay in the
moved-aside v2 tree. List them:

\`\`\`sh
if [ -d "$STATE.v2-$STAMP/files" ]; then
  find "$STATE.v2-$STAMP/files" -type f -newer "$DIR/point/manifest.json"
fi
\`\`\`

Copy out what the owner wants to keep, and upload again whatever an agent needs.

### 7. Start and check

\`\`\`sh
systemctl --user start "$SERVICE"
test "$(systemctl --user is-active "$SERVICE")" = active
journalctl --user -u "$SERVICE" -n 50 --no-pager ||
  sudo journalctl _SYSTEMD_USER_UNIT="$SERVICE.service" _UID="$(id -u)" -n 50 --no-pager
\`\`\`

Every open Dispatch tab and installed app window still runs the cached v2 app,
which calls v2-only APIs that ${tx.previous.version} answers with 404, and can show the
right version number anyway. In each one, open Settings → Updates and press
**Reload**, or reload with the cache bypassed (Ctrl+Shift+R, or Cmd+Shift+R on
a Mac). Then confirm Settings → Updates shows ${tx.previous.version}, the channel is Stable and no
update is offered, and spot-check projects, agents and files.

Do not apply the ${tx.target.version} update again until the reason for rolling back is
fixed. Keep \`$STATE.v2-$STAMP\` and the \`${db}_v2_$STAMP\` database until the
owner accepts the result; then remove them.

### 8. Remote runners

${tx.previous.version} has no runner listener, and the restored database has no record
of runners paired after the update, so a paired runner keeps retrying its
connection. Agents that ran on it are lost with the rest of the v2 data; their
worktrees stay on the runner. Its agent hosts outlive the service.
On each runner machine:

\`\`\`sh
sudo systemctl disable --now dispatch-runner.service
test "$(systemctl is-enabled dispatch-runner.service)" = disabled
case "$(systemctl is-active dispatch-runner.service)" in inactive|failed) ;; *) exit 1 ;; esac
RUNNER_HOSTS='[/]opt/dispatch-runner/dispatch agent-host --state /var/lib/dispatch-runner/runner/hosts/'
sudo pgrep -fa -- "$RUNNER_HOSTS" || test "$?" -eq 1
if sudo pgrep -f -- "$RUNNER_HOSTS" > /dev/null; then
  sudo pkill -TERM -f -- "$RUNNER_HOSTS" || test "$?" -eq 1
  sleep 10
  if sudo pgrep -fa -- "$RUNNER_HOSTS"; then
    sudo pkill -KILL -f -- "$RUNNER_HOSTS" || test "$?" -eq 1
    sleep 2
  else
    test "$?" -eq 1
  fi
else
  test "$?" -eq 1
fi
if sudo pgrep -fa -- "$RUNNER_HOSTS"; then
  false
else
  test "$?" -eq 1
fi
\`\`\`

Reboot only if the hosts cannot be stopped.

To use it again once this install is on v2, run the connect command from
Settings → Runners on it (this replaces its old credentials), approve it, then
\`sudo systemctl enable --now dispatch-runner.service\`.
`;
  await writeAtomic(path.join(directory, "RESTORE.md"), guide);
}
