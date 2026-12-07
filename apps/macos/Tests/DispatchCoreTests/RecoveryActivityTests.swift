import CryptoKit
import Darwin
import Foundation
import XCTest
@testable import DispatchCore

final class RecoveryActivityTests: XCTestCase {
    func testStrictActivityRequiresSignedExplicitBooleanAndMatchingInstance() throws {
        let key = "fixture-token", challenge = "fresh-challenge"
        func signed(_ body: [String: Any], proofKey: String? = nil) throws -> Data {
            let payload = try "dispatch-recovery-v1\n\(RecoveryProtocol.prefix)status\n\(challenge)\n\(RecoveryProtocol.canonical(body))\n{}"
            let mac = HMAC<SHA256>.authenticationCode(for: Data(payload.utf8), using: SymmetricKey(data: Data((proofKey ?? key).utf8)))
            var result = body
            result["proof"] = mac.map { String(format: "%02x", $0) }.joined()
            return try JSONSerialization.data(withJSONObject: result)
        }
        func read(_ body: [String: Any], status: Int = 200, proofKey: String? = nil, strict: Bool = true) throws -> Bool {
            try RecoveryProtocol.authenticatedActivity(status: status, data: signed(body, proofKey: proofKey), key: key, challenge: challenge, instanceID: "this-mac", strict: strict)
        }
        let identity: [String: Any] = ["instance": ["macInstanceId": "this-mac"]]
        XCTAssertFalse(try read(identity.merging(["busy": false]) { _, new in new }))
        XCTAssertTrue(try read(identity.merging(["busy": true]) { _, new in new }))
        XCTAssertThrowsError(try read(identity)) // legacy server lacks capability
        XCTAssertFalse(try read(identity, strict: false)) // preserve manual behavior
        for malformed: Any in ["false", 0, 1, NSNull(), []] {
            XCTAssertThrowsError(try read(identity.merging(["busy": malformed]) { _, new in new }))
        }
        XCTAssertThrowsError(try read(["busy": false, "instance": ["macInstanceId": "other-mac"]]))
        XCTAssertThrowsError(try read(["busy": false]))
        XCTAssertThrowsError(try read(identity, status: 503))
        XCTAssertThrowsError(try read(identity.merging(["busy": false]) { _, new in new }, proofKey: "wrong-token"))
        let valid = try signed(identity.merging(["busy": false]) { _, new in new })
        XCTAssertThrowsError(try RecoveryProtocol.authenticatedActivity(status: 200, data: valid, key: key, challenge: "replayed-challenge", instanceID: "this-mac", strict: true))
        XCTAssertThrowsError(try RecoveryProtocol.authenticatedActivity(status: 200, data: Data("invalid".utf8), key: key, challenge: challenge, instanceID: "this-mac", strict: true))
    }

