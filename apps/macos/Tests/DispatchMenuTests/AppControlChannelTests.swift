import DispatchCore
import Foundation
@testable import DispatchMenu
import XCTest

final class AppControlChannelTests: XCTestCase {
    @MainActor
    func testHTTPSPassesTheSameScopedTrustToSessionAndByteTask() async throws {
        try await assertDelegateWiring(scheme: "https")
    }

    @MainActor
    func testHTTPDoesNotInstallACustomTrustDelegate() async throws {
        try await assertDelegateWiring(scheme: "http")
    }

    @MainActor
    private func assertDelegateWiring(scheme: String) async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-control-wiring-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let token = try AppControlToken.create(root: root)
        var calls = 0
        let channel = AppControlChannel(root: root) { session, request, delegate in
            calls += 1
            XCTAssertEqual(request.url?.absoluteString, "\(scheme)://127.0.0.1:12345/api/v1/mac-app/control")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
            if scheme == "https" {
                let trust = try XCTUnwrap(delegate as? LocalServerTrust)
                XCTAssertTrue(session.delegate === trust)
                XCTAssertTrue(trust.responds(to: #selector(URLSessionTaskDelegate.urlSession(_:task:didReceive:completionHandler:))))
            } else {
                XCTAssertNil(delegate)
                XCTAssertNil(session.delegate)
            }
            // No task is started and no network is used by this wiring test.
            throw URLError(.cancelled)
        }
        channel.serverURL = { URL(string: "\(scheme)://127.0.0.1:12345") }
        await channel.connectOnce()
        XCTAssertEqual(calls, 1)
    }
}
