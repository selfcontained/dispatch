import XCTest
import Foundation
import Darwin
@testable import DispatchCore

final class RecoveryIPCTests: XCTestCase {
    private let fm = FileManager.default
    private func fixture() throws -> URL {
        let root = URL(fileURLWithPath: "/tmp/dispatch-ipc-\(UUID().uuidString.prefix(8))/state").resolvingSymlinksInPath()
        try fm.createDirectory(at: root.appendingPathComponent("agents/a"), withIntermediateDirectories: true)
        try Data("session".utf8).write(to: root.appendingPathComponent("session"))
        return root
    }
    private func boundSocket(_ path: URL) throws -> Int32 {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw ConfigurationError("socket failed") }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(path.path.utf8) + [0]
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { close(fd); throw ConfigurationError("socket path too long") }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard result == 0 else { close(fd); throw ConfigurationError("bind failed") }
        return fd
    }
    func testClosedSocketAndFIFOAreOmittedConsistentlyAndNotNeededForRestore() throws {
        let root = try fixture(); defer { try? NativeRecoveryStore.removeArtifact(root.deletingLastPathComponent()) }
        let store = NativeRecoveryStore(root: root)
        let metadataDirectory = root.appendingPathComponent("agents")
        let metadata = Array("preserved".utf8)
        XCTAssertEqual(metadata.withUnsafeBytes { setxattr(metadataDirectory.path, "com.dispatch.recovery-test", $0.baseAddress, $0.count, 0, 0) }, 0)
        let expected = try NativeRecoveryStore.digest(root)
        let endpoint = root.appendingPathComponent("agents/a/unusual-name")
        let fd = try boundSocket(endpoint)
        close(fd) // Simulates a stale pathname after its owning process exits.
        let fifo = root.appendingPathComponent("agents/a/pipe")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        XCTAssertEqual(try NativeRecoveryStore.digest(root), expected)
        let snapshot = root.deletingLastPathComponent().appendingPathComponent("snapshot")
        defer { try? NativeRecoveryStore.removeArtifact(snapshot) }
        try store.copyState(root, snapshot)
        XCTAssertFalse(fm.fileExists(atPath: snapshot.appendingPathComponent("agents/a/unusual-name").path))
        XCTAssertFalse(fm.fileExists(atPath: snapshot.appendingPathComponent("agents/a/pipe").path))
        XCTAssertEqual(try NativeRecoveryStore.digest(snapshot), expected)
        var copiedMetadata = [UInt8](repeating: 0, count: metadata.count)
        XCTAssertEqual(copiedMetadata.withUnsafeMutableBytes { getxattr(snapshot.appendingPathComponent("agents").path, "com.dispatch.recovery-test", $0.baseAddress, $0.count, 0, 0) }, metadata.count)
        XCTAssertEqual(copiedMetadata, metadata)
        let live = root.deletingLastPathComponent().appendingPathComponent("live")
        let failed = root.deletingLastPathComponent().appendingPathComponent("failed")
        defer { try? NativeRecoveryStore.removeArtifact(live); try? NativeRecoveryStore.removeArtifact(failed) }
        try fm.createDirectory(at: live, withIntermediateDirectories: false)
        try store.switchCopy(source: snapshot, live: live, failed: failed, expected: expected, app: false)
        XCTAssertEqual(try NativeRecoveryStore.digest(live), expected)
        XCTAssertFalse(fm.fileExists(atPath: live.appendingPathComponent("agents/a/unusual-name").path))
        // Host startup unlinks/recreates its endpoint; no recovery copy supplies it.
        let recreated = try boundSocket(live.appendingPathComponent("agents/a/unusual-name"))
        close(recreated)
        XCTAssertTrue(fm.fileExists(atPath: endpoint.path), "The stale source path was never removed")
    }
    func testOwnedSocketAndFIFOBlockEvenWithoutListeningOrRecognizedName() throws {
        let root = try fixture(); defer { try? NativeRecoveryStore.removeArtifact(root.deletingLastPathComponent()) }
        let endpoint = root.appendingPathComponent("agents/a/arbitrary")
        var fd = try boundSocket(endpoint) // Bound but not listening still has a live owner.
        defer { if fd >= 0 { close(fd) } }
        XCTAssertThrowsError(try NativeRecoveryStore.digest(root)) { XCTAssertTrue($0.localizedDescription.contains(endpoint.path)) }
        let target = root.deletingLastPathComponent().appendingPathComponent("blocked")
        XCTAssertThrowsError(try NativeRecoveryStore(root: root).copyState(root, target))
        XCTAssertFalse(fm.fileExists(atPath: target.path))
        close(fd); fd = -1
        let fifo = root.appendingPathComponent("agents/a/not-a-host-socket")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        let alias = root.deletingLastPathComponent().appendingPathComponent("fifo-alias")
        XCTAssertEqual(link(fifo.path, alias.path), 0)
        let pipe = open(alias.path, O_RDWR | O_NONBLOCK)
        XCTAssertGreaterThanOrEqual(pipe, 0)
        defer { close(pipe) }
        XCTAssertThrowsError(try NativeRecoveryStore.digest(root)) { XCTAssertTrue($0.localizedDescription.contains(fifo.path)) }
    }
    func testOwnedSocketsWithUnicodeAndBackslashPathsBlockBackup() throws {
        for name in ["café", "back\\slash", "control\u{1}", "caret^A"] {
            let root = try fixture(); defer { try? NativeRecoveryStore.removeArtifact(root.deletingLastPathComponent()) }
            let directory = root.appendingPathComponent(name)
            try fm.createDirectory(at: directory, withIntermediateDirectories: false)
            let endpoint = directory.appendingPathComponent("endpoint")
            let fd = try boundSocket(endpoint)
            defer { close(fd) }
            XCTAssertThrowsError(try NativeRecoveryStore.digest(root)) { XCTAssertTrue($0.localizedDescription.contains(endpoint.path)) }
            let target = root.deletingLastPathComponent().appendingPathComponent("blocked")
            XCTAssertThrowsError(try NativeRecoveryStore(root: root).copyState(root, target))
            XCTAssertFalse(fm.fileExists(atPath: target.path))
        }
    }
    func testLsofPathDecoderRejectsUnknownOrAmbiguousEncoding() {
        XCTAssertEqual(NativeRecoveryStore.decodeLsofPath(#"/tmp/caf\xc3\xa9"#), "/tmp/café")
        XCTAssertEqual(NativeRecoveryStore.decodeLsofPath(#"/tmp/back\\slash"#), #"/tmp/back\slash"#)
        XCTAssertNil(NativeRecoveryStore.decodeLsofPath(#"/tmp/unknown\q"#))
        XCTAssertNil(NativeRecoveryStore.decodeLsofPath(#"/tmp/short\x1"#))
        XCTAssertNil(NativeRecoveryStore.decodeLsofPath(#"/tmp/sign\x+1"#))
        XCTAssertNil(NativeRecoveryStore.decodeLsofPath(#"/tmp/bad\xff"#))
        XCTAssertNil(NativeRecoveryStore.decodeLsofPath(#"/tmp/nul\x00"#))
        XCTAssertNil(NativeRecoveryStore.decodeLsofPath("/tmp/ambiguous^A"))
    }

}
