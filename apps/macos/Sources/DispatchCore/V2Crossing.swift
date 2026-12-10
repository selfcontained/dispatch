import Foundation

/// An update onto a new major (first 1.x onto v2: it migrates the database and merges
/// projects, and only a backup restore goes back). Sparkle never installs one without a yes.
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

    /// Any update onto a higher major (1.x onto 2, 2.x onto 3). An unreadable running
    /// version counts as crossing onto any major from 2 up: only release builds
    /// carry a readable version, and a crossing must never install unasked.
    public static func isCrossing(current: String?, target: String?) -> Bool {
        guard let next = major(target), next >= 2 else { return false }
        guard let running = major(current) else { return true }
        return next > running
    }
}

/// Decides whether Sparkle may proceed with an update, and remembers answers so a
/// declined crossing is offered once per major version instead of on every check.
public struct V2CrossingGate {
    public enum Check: Equatable, Sendable {
        /// "Check for Updates…": the person is at the Mac and waiting.
        case manual
        /// A scheduled or automatic check, which may download and install silently.
        case background
        /// An install the web app asked for; `requested` is the version its
        /// confirmation named. Only a requested crossing carries crossing consent.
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
        case .remoteInstall(let requested) where V2Crossing.isCrossing(current: current, target: requested)
            && V2Crossing.major(requested) == V2Crossing.major(target):
            return .proceed
        case .manual: return .ask
        case .background, .remoteInstall: return .decline(offer: defaults.string(forKey: Self.offeredKey) != target)
        }
    }

    /// A yes covers this version's later cycles: deferred retries, resumed downloads.
    public func confirm(_ target: String) { defaults.set(target, forKey: Self.confirmedKey) }
    public func markOffered(_ target: String) { defaults.set(target, forKey: Self.offeredKey) }
}
