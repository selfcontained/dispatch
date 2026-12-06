import DispatchCore
import XCTest

final class LocalRunnerPresentationTests: XCTestCase {
    func testSeparatesAPILivenessFromLocalAgentReadiness() {
        XCTAssertNil(LocalRunnerPresentation(body: ["status": "ok"]))
        XCTAssertNil(LocalRunnerPresentation(body: ["localRunner": ["state": "ready"]]))
        let starting = LocalRunnerPresentation(body: ["localRunner": ["state": "starting"]])
        XCTAssertEqual(starting?.label, "Local runner starting")
        let failed = LocalRunnerPresentation(body: ["status": "ok", "localRunner": ["state": "failed", "reason": "Runtime permissions or ownership are unsafe"]])
        XCTAssertEqual(failed?.label, "Local runner unavailable")
        XCTAssertEqual(failed?.reason, "Runtime permissions or ownership are unsafe")
    }
}
