import Foundation

/// Missing Local health is a legacy server; API liveness still opens the web UI.
public struct LocalRunnerPresentation {
    public let label: String
    public let reason: String?
    public init?(body: [String: Any]) {
        guard let runner = body["localRunner"] as? [String: Any],
              let state = runner["state"] as? String, state != "ready" else { return nil }
        label = state == "starting" ? "Local runner starting" : "Local runner unavailable"
        reason = (runner["reason"] as? String).map { String($0.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\r", with: " ").prefix(120)) }
            ?? (state == "starting" ? "Local agents are unavailable" : "Check server logs")
    }
}
