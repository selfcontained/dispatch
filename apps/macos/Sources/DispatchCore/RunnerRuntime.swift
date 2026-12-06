import Darwin
import Foundation

/// The trial helper has a minimal environment; launchd normally supplies TMPDIR.
/// Resolve from Darwin, never the caller's environment, so both workers exercise
/// the same socket directory (including its ownership and permissions).
public enum RunnerRuntime {
    public static func temporaryDirectory() throws -> String {
        let count = confstr(_CS_DARWIN_USER_TEMP_DIR, nil, 0)
        guard count > 1 else { throw ConfigurationError("Cannot resolve the Local runner temporary directory.") }
        var buffer = [CChar](repeating: 0, count: count)
        guard confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, count) == count else {
            throw ConfigurationError("Cannot resolve the Local runner temporary directory.")
        }
        return String(cString: buffer)
    }

    public static func directory(temporaryDirectory: String, uid: uid_t = getuid()) -> String {
        URL(fileURLWithPath: temporaryDirectory).appendingPathComponent("runner-\(uid)").path
    }

    public static func directory() throws -> String { directory(temporaryDirectory: try temporaryDirectory()) }

    public static func acceptsProof(_ body: [String: Any], expected: String) -> Bool {
        guard let runner = body["localRunner"] as? [String: Any] else { return false }
        return runner["runtimeDirectory"] as? String == expected && runner["sessions"] as? Int == 0
    }
}
