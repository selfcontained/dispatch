import XCTest
import Foundation
import Darwin
@testable import DispatchCore

final class RecoveryReadOnlyTests: XCTestCase {
    private let fm = FileManager.default
    private func fixture() throws -> URL {
        let tree = fm.temporaryDirectory.appendingPathComponent("dispatch-readonly-\(UUID().uuidString)").resolvingSymlinksInPath()
        try fm.createDirectory(at: tree.appendingPathComponent("pack"), withIntermediateDirectories: true)
        for name in ["readonly", "pack/data.pack"] {
            try Data("protected".utf8).write(to: tree.appendingPathComponent(name))
            XCTAssertEqual(chmod(tree.appendingPathComponent(name).path, 0o444), 0)
        }
        XCTAssertEqual(chmod(tree.appendingPathComponent("pack").path, 0o555), 0)
        return tree
    }
    private func cleanup(_ tree: URL) {
        chmod(tree.appendingPathComponent("pack").path, 0o755)
        try? fm.removeItem(at: tree)
    }
    func testFlushReadOnlyFilesAndDirectoriesPreservesContentsAndModes() throws {
        let tree = try fixture(); defer { cleanup(tree) }
        let before = try NativeRecoveryStore.digest(tree)
        XCTAssertNoThrow(try NativeRecoveryStore.flushTree(tree))
        XCTAssertEqual(try NativeRecoveryStore.digest(tree), before)
    }
    func testValidationCloneReplacesReadOnlyConfigurationWithoutChangingSource() throws {
        let tree = try fixture(); defer { cleanup(tree) }
        for name in ["postgresql.conf", "postgresql.auto.conf", "pg_hba.conf"] {
            let file = tree.appendingPathComponent(name)
            try Data("archived unsafe configuration".utf8).write(to: file)
            chmod(file.path, 0o444)
        }
        let before = try NativeRecoveryStore.digest(tree)
        let clone = tree.appendingPathComponent("../validation-\(UUID().uuidString)").standardizedFileURL
        defer { cleanup(clone) }
        try NativeRecoveryStore(root: tree).copy(tree, clone)
        try NativeRecoveryStore.writeValidationConfiguration(at: clone)
        XCTAssertEqual(try String(contentsOf: clone.appendingPathComponent("postgresql.conf")), "listen_addresses = '127.0.0.1'\nunix_socket_directories = ''\n")
        XCTAssertEqual(try String(contentsOf: clone.appendingPathComponent("postgresql.auto.conf")), "")
        XCTAssertEqual(try NativeRecoveryStore.digest(tree), before)
    }
    func testCopyAndRestoreReadOnlyTree() throws {
        let tree = try fixture(); defer { cleanup(tree) }
        let destination = tree.appendingPathComponent("../copy-\(UUID().uuidString)").standardizedFileURL
        defer { cleanup(destination) }
        let store = NativeRecoveryStore(root: tree)
        try store.copyState(tree, destination)
        let expected = try NativeRecoveryStore.digest(tree)
        XCTAssertEqual(try NativeRecoveryStore.digest(destination), expected)
        try NativeRecoveryStore.flushTree(destination)
        let live = tree.appendingPathComponent("../live-\(UUID().uuidString)").standardizedFileURL
        let failed = tree.appendingPathComponent("../failed-\(UUID().uuidString)").standardizedFileURL
        defer { cleanup(live); cleanup(failed) }
        try fm.createDirectory(at: live, withIntermediateDirectories: false)
        try Data("live".utf8).write(to: live.appendingPathComponent("session"))
        try store.switchCopy(source: destination, live: live, failed: failed, expected: expected, app: false)
        XCTAssertEqual(try NativeRecoveryStore.digest(live), expected)
        XCTAssertEqual(try String(contentsOf: failed.appendingPathComponent("session")), "live")
        XCTAssertEqual(try NativeRecoveryStore.digest(destination), expected)
    }
    func testUnreadableFilesAndDirectoriesFailWithPath() throws {
        let tree = try fixture(); defer { cleanup(tree) }
        let file = tree.appendingPathComponent("readonly")
        chmod(file.path, 0)
        defer { chmod(file.path, 0o444) }
        for operation: (URL) throws -> String in [{ try NativeRecoveryStore.digest($0) }, { try NativeRecoveryStore.flushTree($0); return "" }] {
            XCTAssertThrowsError(try operation(tree)) { XCTAssertTrue($0.localizedDescription.contains(file.path)) }
        }
        chmod(file.path, 0o444)
        let directory = tree.appendingPathComponent("pack")
        chmod(directory.path, 0)
        XCTAssertThrowsError(try NativeRecoveryStore.digest(tree)) { XCTAssertTrue($0.localizedDescription.contains(directory.path)) }
        XCTAssertThrowsError(try NativeRecoveryStore.flushTree(tree)) { XCTAssertTrue($0.localizedDescription.contains(directory.path)) }
    }
    func testReadableUnsearchableDirectoryReportsFullPath() throws {
        let tree = try fixture(); defer { cleanup(tree) }
        let directory = tree.appendingPathComponent("pack")
        let file = directory.appendingPathComponent("data.pack")
        XCTAssertEqual(chmod(directory.path, 0o600), 0)
        for operation: (URL) throws -> String in [{ try NativeRecoveryStore.digest($0) }, { try NativeRecoveryStore.flushTree($0); return "" }] {
            XCTAssertThrowsError(try operation(tree)) {
                // Foundation may reject listing the directory before child metadata lookup.
                XCTAssertTrue([directory, file].map { "Cannot inspect recovery path: \($0.path)." }.contains($0.localizedDescription))
            }
        }
    }
    func testArtifactCleanupDoesNotFollowLinksOrChangeOutsidePermissions() throws {
        let tree = try fixture(); defer { cleanup(tree) }
        let outside = try fixture(); defer { cleanup(outside) }
        try fm.createSymbolicLink(at: tree.appendingPathComponent("link"), withDestinationURL: outside)
        let before = try NativeRecoveryStore.digest(outside)
        try NativeRecoveryStore.removeArtifact(tree)
        XCTAssertFalse(fm.fileExists(atPath: tree.path))
        XCTAssertEqual(try NativeRecoveryStore.digest(outside), before)
    }

}
