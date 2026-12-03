import Foundation

extension NativeRecoveryStore {
    static let preV2Retention: TimeInterval = 30 * 24 * 60 * 60
    /// The pinned 1.x launcher records Sparkle build IDs. At handoff both actual
    /// bundles are still present, so read their marketing versions directly.
    func recordCrossingExpiry(_ journal: NativeRecoveryJournal) throws {
        guard journal.phase == .committed else { return }
        let point = transaction(journal)
        let marker = point.appendingPathComponent("pre-v2-until.json")
        guard !fm.fileExists(atPath: marker.path) else { return }
        let target = URL(fileURLWithPath: journal.appPath)
        func version(_ app: URL) -> String? {
            NSDictionary(contentsOf: app.appendingPathComponent("Contents/Info.plist"))?["CFBundleShortVersionString"] as? String
        }
        guard (try? Self.build(of: target)) == journal.targetBuild,
              version(target)?.hasPrefix("2.") == true,
              version(point.appendingPathComponent("previous.app"))?.hasPrefix("1.") == true else { return }
        let attrs = try fm.attributesOfItem(atPath: point.appendingPathComponent("manifest.json").path)
        guard let committed = attrs[.modificationDate] as? Date else { throw ConfigurationError("Missing recovery commit time.") }
        try Self.durableJSON(committed.addingTimeInterval(Self.preV2Retention), to: marker)
    }

    /// After handoff, discard terminal snapshots except unexpired pre-v2 points.
    /// Keep the root journal, quarantine receipts and unfinished transactions.
    @discardableResult
    public func pruneHistory() throws -> Int {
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
                if journal.id == current.id { try recordCrossingExpiry(journal) }
                let marker = url.appendingPathComponent("pre-v2-until.json")
                if journal.phase == .committed, fm.fileExists(atPath: marker.path),
                   try JSONDecoder().decode(Date.self, from: Data(contentsOf: marker)) > Date() { continue }
                // A completed rollback no longer needs either displaced copy. Remove the
                // manifest last so an interrupted cleanup can discover and retry the rest.
                for artifact in [directory.appendingPathComponent("failed-state-" + journal.id),
                                 URL(fileURLWithPath: journal.appPath + ".failed-" + journal.id)] {
                    if fm.fileExists(atPath: artifact.path) { try fm.removeItem(at: artifact) }
                }
                for child in try fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) where child.lastPathComponent != "manifest.json" {
                    try fm.removeItem(at: child)
                }
                try fm.removeItem(at: manifest)
                try fm.removeItem(at: url)
                removed += 1
            } catch { deferred = true }
        }
        if deferred { throw ConfigurationError("Some completed update artifacts could not be removed; cleanup will retry.") }
        return removed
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
            try fm.removeItem(at: url)
            removed += 1
        }
        return removed
    }
}
