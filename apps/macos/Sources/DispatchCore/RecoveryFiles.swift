import Foundation
import Darwin

extension NativeRecoveryStore {
    /// Enumeration errors must never turn an incomplete tree into a valid snapshot.
    static func recoveryEntries(_ tree: URL, excludingMedia: Bool) throws -> [URL] {
        let fm = FileManager.default
        var entries = [URL]()
        func visit(_ directory: URL) throws {
            let names: [String]
            do { names = try fm.contentsOfDirectory(atPath: directory.path) }
            catch { throw ConfigurationError("Cannot inspect recovery path: \(directory.path).") }
            for name in names {
                if excludingMedia, directory == tree, name == media { continue }
                let url = directory.appendingPathComponent(name)
                entries.append(url)
                let type: FileAttributeType?
                do { type = try fm.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType }
                catch { throw ConfigurationError("Cannot inspect recovery path: \(url.path).") }
                if type == .typeDirectory { try visit(url) }
            }
        }
        try visit(tree)
        return entries
    }

    /// Only for artifacts already authorized for deletion, never live state or a
    /// retained recovery point. Directory write permission is needed to unlink children;
    /// regular-file permissions need no changes. Do not follow symlinks.
    static func makeArtifactDirectoryRemovable(_ url: URL) throws {
        let fd = open(url.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_DIRECTORY)
        guard fd >= 0 else { throw ConfigurationError("Cannot clean update directory: \(url.path).") }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, fchmod(fd, info.st_mode | 0o700) == 0 else {
            throw ConfigurationError("Cannot clean update directory: \(url.path).")
        }
    }

    static func removeArtifact(_ url: URL) throws {
        let fm = FileManager.default
        let attrs = try fm.attributesOfItem(atPath: url.path)
        if attrs[.type] as? FileAttributeType == .typeDirectory {
            try makeArtifactDirectoryRemovable(url)
            for child in try fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) {
                try removeArtifact(child)
            }
        }
        try fm.removeItem(at: url)
    }
}
