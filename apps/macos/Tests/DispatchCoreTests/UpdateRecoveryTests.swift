import Foundation
import XCTest
@testable import DispatchCore

final class UpdateRecoveryTests: XCTestCase {
    func testConfirmationRequiresExactRequestTargetAndHealth() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-update-test-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let state = UpdateRecovery(wasRunning: true, targetBuild: "123.1")
        try state.save(root: root)
        XCTAssertEqual(try UpdateRecovery.read(root: root), state)
        let request = ServiceRequest(start: true)
        let runtime = ServiceRuntime(phase: "running", requestID: request.id)
        XCTAssertThrowsError(try state.completeRestoration(root: root, installedBuild: "123.1", request: request, runtime: runtime, healthy: false))
        XCTAssertThrowsError(try state.completeRestoration(root: root, installedBuild: "123.1", request: request, runtime: ServiceRuntime(phase: "running", requestID: UUID()), healthy: true))
        XCTAssertEqual(try UpdateRecovery.read(root: root), state)
        XCTAssertTrue(try state.completeRestoration(root: root, installedBuild: "123.1", request: request, runtime: runtime, healthy: true))
        XCTAssertNil(try UpdateRecovery.read(root: root))
    }
    func testStoppedIntentRequiresStoppedAcknowledgment() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-update-test-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let state = UpdateRecovery(wasRunning: false, targetBuild: "2")
        try state.save(root: root)
        let wrong = ServiceRequest(start: true)
        XCTAssertThrowsError(try state.completeRestoration(root: root, installedBuild: "2", request: wrong, runtime: ServiceRuntime(phase: "running", requestID: wrong.id), healthy: true))
        let right = ServiceRequest(start: false)
        XCTAssertTrue(try state.completeRestoration(root: root, installedBuild: "2", request: right, runtime: ServiceRuntime(phase: "stopped", requestID: right.id), healthy: false))
    }
    func testInvalidRecoveryRecordIsNotSilentlyDiscarded() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-update-test-\(UUID())")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try Data("{}".utf8).write(to: UpdateRecovery.path(root: root))
        XCTAssertThrowsError(try UpdateRecovery.read(root: root))
        XCTAssertTrue(FileManager.default.fileExists(atPath: UpdateRecovery.path(root: root).path))
    }
    func testLateOrdinaryStartCompletesOnlyAbortedOldBuildRestoration() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-late-start-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let state = UpdateRecovery(wasRunning: true, targetBuild: "2")
        try state.save(root: root)
        let suite = "dispatch-late-restoration-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let gate = UpdatePreparationRetryGate(defaults: defaults)
        gate.stopAfterFailure(target: "2", error: ConfigurationError("Cannot read recovery file: /state/blocked"))
        var journal = NativeRecoveryJournal(instanceID: "instance", appPath: "/Applications/Dispatch.app", oldBuild: "1", targetBuild: "2", targetIdentity: "artifact", wasRunning: true)
        journal.phase = .aborted
        var configuration = Configuration()
        configuration.instanceID = "instance"
        // No pinned request ID: Start Server, automatic start and reboot are all ordinary starts.
        let running = ServiceRuntime(phase: "running", configuration: configuration)
        XCTAssertFalse(try state.completeAbortedRestoration(root: root, installedBuild: "1", journal: journal, runtime: running, healthy: false))
        XCTAssertFalse(try state.completeAbortedRestoration(root: root, installedBuild: "2", journal: journal, runtime: running, healthy: true))
        XCTAssertFalse(try state.completeAbortedRestoration(root: root, installedBuild: "1", journal: journal, runtime: ServiceRuntime(phase: "stopped", configuration: configuration), healthy: true))
        configuration.instanceID = "another-instance"
        XCTAssertFalse(try state.completeAbortedRestoration(root: root, installedBuild: "1", journal: journal, runtime: ServiceRuntime(phase: "running", configuration: configuration), healthy: true))
        for phase in [NativeRecoveryJournal.Phase.staged, .preparing, .activating, .probation, .committed, .restoring, .rolledBack, .recoveryRequired] {
            journal.phase = phase
            XCTAssertFalse(try state.completeAbortedRestoration(root: root, installedBuild: "1", journal: journal, runtime: running, healthy: true))
        }
        XCTAssertEqual(try UpdateRecovery.read(root: root), state)
        journal.phase = .aborted
        XCTAssertTrue(try state.completeAbortedRestoration(root: root, installedBuild: "1", journal: journal, runtime: running, healthy: true))
        XCTAssertNil(try UpdateRecovery.read(root: root))
        XCTAssertEqual(gate.stoppedFailure(for: "2")?.message, "Cannot read recovery file: /state/blocked")
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("app-update-history.json").path))
    }

}
