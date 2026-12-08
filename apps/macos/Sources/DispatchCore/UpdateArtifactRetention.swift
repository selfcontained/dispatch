import Foundation

/// What the server reports for a kept pre-v2 point (`pre-v2/<id>/retention.json`).
public struct PreV2Retention: Codable, Equatable {
    public var formatVersion = 1
    public let transactionId: String
    public let previousVersion: String
    public let targetVersion: String
    public let createdAt: Date
    public let committedAt: Date
    public let expiresAt: Date
    public let appPath: String
    public let stateRoot: String
}

extension NativeRecoveryStore {
    static let preV2Retention: TimeInterval = 30 * 24 * 60 * 60
    public var preV2Directory: URL { directory.appendingPathComponent("pre-v2", isDirectory: true) }
    static var isoEncoder: JSONEncoder { let e = JSONEncoder(); e.dateEncodingStrategy = .iso8601; e.outputFormatting = [.prettyPrinted, .sortedKeys]; return e }
    static var isoDecoder: JSONDecoder { let d = JSONDecoder(); d.dateDecodingStrategy = .iso8601; return d }

    /// A committed 1.x → 2.x point is kept 30 days. It is moved (one rename on the same
    /// volume) from `<id>` to `pre-v2/<id>/point`, out of the UUID-named entries every
    /// released 1.x menu prunes, so reinstalling 1.8.x during a restore cannot delete it.
    /// The pinned 1.x launcher records Sparkle build IDs. At handoff both actual bundles
    /// are still present, so read their marketing versions directly. Returns true when the
    /// point is (now) kept; false when this is not a crossing.
    @discardableResult
    func preserveCrossing(_ journal: NativeRecoveryJournal) throws -> Bool {
        guard journal.phase == .committed else { return false }
        let tx = transaction(journal)
        let kept = preV2Directory.appendingPathComponent(journal.id, isDirectory: true)
        let point = kept.appendingPathComponent("point", isDirectory: true)
        if fm.fileExists(atPath: point.path) { return true }
        guard fm.fileExists(atPath: tx.path) else { return false }
        func version(_ app: URL) throws -> String {
            let data = try Data(contentsOf: app.appendingPathComponent("Contents/Info.plist"))
            guard let info = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
                  let version = info["CFBundleShortVersionString"] as? String, !version.isEmpty else {
                throw ConfigurationError("Cannot identify the recovery app version.")
            }
            return version
        }
        let target = URL(fileURLWithPath: journal.appPath)
        // Points marked by earlier 2.0 betas, which kept them in place.
        let legacy = tx.appendingPathComponent("pre-v2-until.json")
        let legacyExpiry = fm.fileExists(atPath: legacy.path) ? try JSONDecoder().decode(Date.self, from: Data(contentsOf: legacy)) : nil
        let previousApp = tx.appendingPathComponent("previous.app")
        // An interrupted ordinary cleanup can leave only its manifest. Distinguish
        // ENOENT from unreadable metadata; a legacy crossing must still fail closed.
        var info = stat()
        if lstat(previousApp.path, &info) != 0 {
            guard errno == ENOENT, legacyExpiry == nil else { throw ConfigurationError("Cannot inspect the previous recovery app.") }
            return false
        }
        let previous = try version(previousApp)
        // No build match: a later 2.x install (e.g. a manual fix) before a retried move
        // must not turn the crossing into an ordinary prune. A 2.x → 2.y point has a
        // 2.x `previous.app`, so it is still discarded.
        let targetVersion = try version(target)
        guard legacyExpiry != nil || (targetVersion.hasPrefix("2.") && previous.hasPrefix("1.")) else { return false }
        let manifest = try fm.attributesOfItem(atPath: tx.appendingPathComponent("manifest.json").path)
        guard let committed = manifest[.modificationDate] as? Date else { throw ConfigurationError("Missing recovery commit time.") }
        let created = (try? fm.attributesOfItem(atPath: tx.path)[.creationDate] as? Date) ?? committed
        let record = PreV2Retention(transactionId: journal.id, previousVersion: previous,
                                    targetVersion: targetVersion, createdAt: created, committedAt: committed,
                                    expiresAt: legacyExpiry ?? committed.addingTimeInterval(Self.preV2Retention),
                                    appPath: journal.appPath, stateRoot: root.path)
        for folder in [preV2Directory, kept] where !fm.fileExists(atPath: folder.path) {
            try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        try Self.durableJSON(record, to: kept.appendingPathComponent("retention.json"), encoder: Self.isoEncoder)
        try Self.durableData(Data(Self.restoreGuide(record, kept: kept).utf8), to: kept.appendingPathComponent("RESTORE.md"))
        guard rename(tx.path, point.path) == 0 else { throw ConfigurationError("Cannot move the pre-v2 recovery point into retention.") }
        try Self.syncDirectory(directory); try Self.syncDirectory(kept)
        if fm.fileExists(atPath: point.appendingPathComponent("pre-v2-until.json").path) {
            try? fm.removeItem(at: point.appendingPathComponent("pre-v2-until.json"))
        }
        return true
    }

    /// After handoff, discard terminal snapshots; a committed crossing moves into retention.
    /// Kept pre-v2 points are removed once expired; their small record stays for the report.
    /// Keep the root journal, quarantine receipts and unfinished transactions.
    @discardableResult
    public func pruneHistory(now: Date = Date()) throws -> Int {
        try initialize()
        let lease = try RecoveryLease(directory.appendingPathComponent("transaction.lock"))
        defer { withExtendedLifetime(lease) {} }
        guard let current = try read(), current.terminal,
              handoff(for: current)?.handled == true else { return 0 }
        var removed = 0
        var deferred = false
        for url in try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            guard UUID(uuidString: url.lastPathComponent) != nil else { continue }
            do {
                guard try fm.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType == .typeDirectory else { continue }
                let manifest = url.appendingPathComponent("manifest.json")
                guard let attrs = try? fm.attributesOfItem(atPath: manifest.path),
                      attrs[.type] as? FileAttributeType == .typeRegular,
                      (attrs[.size] as? NSNumber)?.intValue ?? Int.max <= 1024 * 1024,
                      let data = try? Data(contentsOf: manifest),
                      let journal = try? JSONDecoder().decode(NativeRecoveryJournal.self, from: data),
                      journal.id == url.lastPathComponent, journal.instanceID == current.instanceID,
                      journal.appPath == current.appPath, journal.terminal else { continue }
                // A failure throws before anything below removes the point.
                if try preserveCrossing(journal) { continue }
                try Self.makeArtifactDirectoryRemovable(url)
                // A completed rollback no longer needs either displaced copy. Remove the
                // manifest last so an interrupted cleanup can discover and retry the rest.
                for artifact in [directory.appendingPathComponent("failed-state-" + journal.id),
                                 URL(fileURLWithPath: journal.appPath + ".failed-" + journal.id)] {
                    if fm.fileExists(atPath: artifact.path) { try Self.removeArtifact(artifact) }
                }
                for child in try fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) where child.lastPathComponent != "manifest.json" {
                    try Self.removeArtifact(child)
                }
                try fm.removeItem(at: manifest)
                try fm.removeItem(at: url)
                removed += 1
            } catch { deferred = true }
        }
        if fm.fileExists(atPath: preV2Directory.path) {
            for kept in try fm.contentsOfDirectory(at: preV2Directory, includingPropertiesForKeys: nil) {
                guard UUID(uuidString: kept.lastPathComponent) != nil else { continue }
                let point = kept.appendingPathComponent("point", isDirectory: true)
                guard let data = try? Data(contentsOf: kept.appendingPathComponent("retention.json")),
                      let record = try? Self.isoDecoder.decode(PreV2Retention.self, from: data),
                      record.transactionId == kept.lastPathComponent,
                      record.expiresAt <= now,
                      (try? fm.attributesOfItem(atPath: point.path)[.type] as? FileAttributeType) == .typeDirectory else { continue }
                do {
                    try Self.removeArtifact(point)
                    try? fm.removeItem(at: kept.appendingPathComponent("RESTORE.md"))
                    removed += 1
                } catch { deferred = true }
            }
        }
        if deferred { throw ConfigurationError("Some completed update artifacts could not be removed; cleanup will retry.") }
        return removed
    }

    static func durableData(_ data: Data, to url: URL) throws {
        let temp = url.deletingLastPathComponent().appendingPathComponent(".guide-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: temp) }
        let fd = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw ConfigurationError("Cannot write the recovery guide.") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try file.write(contentsOf: data); try file.synchronize()
        guard rename(temp.path, url.path) == 0 else { throw ConfigurationError("Cannot write the recovery guide.") }
        try syncDirectory(url.deletingLastPathComponent())
    }

    static func restoreGuide(_ r: PreV2Retention, kept: URL) -> String {
        func q(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        let date = ISO8601DateFormatter()
        return """
        # Restore Dispatch \(r.previousVersion) from before the \(r.targetVersion) update

        This folder is the verified backup the Dispatch Mac app took immediately before
        updating from \(r.previousVersion) to \(r.targetVersion).
        Transaction: `\(r.transactionId)`.
        Created: \(date.string(from: r.createdAt)). Committed: \(date.string(from: r.committedAt)).
        The update migrated the database, so \(r.previousVersion) cannot run against the current
        data. Restoring puts back the \(r.previousVersion) app and its data folder, including the
        PostgreSQL cluster, exactly as they were before the update.

        **Everything done after the update is lost**: projects, agents, tasks, chat,
        uploaded files, settings and remote runner pairings changed since then.
        Get the owner's explicit approval for that loss first.

        Dispatch deletes `point/` on \(date.string(from: r.expiresAt)), 30 days after the
        update. Copy this folder elsewhere first if you need more time.

        ## What is here

        | Path | Contents |
        | --- | --- |
        | `point/previous.app` | The signed \(r.previousVersion) app |
        | `point/state/` | The stopped data folder `\(r.stateRoot)`, including `postgres/` |
        | `point/manifest.json` | The update journal for this backup |
        | `retention.json` | Versions, dates and original paths |

        Not included: `\(r.stateRoot)/files`, the agent media directory.
        Carry it across from the current install in step 5. Project repositories and
        worktrees outside the data folder are not part of the backup.

        ## Procedure

        Run steps 1–6 in one shell. Step 7 runs on each remote runner. Stop on any error.

        ```sh
        POINT=\(q(kept.appendingPathComponent("point").path))
        APP=\(q(r.appPath))
        DATA=\(q(r.stateRoot))
        STAMP=$(date +%Y%m%d%H%M%S)
        ```

        ### 1. Stop Dispatch

        In the menu bar choose **Dispatch → Stop Server**, turn off **Install Updates
        Automatically**, then choose **Quit Dispatch**. Then:

        ```sh
        launchctl bootout "gui/$(id -u)/dev.bradharris.dispatch.mac.server"
        waited=0
        while launchctl print "gui/$(id -u)/dev.bradharris.dispatch.mac.server"; do
          if [ "$waited" -ge 60 ]; then
            echo "Service still present after 60 seconds. Stop without moving any data."
            exit 1
          fi
          sleep 2
          waited=$((waited + 2))
        done
        ```

        Continue only when launchctl reports that the service was not found.
        On any other error, stop without moving any data.
        Check for remaining service, worker and database processes:

        ```sh
        if pgrep -fl "Dispatch Service|Dispatch Worker|$APP/Contents/Helpers/Postgres|$DATA/postgres"; then
          false
        else
          test "$?" -eq 1
        fi
        test ! -e "$DATA/postgres/postmaster.pid"
        echo database-stopped
        ```

        Agent hosts have separate sessions and can outlive the server. List processes
        from this app:

        ```sh
        pgrep -fl "$APP/Contents/Helpers/dispatch" || test "$?" -eq 1
        ```

        Each line is an agent host, its launcher shell, or the built-in runner.
        Stop the listed PIDs with `kill -TERM <PID>`, then repeat the check.
        If any remain after ten seconds, use `kill -KILL <PID>` and check again.
        Stop any other client that writes to this database. Repeat all process checks;
        each must print nothing before moving the data folder.

        ### 2. Verify this backup

        ```sh
        codesign --verify --deep --strict "$POINT/previous.app"
        echo app-ok
        defaults read "$POINT/previous.app/Contents/Info" CFBundleShortVersionString   # \(r.previousVersion)
        cat "$POINT/state/postgres/PG_VERSION"
        echo # the cluster's major version
        grep -o '"phase":"[a-zA-Z]*"' "$POINT/manifest.json"   # "phase":"committed"
        ```

        ### 3. Move the current install aside

        ```sh
        mv "$DATA" "$DATA.v2-$STAMP"
        mv "$APP" "$APP.v2-$STAMP"
        ```

        ### 4. Put the backup in place

        `ditto` copies, so this folder stays intact until the result is accepted. If
        the disk is short of space, use `mv` instead.

        ```sh
        ditto "$POINT/previous.app" "$APP"
        ditto "$POINT/state" "$DATA"
        chmod 700 "$DATA"
        ```

        Sparkle's channel lives outside the data folder in UserDefaults. Reset it
        before opening the restored app. The bundle identifier selects this app's domain:

        ```sh
        BUNDLE_ID=$(defaults read "$APP/Contents/Info" CFBundleIdentifier)
        defaults write "$BUNDLE_ID" DispatchUpdateChannel -string stable
        defaults read "$BUNDLE_ID" DispatchUpdateChannel   # must print stable
        ```

        ### 5. Carry agent media across

        ```sh
        if [ -d "$DATA.v2-$STAMP/files" ]; then
          mv "$DATA.v2-$STAMP/files" "$DATA/files"
        fi
        ```

        The restored database has no record of files uploaded after the update.
        Carrying media across preserves older attachments but does not make new ones
        visible. List newer files, copy out what the owner wants to keep, and upload
        again whatever an agent needs:

        ```sh
        if [ -d "$DATA/files" ]; then
          find "$DATA/files" -type f -newer "$POINT/manifest.json"
        fi
        ```

        ### 6. Start and check

        ```sh
        open "$APP"
        ```

        Choose **Start Server** if it is not running. The database can also hold a
        `release_channel` setting of `v2`. Reset it using the restored app's client
        and its current managed database credentials:

        ```sh
        python3 - "$APP" "$DATA" <<'PYTHON'
        import json, os, subprocess, sys, urllib.parse
        app, data = sys.argv[1:]
        with open(data + "/local-database.json") as f:
            url = urllib.parse.urlsplit(json.load(f)["databaseURL"])
        env = dict(os.environ, PGHOST=url.hostname, PGPORT=str(url.port),
                   PGUSER=urllib.parse.unquote(url.username),
                   PGPASSWORD=urllib.parse.unquote(url.password),
                   PGDATABASE=urllib.parse.unquote(url.path[1:]), PGCONNECT_TIMEOUT="5")
        subprocess.run([app + "/Contents/Helpers/Postgres/bin/psql", "-X",
                        "-v", "ON_ERROR_STOP=1", "-c",
                        "UPDATE settings SET value = 'stable', updated_at = now() WHERE key = 'release_channel' AND value = 'v2'"],
                       env=env, check=True)
        PYTHON
        ```

        Expect `UPDATE 1`, or `UPDATE 0` if the setting was not `v2`.
        The Mac app opens your default browser. In every open Dispatch tab and
        installed web app window, choose Settings → Updates → **Reload**, or reload
        with the cache bypassed using Cmd+Shift+R. This replaces the cached v2 bundle.
        Settings → Updates must show \(r.previousVersion). Confirm the native app's
        Settings → About → Updates channel is Stable. If you previously used Preview, select
        it again there. Spot-check projects, agents and files.

        Keep **Install Updates Automatically** off until the reason for rolling back
        is fixed. Keep `$DATA.v2-$STAMP` and `$APP.v2-$STAMP` until the owner accepts
        the result; then remove them.

        ### 7. Remote runners

        \(r.previousVersion) has no runner listener. Paired runners keep retrying and
        their agents are lost with the v2 data. Their worktrees stay on the runner.
        On each Linux runner machine, stop its service and remaining agent hosts:

        ```sh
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
        ```

        Reboot only if the hosts cannot be stopped.
        Stop manually launched runners in their terminal instead. Once this install
        runs v2 again, run the connect command from Settings → Runners on each runner,
        approve it, then restart its service:

        ```sh
        sudo systemctl enable --now dispatch-runner.service
        ```

        """
    }
}

/// Sparkle normally removes its installer workspace on exit. Dispatch may have to
/// boot out that installer to defer a busy update, bypassing its normal exit path.
/// Clean only the Installation workspace, while the updater is idle and launchd
/// proves neither installer nor progress agent exists. Never touch resumable data.
public struct SparkleInstallationCache {
    public let directory: URL
    public init(caches: URL, bundleIdentifier: String) throws {
        guard !bundleIdentifier.isEmpty, bundleIdentifier != ".", bundleIdentifier != "..",
              !bundleIdentifier.contains("/"), !bundleIdentifier.hasSuffix(".app") else {
            throw ConfigurationError("Invalid updater cache identifier.")
        }
        directory = caches.appendingPathComponent(bundleIdentifier, isDirectory: true)
            .appendingPathComponent("org.sparkle-project.Sparkle/Installation", isDirectory: true)
    }
    @discardableResult
    public func prune(installerAbsent: () -> Bool) throws -> Int {
        let fm = FileManager.default
        guard directory.resolvingSymlinksInPath() == directory.standardizedFileURL else {
            throw ConfigurationError("Updater cache paths cannot contain symbolic links.")
        }
        guard installerAbsent(), fm.fileExists(atPath: directory.path) else { return 0 }
        let started = Date()
        var removed = 0
        for url in try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            let attrs = try fm.attributesOfItem(atPath: url.path)
            guard attrs[.type] as? FileAttributeType == .typeDirectory,
                  let modified = attrs[.modificationDate] as? Date, modified <= started else { continue }
            // Recheck before every removal; an unknown launchctl result is not absence.
            guard installerAbsent() else { break }
            try NativeRecoveryStore.removeArtifact(url)
            removed += 1
        }
        return removed
    }
}
