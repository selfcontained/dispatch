import Foundation

/// Preparation failures stop one target until a user asks again or another build
/// is offered. This survives relaunch without changing automatic-update preferences.
public struct UpdatePreparationRetryGate {
    public struct Failure: Equatable {
        public let target: String
        public let message: String
    }
    private static let key = "DispatchUpdatePreparationFailure"
    private let defaults: UserDefaults
    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }
    public var failure: Failure? {
        guard let value = defaults.dictionary(forKey: Self.key),
              let target = value["target"] as? String, !target.isEmpty,
              let message = value["message"] as? String else { return nil }
        return Failure(target: target, message: message)
    }
    public func userRequestedRetry() { defaults.removeObject(forKey: Self.key) }
    /// Returns the retained error only when this automatic offer is still stopped.
    public func stoppedFailure(for target: String, explicit: Bool = false) -> Failure? {
        guard let failure else { return nil }
        if explicit || failure.target != target { userRequestedRetry(); return nil }
        return failure
    }
    /// Authenticated busy deferrals retain their existing timer/budget. Every other
    /// preparation failure stops automatic attempts instead of being described as busy.
    public static func retriesAutomatically(after error: Error) -> Bool {
        guard let deferral = error as? RecoveryDeferral else { return false }
        return RecoveryDeferral.codes.contains(deferral.code)
    }
    @discardableResult
    public func stopAfterFailure(target: String, error: Error) -> Bool {
        if Self.retriesAutomatically(after: error) { return false }
        defaults.set(["target": target, "message": error.localizedDescription], forKey: Self.key)
        return true
    }
}
