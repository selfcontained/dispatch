import Foundation
import XCTest
@testable import DispatchCore

@MainActor
final class UpdateHandoffTests: XCTestCase {
    enum Failure: Error { case disk, unregister, timeout }

    func testSaveFailureRetainsContinuationAndRetryFinishesSameInstallation() async throws {
        let handoff = UpdateHandoff()
        let intent = UpdateRecovery(wasRunning: true, targetBuild: "2")
        var resumed = 0
        var stops = 0
        handoff.begin(intent)
        handoff.postpone { resumed += 1 }
        do {
            try await handoff.prepare(save: { _ in throw Failure.disk }, stop: { stops += 1 })
            XCTFail("Expected save failure")
        } catch {}
        XCTAssertTrue(handoff.active)
        XCTAssertFalse(handoff.busy)
        XCTAssertFalse(handoff.prepared)
        XCTAssertEqual(stops, 0)
        handoff.resume()
        XCTAssertEqual(resumed, 0)
        // A second callback must not capture a different server state for this cycle.
        handoff.begin(UpdateRecovery(wasRunning: false, targetBuild: "3"))
        try await handoff.prepare(save: { XCTAssertEqual($0, intent) }, stop: { stops += 1 })
        handoff.resume(); handoff.resume()
        XCTAssertEqual(stops, 1)
        XCTAssertEqual(resumed, 1)
    }

    func testStopFailuresCanRetryWithoutRestoringOrLosingContinuation() async throws {
        for failure in [Failure.unregister, Failure.timeout] {
            let handoff = UpdateHandoff()
            var resumed = false
            handoff.begin(UpdateRecovery(wasRunning: false, targetBuild: "2"))
            handoff.postpone { resumed = true }
            do {
                try await handoff.prepare(save: { _ in }, stop: { throw failure })
                XCTFail("Expected stop failure")
            } catch {}
            XCTAssertTrue(handoff.active)
            XCTAssertFalse(handoff.busy)
            XCTAssertFalse(handoff.prepared)
            XCTAssertFalse(resumed)
            try await handoff.prepare(save: { _ in }, stop: {})
            handoff.resume()
            XCTAssertTrue(resumed)
        }
    }

    func testAbortRecoveryIsNotReplayedByLaterChecksOrLaunch() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-update-test-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let handoff = UpdateHandoff()
        let intent = UpdateRecovery(wasRunning: true, targetBuild: "2")
        var resumed = false
        handoff.begin(intent)
        handoff.postpone { resumed = true }
        try await handoff.prepare(save: { try $0.save(root: root) }, stop: {})
        XCTAssertTrue(handoff.abort())
        handoff.resume()
        XCTAssertFalse(resumed)
        let restore = ServiceRequest(start: true)
        XCTAssertFalse(try intent.completeRestoration(root: root, installedBuild: "1", request: restore,
            runtime: ServiceRuntime(phase: "running", requestID: restore.id), healthy: true))
        // The user stops the restored old build. Neither unrelated abort nor relaunch
        // supplies any pending state that could overwrite that later decision.
        let userStop = ServiceRequest(start: false)
        try userStop.save(root: root)
        XCTAssertFalse(handoff.abort())
        XCTAssertNil(try UpdateRecovery.read(root: root))
        XCTAssertEqual(ServiceRequest.take(root: root)?.id, userStop.id)
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("app-update-history.json").path))
    }
    func testBackupFailureCleansAttemptAndSecondAttemptSucceedsAfterCauseFixed() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-failed-prepare-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let handoff = UpdateHandoff()
        let intent = UpdateRecovery(wasRunning: true, targetBuild: "2")
        var staged = true
        var running = true
        var resumed = 0
        var causeFixed = false
        var stops = 0
        let suite = "dispatch-retry-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let retryGate = UpdatePreparationRetryGate(defaults: defaults)
        func attempt(explicit: Bool = false) async throws -> Bool {
            guard retryGate.stoppedFailure(for: intent.targetBuild, explicit: explicit) == nil else { return false }
            handoff.begin(intent)
            handoff.postpone { resumed += 1 }
            do { try await handoff.prepare(save: { try $0.save(root: root) }, stop: {
                stops += 1; running = false
                if !causeFixed {
                    try await handoff.cancelPreparation(reason: "backup failed", withdraw: {
                        staged = false; return true
                    }, release: { XCTAssertFalse(staged) }, restore: {
                        running = true
                        let command = ServiceRequest(start: true)
                        try intent.completeRestoration(root: root, installedBuild: "1", request: command,
                            runtime: ServiceRuntime(phase: "running", requestID: command.id), healthy: true)
                    })
                    throw Failure.disk
                }
            }) } catch {
                retryGate.stopAfterFailure(target: intent.targetBuild, error: error)
                throw error
            }
            handoff.resume()
            return true
        }
        do { _ = try await attempt(); XCTFail("Expected backup failure") } catch {}
        XCTAssertTrue(running)
        XCTAssertFalse(staged)
        XCTAssertNil(try UpdateRecovery.read(root: root))
        XCTAssertFalse(handoff.active); XCTAssertFalse(handoff.busy); XCTAssertFalse(handoff.prepared)
        XCTAssertNil(handoff.intent)
        handoff.resume(); XCTAssertEqual(resumed, 0, "Failed attempt continuation must be gone")
        for _ in 0..<20 {
            let proceeded = try await attempt()
            XCTAssertFalse(proceeded, "Same-version automatic offers must not restart preparation")
        }
        XCTAssertEqual(stops, 1)
        XCTAssertTrue(running); XCTAssertFalse(staged)
        causeFixed = true; staged = true
        let proceeded = try await attempt(explicit: true)
        XCTAssertTrue(proceeded)
        XCTAssertTrue(handoff.prepared); XCTAssertEqual(resumed, 1)
    }
    func testFailedRestartIsVisibleAndDropsStaleHandoffButRetainsRecoveryIntent() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-failed-restart-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let handoff = UpdateHandoff()
        let intent = UpdateRecovery(wasRunning: true, targetBuild: "2")
        try intent.save(root: root)
        handoff.begin(intent)
        do {
            try await handoff.cancelPreparation(reason: "backup failed", withdraw: { true }, release: {}, restore: { throw Failure.timeout })
            XCTFail("Expected visible restart failure")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("backup failed"))
            XCTAssertTrue(error.localizedDescription.contains("server did not restart"))
            XCTAssertTrue(error.localizedDescription.contains("Start Server or Retry Update Recovery"))
        }
        XCTAssertFalse(handoff.active)
        XCTAssertNil(handoff.intent)
        XCTAssertNotNil(try UpdateRecovery.read(root: root), "Retry retains the durable service intent")
    }
    func testFailedInstallerWithdrawalRetainsProtectionAndContinuation() async throws {
        let handoff = UpdateHandoff()
        handoff.begin(UpdateRecovery(wasRunning: true, targetBuild: "2"))
        do {
            try await handoff.cancelPreparation(reason: "backup failed", withdraw: { false }, release: { XCTFail("Protection must remain") }, restore: { XCTFail("Not yet released") })
            XCTFail("Expected withdrawal failure")
        } catch { XCTAssertTrue(error.localizedDescription.contains("protection was retained")) }
        XCTAssertTrue(handoff.active)
        XCTAssertNotNil(handoff.intent)
    }

}
