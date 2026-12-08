import Foundation

public enum ServerEnvironment {
    public static func shouldRemove(_ key: String) -> Bool {
        key.hasPrefix("DISPATCH_") || key.hasPrefix("RUNNER_")
    }
}
