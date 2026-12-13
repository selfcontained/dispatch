import Foundation

/// Actual operation boundaries shared with the web client. No elapsed-time estimates.
public struct AppUpdateProgress: Codable, Equatable {
    public enum Step: String, Codable { case download, extract, prepare, stop, backup, verify, replace, start, health, rollback; case restoreService = "restore-service" }
    public var step: Step
    public var percent: Double?
    public init(_ step: Step, percent: Double? = nil) {
        self.step = step
        self.percent = percent.flatMap { $0.isFinite ? min(100, max(0, $0)) : nil }
    }
    public static func download(received: UInt64, expected: UInt64) -> Self {
        Self(.download, percent: expected > 0 ? Double(received) / Double(expected) * 100 : nil)
    }
    public static func path(root: URL) -> URL { NativeRecoveryStore(root: root).directory.appendingPathComponent("app-update-state.json") }
    public static func clear(root: URL) { try? FileManager.default.removeItem(at: path(root: root)) }
    public static func read(root: URL) -> AppUpdateState? {
        guard let data = try? Data(contentsOf: path(root: root)) else { return nil }
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(AppUpdateState.self, from: data)
    }
    public static func save(_ state: AppUpdateState, root: URL) {
        // Only in-flight progress survives a process handoff. Terminal state is
        // reported live; retaining it here could resurrect a later stale step.
        guard (state.phase == .downloading || state.phase == .installing),
              state.error == nil, state.progress != nil else { clear(root: root); return }
        // Feedback must never interrupt recovery or change its safety decisions.
        do {
            try NativeRecoveryStore(root: root).initialize()
            try state.encoded().write(to: path(root: root), options: .atomic)
        } catch {}
    }
    public static func report(_ step: Step, root: URL) {
        guard var state = read(root: root) else { return }
        state.phase = .installing; state.progress = Self(step)
        save(state, root: root)
    }
}

/// Injected monotonic time makes the rate limit deterministic in tests. Boundaries
/// and completion always publish; repeated samples publish at most four times/s.
public struct UpdateProgressGate {
    private var last: AppUpdateProgress?
    private var sentAt: Double = -.infinity
    public init() {}
    public mutating func accepts(_ value: AppUpdateProgress, now: Double) -> Bool {
        guard value != last else { return false }
        guard value.step != last?.step || value.percent == 100 || now - sentAt >= 0.25 else { return false }
        last = value; sentAt = now; return true
    }
}
