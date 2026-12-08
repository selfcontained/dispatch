import XCTest
import Foundation
@testable import DispatchCore

final class UpdateArtifactRetentionTests: XCTestCase {
    private let fm = FileManager.default
    private func fixture() throws -> (URL, NativeRecoveryStore) {
        let base = fm.temporaryDirectory.appendingPathComponent("dispatch-retention-\(UUID().uuidString)").resolvingSymlinksInPath()
        let store = NativeRecoveryStore(root: base.appendingPathComponent("state"))
        try fm.createDirectory(at: store.root, withIntermediateDirectories: true)
        try store.initialize()
        return (base, store)
    }
    private func transaction(_ store: NativeRecoveryStore, phase: NativeRecoveryJournal.Phase,
                             instance: String = "instance", restoreStarted: Bool = false, oldBuild: String = "1", targetBuild: String = "2") throws -> NativeRecoveryJournal {
        var journal = NativeRecoveryJournal(instanceID: instance, appPath: store.root.deletingLastPathComponent().appendingPathComponent("Dispatch.app").path, oldBuild: oldBuild, targetBuild: targetBuild, targetIdentity: "signed", wasRunning: true)
        journal.phase = phase; journal.restoreStarted = restoreStarted
        let directory = store.transaction(journal)
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        for app in [directory.appendingPathComponent("previous.app"), URL(fileURLWithPath: journal.appPath)] {
            try fm.createDirectory(at: app.appendingPathComponent("Contents"), withIntermediateDirectories: true)
            try PropertyListSerialization.data(fromPropertyList: ["CFBundleShortVersionString": "2.0.0", "CFBundleVersion": targetBuild], format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
        }
        try store.save(journal)
        return journal
    }
    private func exists(_ store: NativeRecoveryStore, _ journal: NativeRecoveryJournal) -> Bool {
        fm.fileExists(atPath: store.transaction(journal).path)
    }
    func testRepeatedSuccessfulUpdatesDiscardAllCompletedRecoveryPoints() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        var journals: [NativeRecoveryJournal] = []
        for _ in 0..<12 {
            let journal = try transaction(store, phase: .committed)
            journals.append(journal)
            XCTAssertEqual(try store.pruneHistory(), 0, "Keep the backup until service handoff finishes")
            try store.markHandoffHandled(journal)
            try store.pruneHistory()
            XCTAssertTrue(journals.allSatisfy { !exists(store, $0) })
            XCTAssertEqual(try store.read()?.id, journal.id)
            XCTAssertEqual(try store.terminalStep(journal), .retire)
            try store.save(journal)
            XCTAssertFalse(exists(store, journal), "Saving a terminal receipt must not recreate its backup")
        }
    }
    private func makeCrossing(_ store: NativeRecoveryStore, phase: NativeRecoveryJournal.Phase = .committed) throws -> NativeRecoveryJournal {
        let crossing = try transaction(store, phase: phase, oldBuild: "47595555601.1", targetBuild: "1047545232204.1")
        let old = store.transaction(crossing).appendingPathComponent("previous.app")
        try fm.removeItem(at: old)
        for (app, build, version) in [(old, crossing.oldBuild, "1.8.2"), (URL(fileURLWithPath: crossing.appPath), crossing.targetBuild, "2.0.0-beta.1")] {
            let contents = app.appendingPathComponent("Contents")
            try fm.createDirectory(at: contents, withIntermediateDirectories: true)
            let info = ["CFBundleVersion": build, "CFBundleShortVersionString": version]
            try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
                .write(to: contents.appendingPathComponent("Info.plist"))
        }
        try fm.createDirectory(at: store.transaction(crossing).appendingPathComponent("state/postgres"), withIntermediateDirectories: true)
        try Data("17\n".utf8).write(to: store.transaction(crossing).appendingPathComponent("state/postgres/PG_VERSION"))
        return crossing
    }
    func testLowerRestoredBuildRemainsAdmittedAndRetained() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let crossing = try makeCrossing(store)
        try store.markHandoffHandled(crossing)
        let point = keptPoint(store, crossing)
        let app = URL(fileURLWithPath: crossing.appPath)
        try fm.removeItem(at: app)
        try fm.copyItem(at: point.appendingPathComponent("previous.app"), to: app)
        XCTAssertEqual(try NativeRecoveryStore.build(of: app), crossing.oldBuild)
        XCTAssertFalse(store.menuBlocked(build: crossing.oldBuild))
        XCTAssertEqual(try store.pruneHistory(), 0)
        XCTAssertTrue(fm.fileExists(atPath: point.path))
    }
    func testUnreadableVersionFailsClosedAndRetriesHandoff() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let journal = try makeCrossing(store)
        let plist = store.transaction(journal).appendingPathComponent("previous.app/Contents/Info.plist")
        let data = try Data(contentsOf: plist)
        try Data("invalid".utf8).write(to: plist)
        XCTAssertThrowsError(try store.preserveCrossing(journal))
        XCTAssertThrowsError(try store.markHandoffHandled(journal))
        XCTAssertNotEqual(store.handoff(for: journal)?.handled, true)
        XCTAssertEqual(try store.pruneHistory(), 0)
        XCTAssertTrue(exists(store, journal))
        XCTAssertTrue(try String(contentsOf: store.root.appendingPathComponent("app-update.log")).contains("preservation failed"))
        try data.write(to: plist)
        try store.markHandoffHandled(journal)
        XCTAssertEqual(store.handoff(for: journal)?.handled, true)
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, journal).path))
    }
    func testInterruptedOrdinaryPruneWithOnlyManifestCanFinish() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let journal = try transaction(store, phase: .committed)
        try store.markHandoffHandled(journal)
        try fm.removeItem(at: store.transaction(journal).appendingPathComponent("previous.app"))
        XCTAssertEqual(try store.pruneHistory(), 1)
        XCTAssertFalse(exists(store, journal))
    }
    func testUnreadablePlistSurvivesPruneAfterLaterHandoff() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let journal = try makeCrossing(store)
        let plist = store.transaction(journal).appendingPathComponent("previous.app/Contents/Info.plist")
        try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: plist.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: plist.path) }
        XCTAssertThrowsError(try store.markHandoffHandled(journal))
        let later = try transaction(store, phase: .aborted)
        try store.markHandoffHandled(later)
        XCTAssertThrowsError(try store.pruneHistory())
        XCTAssertTrue(exists(store, journal))
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: plist.path)
        XCTAssertEqual(try store.pruneHistory(), 0)
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, journal).path))
    }
    func testThrowingPreserveDoesNotHandleOrPrune() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let journal = try makeCrossing(store)
        XCTAssertThrowsError(try store.markHandoffHandled(journal, preserve: { _ in throw ConfigurationError("injected preservation failure") }))
        XCTAssertNotEqual(store.handoff(for: journal)?.handled, true)
        XCTAssertEqual(try store.pruneHistory(), 0)
        XCTAssertTrue(exists(store, journal))
    }
    func testGuideStopsLaunchAgentBeforeMovingData() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let journal = try makeCrossing(store)
        try store.markHandoffHandled(journal)
        let guide = try String(contentsOf: keptPoint(store, journal).deletingLastPathComponent().appendingPathComponent("RESTORE.md"))
        let move = try XCTUnwrap(guide.range(of: "mv \"$DATA\""))
        XCTAssertFalse(guide[..<move.lowerBound].contains("exit 1"))
        for text in ["launchctl bootout", "while [ \"$waited\" -lt 60 ] && launchctl print", "sleep 2", "waited=$((waited + 2))", ">/dev/null 2>&1", "done\nlaunchctl print", "Dispatch Service|Dispatch Worker", "$APP/Contents/Helpers/dispatch", "service could not be found"] {
            XCTAssertLessThan(try XCTUnwrap(guide.range(of: text)).lowerBound, move.lowerBound)
        }
    }
    private func keptPoint(_ store: NativeRecoveryStore, _ journal: NativeRecoveryJournal) -> URL {
        store.preV2Directory.appendingPathComponent(journal.id).appendingPathComponent("point")
    }
    /// The released 1.8.2 menu's pruneHistory: every terminal UUID-named transaction of
    /// this instance is deleted once the handoff is handled. It knows nothing of pre-v2.
    private func legacyPrune(_ store: NativeRecoveryStore) throws {
        guard let current = try store.read(), current.terminal, store.handoff(for: current)?.handled == true else { return }
        for url in try fm.contentsOfDirectory(at: store.directory, includingPropertiesForKeys: nil) {
            guard UUID(uuidString: url.lastPathComponent) != nil,
                  let data = try? Data(contentsOf: url.appendingPathComponent("manifest.json")),
                  let journal = try? JSONDecoder().decode(NativeRecoveryJournal.self, from: data),
                  journal.instanceID == current.instanceID, journal.appPath == current.appPath, journal.terminal else { continue }
            try fm.removeItem(at: url)
        }
    }
    func testCrossingSurvivesLaterPruneUntilExpiry() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let crossing = try makeCrossing(store)
        try store.markHandoffHandled(crossing)
        XCTAssertEqual(try store.pruneHistory(), 0)
        let later = try transaction(store, phase: .committed)
        try store.markHandoffHandled(later)
        XCTAssertEqual(try store.pruneHistory(), 1)
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, crossing).appendingPathComponent("state/postgres/PG_VERSION").path))
        let record = try NativeRecoveryStore.isoDecoder.decode(PreV2Retention.self, from: Data(contentsOf: keptPoint(store, crossing).deletingLastPathComponent().appendingPathComponent("retention.json")))
        XCTAssertEqual(record.previousVersion, "1.8.2"); XCTAssertEqual(record.targetVersion, "2.0.0-beta.1")
        XCTAssertEqual(record.expiresAt.timeIntervalSince(record.committedAt), 30 * 24 * 60 * 60, accuracy: 1)
        XCTAssertEqual(try store.pruneHistory(now: record.expiresAt.addingTimeInterval(-1)), 0)
        XCTAssertEqual(try store.pruneHistory(now: record.expiresAt), 1)
        XCTAssertFalse(fm.fileExists(atPath: keptPoint(store, crossing).path))
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, crossing).deletingLastPathComponent().appendingPathComponent("retention.json").path),
                      "The small record stays so the expiry can still be reported")
    }
    func testExpiredCrossingRemovesReadOnlyBackupDirectories() throws {
        let (base, store) = try fixture(); defer { try? NativeRecoveryStore.removeArtifact(base) }
        let crossing = try makeCrossing(store)
        let transaction = store.transaction(crossing)
        for name in ["state/postgres", "state", "previous.app/Contents", "previous.app"] {
            try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: transaction.appendingPathComponent(name).path)
        }
        try store.markHandoffHandled(crossing)
        let point = keptPoint(store, crossing)
        let kept = point.deletingLastPathComponent()
        let record = try NativeRecoveryStore.isoDecoder.decode(PreV2Retention.self, from: Data(contentsOf: kept.appendingPathComponent("retention.json")))
        XCTAssertEqual(try store.pruneHistory(now: record.expiresAt.addingTimeInterval(-1)), 0)
        XCTAssertEqual(try fm.attributesOfItem(atPath: point.appendingPathComponent("state/postgres").path)[.posixPermissions] as? Int, 0o500)
        XCTAssertEqual(try store.pruneHistory(now: record.expiresAt), 1)
        XCTAssertFalse(fm.fileExists(atPath: point.path))
        XCTAssertFalse(fm.fileExists(atPath: kept.appendingPathComponent("RESTORE.md").path))
        XCTAssertTrue(fm.fileExists(atPath: kept.appendingPathComponent("retention.json").path))
    }
    func testReinstalledLegacyMenuCannotPruneTheCrossing() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let crossing = try makeCrossing(store)
        try store.markHandoffHandled(crossing)
        try legacyPrune(store)
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, crossing).appendingPathComponent("previous.app/Contents/Info.plist").path))
        let guide = try String(contentsOf: keptPoint(store, crossing).deletingLastPathComponent().appendingPathComponent("RESTORE.md"), encoding: .utf8)
        XCTAssertTrue(guide.contains(keptPoint(store, crossing).path))
        XCTAssertTrue(guide.contains(store.root.path + "/files"))
        XCTAssertTrue(guide.contains("APP='\(crossing.appPath)'"))
        for required in ["Settings → About → Updates channel is Stable", "DispatchUpdateChannel -string stable", "CFBundleIdentifier",
                         "local-database.json", "Postgres/bin/psql", "ON_ERROR_STOP=1",
                         "WHERE key = 'release_channel' AND value = 'v2'", "UPDATE 0",
                         "Settings → Updates → **Reload**", "Cmd+Shift+R",
                         "Settings → Updates must show 1.8.2",
                         "pgrep -fl", "kill -TERM <PID>", "kill -KILL <PID>",
                         "PG_VERSION\"\necho", "find \"$DATA/files\" -type f -newer",
                         "has no record of files uploaded", "dispatch-runner.service",
                         "Settings → Runners", "reason for rolling back"] {
            XCTAssertTrue(guide.contains(required), "Missing restore instruction: \(required)")
        }
        XCTAssertFalse(guide.contains("Settings → Support"))
        let blocks = guide.components(separatedBy: "```sh\n").dropFirst().map {
            String($0.components(separatedBy: "```")[0])
        }
        for block in blocks {
            let shell = Process()
            shell.executableURL = URL(fileURLWithPath: "/bin/sh")
            shell.arguments = ["-n", "-c", block]
            try shell.run(); shell.waitUntilExit()
            XCTAssertEqual(shell.terminationStatus, 0)
        }
        let mediaBlocks = blocks.filter { $0.contains("mv \"$DATA.v2-$STAMP/files\"") || $0.contains("find \"$DATA/files\"") }
        XCTAssertEqual(mediaBlocks.count, 2)
        for hasMedia in [false, true] {
            let data = base.appendingPathComponent("media-\(hasMedia)")
            try fm.createDirectory(at: data, withIntermediateDirectories: true)
            if hasMedia {
                let files = URL(fileURLWithPath: data.path + ".v2-test/files")
                try fm.createDirectory(at: files, withIntermediateDirectories: true)
                try Data("media".utf8).write(to: files.appendingPathComponent("attachment"))
            }
            for block in mediaBlocks {
                let shell = Process()
                shell.executableURL = URL(fileURLWithPath: "/bin/sh")
                shell.environment = ProcessInfo.processInfo.environment.merging([
                    "DATA": data.path, "STAMP": "test", "POINT": keptPoint(store, crossing).path
                ]) { _, new in new }
                shell.arguments = ["-ec", block]
                try shell.run(); shell.waitUntilExit()
                XCTAssertEqual(shell.terminationStatus, 0, "Media present: \(hasMedia)")
            }
            XCTAssertEqual(fm.fileExists(atPath: data.appendingPathComponent("files/attachment").path), hasMedia)
        }
        let absent = blocks.first { $0.contains("Dispatch Worker") }!
        let check = Process()
        check.executableURL = URL(fileURLWithPath: "/bin/sh")
        check.arguments = ["-ec", "DATA=/nonexistent\npgrep() { return 1; }\n" + absent]
        try check.run(); check.waitUntilExit()
        XCTAssertEqual(check.terminationStatus, 0)
        let running = Process()
        running.executableURL = URL(fileURLWithPath: "/bin/sh")
        running.arguments = ["-ec", "DATA=/nonexistent\npgrep() { return 0; }\n" + absent]
        try running.run(); running.waitUntilExit()
        XCTAssertNotEqual(running.terminationStatus, 0)
        XCTAssertTrue(guide.contains("sudo pkill -TERM -f -- \"$RUNNER_HOSTS\""))
        XCTAssertTrue(guide.contains("sudo pkill -KILL -f -- \"$RUNNER_HOSTS\""))
        XCTAssertFalse(guide.contains("sudo reboot"))
        XCTAssertFalse(guide.contains("going back"))
        XCTAssertFalse(guide.contains("installation.json"))
        XCTAssertFalse(guide.contains("journalctl"))
    }
    func testCrossingKeptByPruneWhenHandoffCouldNotMoveIt() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let crossing = try makeCrossing(store)
        try store.beginHandoff(crossing, opened: true, handled: true)
        XCTAssertTrue(exists(store, crossing))
        XCTAssertEqual(try store.pruneHistory(), 0)
        XCTAssertFalse(exists(store, crossing))
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, crossing).path))
    }
    func testCrossingKeptWhenALater2xBuildIsInstalledBeforeTheMove() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let crossing = try makeCrossing(store)
        let info = URL(fileURLWithPath: crossing.appPath).appendingPathComponent("Contents/Info.plist")
        try PropertyListSerialization.data(fromPropertyList: ["CFBundleVersion": "3", "CFBundleShortVersionString": "2.0.1"], format: .xml, options: 0).write(to: info)
        try store.beginHandoff(crossing, opened: true, handled: true)
        XCTAssertEqual(try store.pruneHistory(), 0)
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, crossing).appendingPathComponent("previous.app").path))
        let later = try transaction(store, phase: .committed)
        let laterPrevious = store.transaction(later).appendingPathComponent("previous.app")
        try fm.removeItem(at: laterPrevious)
        try fm.createDirectory(at: laterPrevious.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        try PropertyListSerialization.data(fromPropertyList: ["CFBundleVersion": "2", "CFBundleShortVersionString": "2.0.0"], format: .xml, options: 0)
            .write(to: laterPrevious.appendingPathComponent("Contents/Info.plist"))
        try store.markHandoffHandled(later)
        XCTAssertEqual(try store.pruneHistory(), 1, "A 2.x → 2.y point is still discarded")
        XCTAssertFalse(exists(store, later))
    }
    func testRolledBackCrossingAndEarlierBetaMarkerFollowTheirOwnRules() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let marked = try transaction(store, phase: .committed)
        let until = Date().addingTimeInterval(3600)
        try NativeRecoveryStore.durableJSON(until, to: store.transaction(marked).appendingPathComponent("pre-v2-until.json"))
        let rolledBack = try makeCrossing(store, phase: .rolledBack)
        try store.markHandoffHandled(rolledBack)
        XCTAssertEqual(try store.pruneHistory(), 1)
        XCTAssertFalse(exists(store, rolledBack)); XCTAssertFalse(fm.fileExists(atPath: keptPoint(store, rolledBack).path))
        XCTAssertTrue(fm.fileExists(atPath: keptPoint(store, marked).path))
        let record = try NativeRecoveryStore.isoDecoder.decode(PreV2Retention.self, from: Data(contentsOf: keptPoint(store, marked).deletingLastPathComponent().appendingPathComponent("retention.json")))
        XCTAssertEqual(record.expiresAt.timeIntervalSince1970, until.timeIntervalSince1970, accuracy: 1)
    }
    func testRetriesRemoveAbortedAndSuccessfulBackupsAfterHandoff() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let success = try transaction(store, phase: .committed)
        var previous: NativeRecoveryJournal?
        for _ in 0..<12 {
            let current = try transaction(store, phase: .aborted)
            try store.markHandoffHandled(current)
            try store.pruneHistory()
            XCTAssertFalse(exists(store, success)); XCTAssertFalse(exists(store, current))
            if let previous { XCTAssertFalse(exists(store, previous)) }
            previous = current
        }
        XCTAssertEqual(try store.pruneHistory(), 0)
    }
    func testPendingUpdatesAndHeldTransactionLeasePreventPruning() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let old = try transaction(store, phase: .aborted)
        for phase: NativeRecoveryJournal.Phase in [.staged, .preparing, .backedUp, .activating, .probation, .restoring, .recoveryRequired] {
            _ = try transaction(store, phase: phase)
            XCTAssertEqual(try store.pruneHistory(), 0)
            XCTAssertTrue(exists(store, old))
        }
        let current = try transaction(store, phase: .committed)
        try store.markHandoffHandled(current)
        let lease = try RecoveryLease(store.directory.appendingPathComponent("transaction.lock"))
        XCTAssertThrowsError(try store.pruneHistory())
        XCTAssertTrue(exists(store, old))
        withExtendedLifetime(lease) {}
    }
    func testUnfinishedRecoveryOtherInstancesAndUnknownEntriesArePreserved() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let rollback = try transaction(store, phase: .rolledBack)
        let failed = try transaction(store, phase: .recoveryRequired)
        let interrupted = try transaction(store, phase: .aborted, restoreStarted: true)
        let other = try transaction(store, phase: .aborted, instance: "other")
        let unknown = store.directory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: unknown, withIntermediateDirectories: false)
        try Data("bad manifest".utf8).write(to: unknown.appendingPathComponent("manifest.json"))
        let linked = store.directory.appendingPathComponent(UUID().uuidString)
        try fm.createSymbolicLink(at: linked, withDestinationURL: store.transaction(other))
        let current = try transaction(store, phase: .committed)
        try store.markHandoffHandled(current)
        let failedState = store.directory.appendingPathComponent("failed-state-" + rollback.id)
        try fm.createDirectory(at: failedState, withIntermediateDirectories: true)
        let failedApp = URL(fileURLWithPath: rollback.appPath + ".failed-" + rollback.id)
        try fm.createDirectory(at: failedApp, withIntermediateDirectories: true)
        XCTAssertEqual(try store.pruneHistory(), 3)
        XCTAssertFalse(exists(store, rollback)); XCTAssertFalse(exists(store, interrupted))
        XCTAssertFalse(fm.fileExists(atPath: failedState.path))
        XCTAssertFalse(fm.fileExists(atPath: failedApp.path))
        for journal in [failed, other] { XCTAssertTrue(exists(store, journal)) }
        XCTAssertTrue(fm.fileExists(atPath: unknown.path)); XCTAssertTrue(fm.fileExists(atPath: linked.path))
        try Data("broken journal".utf8).write(to: store.journalURL)
        XCTAssertThrowsError(try store.pruneHistory())
    }
    func testUnreadableHistoryKeepsManifestForRetryAndOtherEntriesCanPrune() throws {
        let (base, store) = try fixture(); defer { try? NativeRecoveryStore.removeArtifact(base) }
        let blocked = try transaction(store, phase: .aborted)
        let unreadable = store.transaction(blocked).appendingPathComponent("unreadable")
        try fm.createDirectory(at: unreadable, withIntermediateDirectories: false)
        try Data("keep".utf8).write(to: unreadable.appendingPathComponent("payload"))
        try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: unreadable.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: unreadable.path) }
        let current = try transaction(store, phase: .committed)
        try store.markHandoffHandled(current)
        XCTAssertThrowsError(try store.pruneHistory())
        XCTAssertTrue(fm.fileExists(atPath: store.transaction(blocked).appendingPathComponent("manifest.json").path))
        XCTAssertFalse(exists(store, current))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: unreadable.path)
        XCTAssertEqual(try store.pruneHistory(), 1)
    }
    func testReadOnlyHistoryAndFailedStateAreRemovedAfterHandoff() throws {
        let (base, store) = try fixture(); defer { try? fm.removeItem(at: base) }
        let blocked = try transaction(store, phase: .aborted)
        let readOnly = store.transaction(blocked).appendingPathComponent("readonly")
        try fm.createDirectory(at: readOnly, withIntermediateDirectories: false)
        try Data("keep".utf8).write(to: readOnly.appendingPathComponent("payload"))
        try fm.setAttributes([.posixPermissions: 0o444], ofItemAtPath: readOnly.appendingPathComponent("payload").path)
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: readOnly.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: readOnly.path) }
        let removable = try transaction(store, phase: .committed)
        try store.markHandoffHandled(removable)
        let cache = try SparkleInstallationCache(caches: base.appendingPathComponent("caches"), bundleIdentifier: "test.dispatch")
        try fm.createDirectory(at: cache.directory.appendingPathComponent("old"), withIntermediateDirectories: true)
        let failedState = store.directory.appendingPathComponent("failed-state-" + blocked.id)
        try fm.createDirectory(at: failedState, withIntermediateDirectories: false)
        try Data("failed".utf8).write(to: failedState.appendingPathComponent("data"))
        try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: failedState.appendingPathComponent("data").path)
        try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: failedState.path)
        XCTAssertEqual(try store.pruneHistory(), 2)
        XCTAssertFalse(exists(store, blocked))
        XCTAssertFalse(fm.fileExists(atPath: failedState.path))
        XCTAssertFalse(exists(store, removable))
        XCTAssertEqual(try cache.prune(installerAbsent: { true }), 1)
        XCTAssertEqual(try store.pruneHistory(), 0)
    }
    func testIdleInstallerCleanupLeavesDownloadsAndOtherBundlesAlone() throws {
        let (base, _) = try fixture(); defer { try? fm.removeItem(at: base) }
        let caches = base.appendingPathComponent("caches")
        let cache = try SparkleInstallationCache(caches: caches, bundleIdentifier: "test.dispatch")
        let installer = cache.directory.appendingPathComponent("old/extracted.app")
        let downloads = cache.directory.deletingLastPathComponent().appendingPathComponent("PersistentDownloads/archive.zip")
        let other = caches.appendingPathComponent("other/Installation/update.zip")
        for file in [installer, downloads, other] {
            try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("artifact".utf8).write(to: file)
        }
        XCTAssertEqual(try cache.prune(installerAbsent: { false }), 0)
        XCTAssertTrue(fm.fileExists(atPath: installer.path))
        try fm.setAttributes([.posixPermissions: 0o444], ofItemAtPath: installer.path)
        try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: installer.deletingLastPathComponent().path)
        XCTAssertEqual(try cache.prune(installerAbsent: { true }), 1)
        XCTAssertFalse(fm.fileExists(atPath: installer.path))
        XCTAssertTrue(fm.fileExists(atPath: downloads.path)); XCTAssertTrue(fm.fileExists(atPath: other.path))
        XCTAssertEqual(try cache.prune(installerAbsent: { true }), 0)
    }
    func testInstallerReappearanceStopsDeletionAndSymlinksAreNotFollowed() throws {
        let (base, _) = try fixture(); defer { try? fm.removeItem(at: base) }
        let caches = base.appendingPathComponent("caches")
        let cache = try SparkleInstallationCache(caches: caches, bundleIdentifier: "test.dispatch")
        for name in ["one", "two"] { try fm.createDirectory(at: cache.directory.appendingPathComponent(name), withIntermediateDirectories: true) }
        var probes = 0
        XCTAssertEqual(try cache.prune(installerAbsent: { probes += 1; return probes < 3 }), 1)
        let outside = base.appendingPathComponent("outside")
        try fm.createDirectory(at: outside, withIntermediateDirectories: false)
        try fm.createSymbolicLink(at: cache.directory.appendingPathComponent("linked"), withDestinationURL: outside)
        XCTAssertEqual(try cache.prune(installerAbsent: { true }), 1)
        XCTAssertTrue(fm.fileExists(atPath: outside.path))
        let linkedCaches = base.appendingPathComponent("linked-caches")
        try fm.createSymbolicLink(at: linkedCaches, withDestinationURL: caches)
        let linked = try SparkleInstallationCache(caches: linkedCaches, bundleIdentifier: "test.dispatch")
        XCTAssertThrowsError(try linked.prune(installerAbsent: { true }))
        XCTAssertThrowsError(try SparkleInstallationCache(caches: caches, bundleIdentifier: "../other"))
    }
}
