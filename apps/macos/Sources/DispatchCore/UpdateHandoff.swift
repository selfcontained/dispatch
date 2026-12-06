import Foundation

/// One live Sparkle installation, including its postponed continuation. Recovery on disk
/// is separate: it can outlive this process, but must not identify a later update check.
@MainActor
public final class UpdateHandoff {
    public private(set) var intent: UpdateRecovery?
    public private(set) var active = false
    public private(set) var busy = false
    public private(set) var prepared = false
    private var continuation: (() -> Void)?

    public init() {}
    public func begin(_ value: UpdateRecovery) {
        guard !active else { return }
        intent = value; active = true; prepared = false
    }
    public func postpone(_ handler: @escaping () -> Void) { continuation = handler }
    public func prepare(save: (UpdateRecovery) throws -> Void, stop: () async throws -> Void) async throws {
        guard active, let intent else { throw ConfigurationError("No update installation is pending.") }
        guard !busy else { throw ConfigurationError("The update handoff is already in progress.") }
        if prepared { return }
        busy = true
        defer { busy = false }
        // Retain intent and continuation on either failure so Retry finishes this same cycle.
        try save(intent)
        try await stop()
        prepared = true
    }
    /// Withdraw before releasing protection. If restart fails, the caller retains its
    /// durable recovery intent, while the stale Sparkle continuation is already gone.
    public func cancelPreparation(reason: String, withdraw: () async -> Bool,
                                  release: () throws -> Void, restore: () async throws -> Void) async throws {
        guard await withdraw() else {
            throw ConfigurationError("\(reason) The installer could not be removed; update protection was retained.")
        }
        try release()
        abort()
        do { try await restore() }
        catch {
            throw ConfigurationError("\(reason) The Dispatch server did not restart: \(error.localizedDescription) Use Start Server or Retry Update Recovery.")
        }
    }
    public func resume() {
        guard active, prepared, let handler = continuation else { return }
        continuation = nil
        handler()
    }
    @discardableResult
    public func abort() -> Bool {
        guard active else { return false }
        active = false; prepared = false; intent = nil; continuation = nil
        return true
    }
}
