import DispatchCore
import XCTest

final class V2CrossingTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let name = "V2CrossingTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        addTeardownBlock { defaults.removePersistentDomain(forName: name) }
        return defaults
    }

    func testCrossingIsAnyHigherMajor() {
        XCTAssertTrue(V2Crossing.isCrossing(current: "1.8.2", target: "2.0.0-beta.1"))
        XCTAssertTrue(V2Crossing.isCrossing(current: "v1.8.2", target: "v2.0.0"))
        XCTAssertTrue(V2Crossing.isCrossing(current: nil, target: "2.0.0-beta.1"))
        XCTAssertTrue(V2Crossing.isCrossing(current: "dev", target: "2.1.0"))
        XCTAssertFalse(V2Crossing.isCrossing(current: "1.8.2", target: "1.8.3"))
        XCTAssertFalse(V2Crossing.isCrossing(current: "1.8.2", target: "1.9.0-beta.1"))
        XCTAssertFalse(V2Crossing.isCrossing(current: "2.0.0-beta.1", target: "2.0.0-beta.2"))
        XCTAssertTrue(V2Crossing.isCrossing(current: "1.8.2", target: "20.0.0"))
        XCTAssertTrue(V2Crossing.isCrossing(current: "2.4.1", target: "3.0.0-beta.1"))
        XCTAssertTrue(V2Crossing.isCrossing(current: "1.8.2", target: "3.0.0"))
        XCTAssertFalse(V2Crossing.isCrossing(current: "3.0.0", target: "2.9.0"))
        XCTAssertFalse(V2Crossing.isCrossing(current: "2.0.0", target: "2.9.0"))
        XCTAssertFalse(V2Crossing.isCrossing(current: nil, target: "1.9.0"))
        XCTAssertFalse(V2Crossing.isCrossing(current: "1.8.2", target: nil))
        XCTAssertFalse(V2Crossing.isCrossing(current: "1.8.2", target: "2.0"))
    }

    func testNonCrossingUpdatesAlwaysProceed() {
        let gate = V2CrossingGate(defaults: defaults())
        for check in [V2CrossingGate.Check.manual, .background, .remoteInstall(requested: "1.8.3")] {
            XCTAssertEqual(gate.decide(current: "1.8.2", target: "1.8.3", check: check), .proceed)
            XCTAssertEqual(gate.decide(current: "2.0.0", target: "2.1.0", check: check), .proceed)
        }
    }

    func testManualCheckAsksUntilConfirmed() {
        let gate = V2CrossingGate(defaults: defaults())
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .manual), .ask)
        // Declining records nothing, so the next manual check asks again.
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .manual), .ask)
        gate.confirm("2.0.0-beta.1")
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .manual), .proceed)
    }

    func testBackgroundNeverInstallsAndOffersOncePerVersion() {
        let gate = V2CrossingGate(defaults: defaults())
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .background), .decline(offer: true))
        gate.markOffered("2.0.0-beta.1")
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .background), .decline(offer: false))
        // A newer v2 build is offered once again.
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.2", check: .background), .decline(offer: true))
    }

    func testAYesCoversOnlyThatVersionsLaterCycles() {
        let gate = V2CrossingGate(defaults: defaults())
        gate.confirm("2.0.0-beta.1")
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .background), .proceed)
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.2", check: .background), .decline(offer: true))
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.2", check: .manual), .ask)
    }

    func testWebConfirmedV2InstallProceeds() {
        let gate = V2CrossingGate(defaults: defaults())
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0-beta.1", check: .remoteInstall(requested: "2.0.0-beta.1")), .proceed)
    }

    func testRemoteInstallConfirmedFor1xNeverLandsOnV2() {
        let gate = V2CrossingGate(defaults: defaults())
        // The web confirm named 1.8.5, but the feed now offers 2.0.0.
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0", check: .remoteInstall(requested: "1.8.5")), .decline(offer: true))
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "2.0.0", check: .remoteInstall(requested: nil)), .decline(offer: true))
    }

    func testTwoXOntoThreeNeverInstallsInTheBackground() {
        let gate = V2CrossingGate(defaults: defaults())
        XCTAssertEqual(gate.decide(current: "2.4.1", target: "3.0.0", check: .background), .decline(offer: true))
        XCTAssertEqual(gate.decide(current: "2.4.1", target: "3.0.0", check: .manual), .ask)
        XCTAssertEqual(gate.decide(current: "2.4.1", target: "3.0.0", check: .remoteInstall(requested: "3.0.0")), .proceed)
    }

    func testConsentForOneMajorNeverCoversTheNext() {
        let gate = V2CrossingGate(defaults: defaults())
        // The web confirm named 2.0.0, but the feed now offers 3.0.0.
        XCTAssertEqual(gate.decide(current: "1.8.2", target: "3.0.0", check: .remoteInstall(requested: "2.0.0")), .decline(offer: true))
    }

    func testWebConsentCoversExactlyTheConfirmedVersion() {
        let gate = V2CrossingGate(defaults: defaults())
        // The card showed 2.0.0, but 2.0.1 shipped before the click.
        XCTAssertEqual(gate.decide(current: "1.8.4", target: "2.0.1", check: .remoteInstall(requested: "2.0.0")), .decline(offer: true))
        XCTAssertEqual(gate.decide(current: "1.8.4", target: "2.0.0-beta.2", check: .remoteInstall(requested: "2.0.0-beta.1")), .decline(offer: true))
    }

    func testWordingNamesEveryConsequence() {
        for part in ["Migrates your database", "Rolling back requires the backup", "30 days"] {
            XCTAssertTrue(V2Crossing.consequences.contains(part), part)
        }
    }
}
