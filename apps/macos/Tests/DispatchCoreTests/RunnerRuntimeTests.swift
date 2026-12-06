import Darwin
import Foundation
import DispatchCore
import XCTest

final class RunnerRuntimeTests: XCTestCase {
    func testResolutionIgnoresTheLaunchingEnvironment() throws {
        let before = getenv("TMPDIR").map { String(cString: $0) }
        defer {
            if let before { setenv("TMPDIR", before, 1) } else { unsetenv("TMPDIR") }
        }
        setenv("TMPDIR", "/different-trial-directory", 1)
        let trial = try RunnerRuntime.temporaryDirectory()
        unsetenv("TMPDIR")
        XCTAssertEqual(try RunnerRuntime.temporaryDirectory(), trial)
        XCTAssertNotEqual(trial, "/different-trial-directory")
        XCTAssertEqual(RunnerRuntime.directory(temporaryDirectory: "/var/folders/user/T/", uid: 501), "/var/folders/user/T/runner-501")
    }

    func testRequiresTheExactRuntimeLocationAndEmptyFrozenRunner() {
        let expected = "/var/folders/user/T/runner-501"
        XCTAssertTrue(RunnerRuntime.acceptsProof(["localRunner": ["runtimeDirectory": expected, "sessions": 0]], expected: expected))
        for body: [String: Any] in [[:], ["localRunner": ["runtimeDirectory": "/tmp/runner-501", "sessions": 0]], ["localRunner": ["runtimeDirectory": expected, "sessions": 1]]] {
            XCTAssertFalse(RunnerRuntime.acceptsProof(body, expected: expected))
        }
    }
}
