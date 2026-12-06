import Foundation
import XCTest
@testable import DispatchCore

final class LocalServerTrustTaskTests: XCTestCase {
    private final class Sender: NSObject, URLAuthenticationChallengeSender {
        func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
        func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
        func cancel(_ challenge: URLAuthenticationChallenge) {}
    }

    func testTaskAndSessionCallbacksRejectMissingTrustAndUnexpectedAuthentication() {
        let trust = LocalServerTrust(root: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: URL(string: "https://127.0.0.1:12345")!)
        for method in [NSURLAuthenticationMethodServerTrust, NSURLAuthenticationMethodHTTPBasic] {
            let challenge = URLAuthenticationChallenge(
                protectionSpace: URLProtectionSpace(host: "127.0.0.1", port: 12345, protocol: "https", realm: nil, authenticationMethod: method),
                proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: Sender())
            var calls = 0
            let completion: (URLSession.AuthChallengeDisposition, URLCredential?) -> Void = { disposition, credential in
                calls += 1
                XCTAssertEqual(disposition, .cancelAuthenticationChallenge)
                XCTAssertNil(credential)
            }
            trust.urlSession(session, didReceive: challenge, completionHandler: completion)
            trust.urlSession(session, task: task, didReceive: challenge, completionHandler: completion)
            XCTAssertEqual(calls, 2)
        }
        // The unresumed task never opens a network connection.
        task.cancel()
    }
}
