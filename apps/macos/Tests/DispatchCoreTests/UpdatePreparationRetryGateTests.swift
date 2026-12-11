import XCTest
import Foundation
@testable import DispatchCore

final class UpdatePreparationRetryGateTests: XCTestCase {
    private func fixture() throws -> (UpdatePreparationRetryGate, UserDefaults, String) {
        let name = "dispatch-update-failure-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        return (UpdatePreparationRetryGate(defaults: defaults), defaults, name)
    }
    func testSameVersionFailureSurvivesChecksAndRelaunchWithOriginalError() throws {
        let (gate, defaults, name) = try fixture(); defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertTrue(gate.stopAfterFailure(target: "2", error: ConfigurationError("Cannot read backup: /state/pack")))
        for _ in 0..<50 {
            XCTAssertEqual(gate.stoppedFailure(for: "2")?.message, "Cannot read backup: /state/pack")
        }
        let relaunched = UpdatePreparationRetryGate(defaults: defaults)
        XCTAssertNotNil(relaunched.stoppedFailure(for: "2"))
        XCTAssertEqual(relaunched.failure, gate.failure)
    }
    func testExplicitUserRequestAllowsOneFreshAttemptAndAnotherFailureStopsAgain() throws {
        let (gate, defaults, name) = try fixture(); defer { defaults.removePersistentDomain(forName: name) }
        gate.stopAfterFailure(target: "2", error: ConfigurationError("backup denied"))
        gate.userRequestedRetry() // Check for Updates / web request / Retry
        XCTAssertNil(gate.stoppedFailure(for: "2"))
        gate.stopAfterFailure(target: "2", error: ConfigurationError("still denied"))
        XCTAssertNotNil(gate.stoppedFailure(for: "2"))
        XCTAssertNil(gate.stoppedFailure(for: "2", explicit: true)) // Explicit install on resumed download
        XCTAssertNil(gate.failure)
    }
    func testNewVersionIsEligibleAndClearsOldFailure() throws {
        let (gate, defaults, name) = try fixture(); defer { defaults.removePersistentDomain(forName: name) }
        gate.stopAfterFailure(target: "2", error: ConfigurationError("backup denied"))
        XCTAssertNil(gate.stoppedFailure(for: "3"))
        XCTAssertNil(gate.failure)
    }
    func testBusyDeferralsStillReserveAndRunBoundedFiveMinuteRetries() throws {
        let (gate, defaults, name) = try fixture(); defer { defaults.removePersistentDomain(forName: name) }
        var schedule = UpdateDeferralSchedule()
        var now = Date(timeIntervalSince1970: 0)
        for _ in 0..<UpdateDeferralSchedule.maxAttempts {
            let busy = RecoveryDeferral(code: "BUSY", reasons: ["agent turn"])
            XCTAssertTrue(UpdatePreparationRetryGate.retriesAutomatically(after: busy))
            XCTAssertFalse(gate.stopAfterFailure(target: "2", error: busy))
            let retry = try XCTUnwrap(schedule.schedule(after: now))
            XCTAssertEqual(retry.when.timeIntervalSince(now), 300)
            now = retry.when
            XCTAssertTrue(schedule.claim(retry.id, eligible: true, now: now))
            XCTAssertNil(gate.stoppedFailure(for: "2"), "Busy leaves the next automatic offer eligible")
        }
        XCTAssertNil(schedule.schedule(after: now))
    }
    func testRunnerNotFrozenDefersWithoutStoppingAutomaticPreparation() throws {
        let (gate, defaults, name) = try fixture(); defer { defaults.removePersistentDomain(forName: name) }
        let error = RecoveryDeferral(code: "RUNNER_NOT_FROZEN", reasons: ["local runner is not frozen"])
        XCTAssertTrue(RecoveryDeferral.codes.contains(error.code), "HTTP 409 must be decoded as a deferral")
        XCTAssertTrue(UpdatePreparationRetryGate.retriesAutomatically(after: error))
        XCTAssertFalse(gate.stopAfterFailure(target: "2", error: error))
        XCTAssertNil(gate.stoppedFailure(for: "2"))
        XCTAssertNil(gate.failure)
    }
    func testUnverifiedActivityAndChangedProtectionAreFailuresNotBusyRetries() throws {
        let (gate, defaults, name) = try fixture(); defer { defaults.removePersistentDomain(forName: name) }
        for code in ["ACTIVITY_UNVERIFIED", "ATTEMPT_CHANGED", "UNPROTECTED_STAGE"] {
            let error = RecoveryDeferral(code: code, reasons: [])
            XCTAssertFalse(UpdatePreparationRetryGate.retriesAutomatically(after: error))
            XCTAssertTrue(gate.stopAfterFailure(target: "2", error: error))
            XCTAssertFalse(try XCTUnwrap(gate.failure).message.contains("retry automatically"))
            gate.userRequestedRetry()
        }
    }
}
