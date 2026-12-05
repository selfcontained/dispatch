import Foundation

/// The update from 1.x onto v2: it migrates the database and merges projects, and
/// only a backup restore goes back. Sparkle never installs it without a yes.
public enum V2Crossing {
    /// The Mac app's one source for this wording. The confirmation alert's text.
    public static let consequences = "Migrates your database. Rolling back requires the backup, kept for 30 days."
    /// Settings footer line, shown only while the v2 channel is selected.
    public static let channelNote = "Migrates your database. Rolling back requires a backup."

    /// Major version of `1.8.2`, `v2.0.0`, or `2.0.0-beta.1`; nil when unreadable.
    public static func major(_ version: String?) -> Int? {
        guard let version else { return nil }
        let trimmed = version.trimmingCharacters(in: .whitespaces)
        let bare = trimmed.hasPrefix("v") ? String(trimmed.dropFirst()) : trimmed
        let core = bare.split(separator: "-", maxSplits: 1).first.map(String.init) ?? ""
        let parts = core.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }) else { return nil }
        return Int(parts[0])
    }

    /// Target major 2 from a running major 1. An unreadable running version counts
    /// as 1.x: only 1.x builds carry this check.
    public static func isCrossing(current: String?, target: String?) -> Bool {
        guard major(target) == 2 else { return false }
        let running = major(current)
        return running == nil || running == 1
    }
}

/// Decides whether Sparkle may proceed with an update, and remembers answers so a
/// declined crossing is offered once per v2 version instead of on every check.
public struct V2CrossingGate {
    public enum Check: Equatable, Sendable {
        /// "Check for Updates…": the person is at the Mac and waiting.
        case manual
        /// A scheduled or automatic check, which may download and install silently.
        case background
        /// An install the web app asked for; `requested` is the version its
        /// confirmation named. Only a requested v2 version carries v2 consent.
        case remoteInstall(requested: String?)
    }
    public enum Decision: Equatable, Sendable {
        case proceed
        /// Ask now; proceed only on yes.
        case ask
        /// Don't proceed this cycle. `offer` asks once after the cycle ends.
        case decline(offer: Bool)
    }

    static let confirmedKey = "DispatchV2CrossingConfirmed"
    static let offeredKey = "DispatchV2CrossingOffered"
    private let defaults: UserDefaults
    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public func decide(current: String?, target: String?, check: Check) -> Decision {
        guard V2Crossing.isCrossing(current: current, target: target) else { return .proceed }
        if let target, defaults.string(forKey: Self.confirmedKey) == target { return .proceed }
        switch check {
        case .remoteInstall(let requested) where V2Crossing.isCrossing(current: current, target: requested):
            return .proceed
        case .manual: return .ask
        case .background, .remoteInstall: return .decline(offer: defaults.string(forKey: Self.offeredKey) != target)
        }
    }

    /// A yes covers this version's later cycles: deferred retries, resumed downloads.
    public func confirm(_ target: String) { defaults.set(target, forKey: Self.confirmedKey) }
    public func markOffered(_ target: String) { defaults.set(target, forKey: Self.offeredKey) }
}
