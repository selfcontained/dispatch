import Foundation
import Darwin

extension NativeRecoveryStore {
    /// Enumeration errors must never turn an incomplete tree into a valid snapshot.
    static func recoveryEntries(_ tree: URL, excludingCarriedState: Bool, excludingInactiveIPC: Bool = false) throws -> [URL] {
        let fm = FileManager.default
        var entries = [URL]()
        var ipcUse: RecoveryIPCUse?
        func visit(_ directory: URL) throws {
            let names: [String]
            do { names = try fm.contentsOfDirectory(atPath: directory.path) }
            catch { throw ConfigurationError("Cannot inspect recovery path: \(directory.path).") }
            for name in names {
                let url = directory.appendingPathComponent(name)
                let relative = String(url.path.dropFirst(tree.path.count + 1))
                if excludingCarriedState, carriedStatePaths.contains(relative) { continue }
                if excludingInactiveIPC, try inactiveRecoveryIPC(url, use: &ipcUse) { continue }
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

    struct RecoveryIPCUse {
        var paths = Set<String>()
        var fifoInodes = Set<UInt64>()
    }
    /// lsof's pathname selector misses open FIFOs on macOS. Inspect a complete,
    /// bounded descriptor listing instead; cache once per stopped-tree traversal.
    /// FIFOs also match inode, covering alternate hard-link names conservatively.
    static func inactiveRecoveryIPC(_ url: URL, use: inout RecoveryIPCUse?) throws -> Bool {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { throw ConfigurationError("Cannot inspect recovery path: \(url.path).") }
        let kind = info.st_mode & S_IFMT
        guard [S_IFSOCK, S_IFIFO].contains(kind) else { return false }
        let message = "Recovery cannot omit an active or unverified socket or FIFO: \(url.path). Stop all hosts before retrying."
        if use == nil {
            let (status, output) = RecoveryCommand.status(URL(fileURLWithPath: "/usr/sbin/lsof"), ["-nP", "-F", "pftin"], timeout: 15)
            let lines = output.split(separator: "\n")
            guard status == 0, !lines.isEmpty, lines.allSatisfy({ "pftin".contains($0.first!) }) else { throw ConfigurationError(message) }
            var result = RecoveryIPCUse()
            var type = ""
            for line in lines {
                let value = String(line.dropFirst())
                switch line.first {
                case "p", "f": type = ""
                case "t": type = value
                case "n" where ["unix", "FIFO"].contains(type):
                    guard let path = decodeLsofPath(value) else { throw ConfigurationError(message) }
                    result.paths.insert(URL(fileURLWithPath: path).resolvingSymlinksInPath().path)
                case "i" where type == "FIFO":
                    guard let inode = UInt64(value) else { throw ConfigurationError(message) }
                    result.fifoInodes.insert(inode)
                default: break
                }
            }
            use = result
        }
        guard let use, !use.paths.contains(url.resolvingSymlinksInPath().path),
              kind != S_IFIFO || !use.fifoInodes.contains(UInt64(info.st_ino)) else { throw ConfigurationError(message) }
        return true
    }

    /// LC_ALL=C makes lsof encode non-ASCII bytes as \xHH and double backslashes.
    /// Decode exactly once. Unknown escapes or invalid UTF-8 are not absence of ownership.
    static func decodeLsofPath(_ escaped: String) -> String? {
        let input = Array(escaped.utf8)
        var bytes = [UInt8]()
        var index = 0
        while index < input.count {
            if input[index] != 92 { bytes.append(input[index]); index += 1; continue }
            guard index + 1 < input.count else { return nil }
            if input[index + 1] == 92 { bytes.append(92); index += 2; continue }
            guard input[index + 1] == 120, index + 3 < input.count,
                  input[(index + 2)...(index + 3)].allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }),
                  let byte = UInt8(String(decoding: input[(index + 2)...(index + 3)], as: UTF8.self), radix: 16) else { return nil }
            guard byte != 0 else { return nil }
            bytes.append(byte); index += 4
        }
        // lsof prints control bytes as ^A, indistinguishable from a literal ^A name.
        guard !bytes.contains(94) else { return nil }
        return String(bytes: bytes, encoding: .utf8)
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