    func testRecoveryUsesRunningPortAndRejectsCorruptSnapshot() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-recovery-config-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let saved = Configuration(port: 15001, databaseURL: "postgres://localhost/isolated")
        var running = saved
        running.port = 15002
        try saved.save(to: root.appendingPathComponent("configuration.json"))
        XCTAssertEqual(try RecoveryProtocol.serverConfiguration(root: root), saved)
        let snapshot = root.appendingPathComponent("running-configuration.json")
        try running.save(to: snapshot)
        XCTAssertEqual(try RecoveryProtocol.serverConfiguration(root: root), running)
        try Data("invalid".utf8).write(to: snapshot)
        XCTAssertThrowsError(try RecoveryProtocol.serverConfiguration(root: root))
    }

    func testActivityUsesRunningConfigurationAfterSettingsChange() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("dispatch-recovery-tls-\(UUID())")
        let ca = root.appendingPathComponent("tls/ca")
        try FileManager.default.createDirectory(at: ca, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        func openssl(_ arguments: [String]) throws {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
            process.arguments = arguments; process.currentDirectoryURL = root
            process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
            try process.run(); process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, 0)
        }
        try Data("[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n".utf8).write(to: root.appendingPathComponent("ca.cnf"))
        try openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2", "-subj", "/CN=Isolated recovery test", "-config", "ca.cnf", "-keyout", "ca-key.pem", "-out", "ca.pem"])
        try openssl(["x509", "-in", "ca.pem", "-outform", "DER", "-out", "tls/ca/cert.cer"])
        try openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", "server-key.pem", "-out", "server.csr"])
        try Data("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n".utf8).write(to: root.appendingPathComponent("server.cnf"))
        try openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca-key.pem", "-CAcreateserial", "-days", "2", "-sha256", "-extfile", "server.cnf", "-out", "server.pem"])

        let instanceID = UUID().uuidString
        let token = try AppControlToken.create(root: root)
        let serverModules = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("server/node_modules/fastify").path
        let script = """
        const fastify = require('\(serverModules)');
        const { readFileSync } = require('node:fs');
        const { createHmac } = require('node:crypto');
        const app = fastify({https: {cert: readFileSync('server.pem'), key: readFileSync('server-key.pem')}});
        app.get('/api/v1/system/update-recovery/status', (req, res) => {
          if (req.headers.authorization !== 'Dispatch-Recovery \(token)') return res.code(401).send({});
          const challenge = new URL(req.url, 'https://localhost').searchParams.get('challenge');
          const body = {busy: false, instance: {macInstanceId: '\(instanceID)'}};
          const payload = 'dispatch-recovery-v1\\n/api/v1/system/update-recovery/status\\n' + challenge + '\\n' + JSON.stringify(body) + '\\n{}';
          const proof = createHmac('sha256', '\(token)').update(payload).digest('hex');
          return {...body, proof};
        });
        app.listen({port: 0, host: '127.0.0.1'}).then(() => {
          process.stdout.write(JSON.stringify({ready: true, port: app.server.address().port}) + '\\n');
        }).catch(error => { console.error(error); process.exit(1); });
        """
        try Data(script.utf8).write(to: root.appendingPathComponent("server.cjs"))
        let server = Process()
        server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        server.arguments = ["bun", "server.cjs"]
        server.currentDirectoryURL = root
        let readiness = Pipe()
        let errors = root.appendingPathComponent("startup-errors.log")
        XCTAssertTrue(FileManager.default.createFile(atPath: errors.path, contents: nil))
        let errorOutput = try FileHandle(forWritingTo: errors)
        server.standardOutput = readiness; server.standardError = errorOutput
        try server.run()
        // Close our writer so a child startup failure produces EOF instead of a hang.
        try readiness.fileHandleForWriting.close()
        defer {
            if server.isRunning { server.terminate() }; server.waitUntilExit()
            try? readiness.fileHandleForReading.close(); try? errorOutput.close()
        }
        // Signal only after listen succeeds. Scheduling speed is never the assertion;
        // exit/EOF, malformed output, and startup errors fail with their actual cause.
        let ready: Data = try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global().async {
                do {
                    var line = Data()
                    while let byte = try readiness.fileHandleForReading.read(upToCount: 1), !byte.isEmpty {
                        if byte == Data([10]) { continuation.resume(returning: line); return }
                        line.append(byte)
                        guard line.count <= 1024 else { throw ConfigurationError("Invalid HTTPS fixture readiness signal.") }
                    }
                    let diagnostics = (try? String(contentsOf: errors)) ?? ""
                    throw ConfigurationError("HTTPS fixture exited before readiness: \(diagnostics)")
                } catch { continuation.resume(throwing: error) }
            }
        }
        struct Ready: Decodable { let ready: Bool; let port: Int }
        let signal = try JSONDecoder().decode(Ready.self, from: ready)
        XCTAssertTrue(signal.ready)
        let configuration = Configuration(port: signal.port, databaseURL: "postgres://test@127.0.0.1/isolated", instanceID: instanceID, localTLS: true)
        try configuration.save(to: root.appendingPathComponent("running-configuration.json"))
        var saved = configuration
        // Settings may reload a pre-HTTPS local-database.json while the worker
        // has already upgraded its active configuration to HTTPS.
        saved.localTLS = nil
        saved.hosts = ["127.0.0.1", "192.168.1.210"]
        try saved.save(to: root.appendingPathComponent("configuration.json"))
        let busy = try await RecoveryProtocol.updateBusy(root: root, strict: true)
        XCTAssertFalse(busy)
        // Legacy installations without a worker snapshot still use saved settings.
        try FileManager.default.removeItem(at: root.appendingPathComponent("running-configuration.json"))
        try configuration.save(to: root.appendingPathComponent("configuration.json"))
        let legacyBusy = try await RecoveryProtocol.updateBusy(root: root)
        XCTAssertFalse(legacyBusy)
    }
}
