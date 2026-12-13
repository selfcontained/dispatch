import XCTest
@testable import DispatchCore

final class AppUpdateProgressTests: XCTestCase {
    func testMeasuredAndUnknownDownload() {
        XCTAssertEqual(AppUpdateProgress.download(received: 42, expected: 100).percent, 42)
        XCTAssertNil(AppUpdateProgress.download(received: 42, expected: 0).percent)
        XCTAssertEqual(AppUpdateProgress.download(received: 110, expected: 100).percent, 100)
        XCTAssertNil(AppUpdateProgress(.extract, percent: .nan).percent)
    }
    func testGateUsesInjectedTimeAndAlwaysEmitsBoundaries() {
        var gate = UpdateProgressGate()
        XCTAssertTrue(gate.accepts(AppUpdateProgress(.download, percent: 0), now: 0))
        XCTAssertFalse(gate.accepts(AppUpdateProgress(.download, percent: 1), now: 0.1))
        XCTAssertTrue(gate.accepts(AppUpdateProgress(.download, percent: 25), now: 0.25))
        XCTAssertFalse(gate.accepts(AppUpdateProgress(.download, percent: 25), now: 1))
        XCTAssertTrue(gate.accepts(AppUpdateProgress(.download, percent: 100), now: 1.01))
        for step: AppUpdateProgress.Step in [.extract, .prepare, .stop, .backup, .verify, .replace, .start, .health, .restoreService] {
            XCTAssertTrue(gate.accepts(AppUpdateProgress(step), now: 1.02))
        }
    }
    func testPersistedStateSurvivesOwnerReplacement() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.removeItem(at: root)
            try? FileManager.default.removeItem(at: NativeRecoveryStore(root: root).directory)
        }
        let state = AppUpdateState(version: "2.0.3", phase: .installing, availableVersion: "2.0.4", checkedAt: nil, error: nil, automatic: true, progress: AppUpdateProgress(.backup))
        AppUpdateProgress.save(state, root: root)
        XCTAssertEqual(AppUpdateProgress.path(root: root).deletingLastPathComponent(), NativeRecoveryStore(root: root).directory)
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("app-update-state.json").path))
        XCTAssertEqual(AppUpdateProgress.read(root: root), state)
        AppUpdateProgress.report(.health, root: root)
        XCTAssertEqual(AppUpdateProgress.read(root: root)?.progress?.step, .health)
        for phase: NativeRecoveryJournal.Phase in [.committed, .rolledBack, .aborted, .recoveryRequired] {
            AppUpdateProgress.save(state, root: root)
            var journal = NativeRecoveryJournal(instanceID: "test", appPath: root.appendingPathComponent("Dispatch.app").path, oldBuild: "1", targetBuild: "2", targetIdentity: "test-artifact", wasRunning: true)
            journal.phase = phase
            try NativeRecoveryStore(root: root).save(journal)
            XCTAssertNil(AppUpdateProgress.read(root: root))
        }
        for phase: AppUpdateState.Phase in [.idle, .error, .recovery] {
            AppUpdateProgress.save(state, root: root)
            var terminal = state; terminal.phase = phase
            AppUpdateProgress.save(terminal, root: root)
            XCTAssertNil(AppUpdateProgress.read(root: root))
            XCTAssertFalse(FileManager.default.fileExists(atPath: AppUpdateProgress.path(root: root).path))
        }
    }
}
