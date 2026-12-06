import Foundation
import XCTest
@testable import DispatchCore

final class CombinedUpdateRecoveryTests: XCTestCase {
    func testHealthyRestartClearsRecoveryLatchButKeepsPreparationStopUntilExplicitRetry() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-combined-recovery-\(UUID())")
        let suite = "dispatch-combined-recovery-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { try? FileManager.default.removeItem(at: root); defaults.removePersistentDomain(forName: suite) }
        let gate = UpdatePreparationRetryGate(defaults: defaults)
        let recovery = UpdateRecovery(wasRunning: true, targetBuild: "2")
        try recovery.save(root: root)
        gate.stopAfterFailure(target: "2", error: ConfigurationError("Backup failed: unreadable file."))
        var journal = NativeRecoveryJournal(instanceID: "combined-test", appPath: "/test/Dispatch.app", oldBuild: "1", targetBuild: "2", targetIdentity: "artifact", wasRunning: true)
        journal.phase = .aborted
        var config = Configuration(); config.instanceID = "combined-test"
        let runtime = ServiceRuntime(phase: "running", configuration: config)
        XCTAssertTrue(try recovery.completeAbortedRestoration(root: root, installedBuild: "1", journal: journal, runtime: runtime, healthy: true))
        let needsRecovery = try UpdateRecovery.read(root: root) != nil
        XCTAssertFalse(needsRecovery)
        XCTAssertFalse(AppRecoveryRetry.allowed(needsRecovery: needsRecovery, busy: false, maintainingArtifacts: false, retrying: false))
        XCTAssertEqual(UpdatePreparationRetryGate(defaults: defaults).failure?.message, "Backup failed: unreadable file.")
        // Check and Install both enter AppUpdater.beginExplicitRetry, which calls
        // this gate operation. Exercise persistence, not an automatic retry.
        for _ in ["check", "install"] {
            gate.userRequestedRetry()
            XCTAssertNil(UpdatePreparationRetryGate(defaults: defaults).failure)
            gate.stopAfterFailure(target: "2", error: ConfigurationError("Backup failed again."))
        }
        XCTAssertNotNil(gate.stoppedFailure(for: "2"))
    }

    func testGenuineRecoveryStillAllowsExplicitRetryAndExcludesConcurrentWork() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-combined-latch-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        try UpdateRecovery(wasRunning: true, targetBuild: "2").save(root: root)
        let needsRecovery = try UpdateRecovery.read(root: root) != nil
        XCTAssertTrue(AppRecoveryRetry.allowed(needsRecovery: needsRecovery, busy: false, maintainingArtifacts: false, retrying: false))
        XCTAssertFalse(AppRecoveryRetry.allowed(needsRecovery: needsRecovery, busy: true, maintainingArtifacts: false, retrying: false))
        XCTAssertFalse(AppRecoveryRetry.allowed(needsRecovery: needsRecovery, busy: false, maintainingArtifacts: false, retrying: true))
        XCTAssertNotNil(try UpdateRecovery.read(root: root), "Testing eligibility never clears the protected latch")
    }
}
