import AppKit
import DispatchCore
@testable import DispatchMenu
import XCTest

@MainActor
final class V2CrossingAlertTests: XCTestCase {
    func testAlertNamesTheActionAndItsConsequences() {
        let alert = V2CrossingAlert.make(target: "2.0.0-beta.1")
        XCTAssertEqual(alert.messageText, "Update to Dispatch 2.0.0-beta.1?")
        XCTAssertEqual(alert.informativeText, V2Crossing.consequences)
        XCTAssertEqual(alert.buttons.map(\.title), ["Update to 2.0.0-beta.1", "Cancel"])
        XCTAssertEqual(alert.buttons[0].keyEquivalent, "", "Return must not confirm")
    }
}
