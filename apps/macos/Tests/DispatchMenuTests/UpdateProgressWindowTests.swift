import AppKit
import DispatchCore
@testable import DispatchMenu
import XCTest
#if SPARKLE_UPDATES
import Sparkle
#endif

final class UpdateProgressWindowTests: XCTestCase {
    @MainActor private func descendants(_ view: NSView) -> [NSView] {
        view.subviews.flatMap { [$0] + descendants($0) }
    }
    @MainActor private func capture(_ controller: NSWindowController, name: String) throws {
        guard let directory = ProcessInfo.processInfo.environment["DISPATCH_UPDATE_SCREENSHOTS"] else { return }
        let window = try XCTUnwrap(controller.window)
        window.contentView?.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
        let capture = Process()
        capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        capture.arguments = ["-x", "-l", "\(window.windowNumber)", URL(fileURLWithPath: directory).appendingPathComponent("\(name).png").path]
        try capture.run(); capture.waitUntilExit()
        XCTAssertEqual(capture.terminationStatus, 0)

    }
    @MainActor func testProgressHasNoActionsUntilStoppedAndCanBeDismissed() throws {
        _ = NSApplication.shared
        let controller = UpdateProgressWindow()
        defer { controller.close() }
        controller.showWindow(nil)
        let view = try XCTUnwrap(controller.window?.contentView)
        let controls = descendants(view)
        XCTAssertTrue(controls.compactMap { $0 as? NSButton }.allSatisfy(\.isHidden))
        XCTAssertFalse(try XCTUnwrap(controller.window).styleMask.contains(.closable))
        XCTAssertTrue(controls.compactMap { $0 as? NSTextField }.contains { $0.stringValue == "Preparing update…" })
        try capture(controller, name: "preparing")
        controller.update(.restarting)
        XCTAssertTrue(controls.compactMap { $0 as? NSTextField }.contains { $0.stringValue == "Restarting Dispatch…" })
        try capture(controller, name: "restarting")
        controller.update(.stopped(String(repeating: "Long recovery explanation. ", count: 30)))
        try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { $0.title == "Show Details" }).performClick(nil)
        view.layoutSubtreeIfNeeded()
        let detail = try XCTUnwrap(controls.compactMap { $0 as? NSTextField }.first { $0.stringValue.hasPrefix("Long recovery") })
        XCTAssertTrue(view.bounds.contains(detail.convert(detail.bounds, to: view)), "Long errors must fit in the resized window")
        controller.update(.stopped("Agents are still working. Dispatch will retry automatically when agents are idle."))
        XCTAssertTrue(controls.compactMap { $0 as? NSProgressIndicator }.allSatisfy(\.isHidden))
        let dismiss = try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { !$0.isHidden })
        XCTAssertEqual(dismiss.title, "OK")
        try capture(controller, name: "paused")
        dismiss.performClick(nil)
        XCTAssertFalse(try XCTUnwrap(controller.window).isVisible)
    }
    @MainActor func testStoppedMessageWrapsAfterMeasuredProgress() throws {
        _ = NSApplication.shared
        let controller = UpdateProgressWindow()
        defer { controller.close() }
        controller.showProgress(AppUpdateProgress(.prepare))
        controller.update(.stopped("Agents are still working. Dispatch will retry automatically when agents are idle."))
        let view = try XCTUnwrap(controller.window?.contentView)
        let detail = try XCTUnwrap(descendants(view).compactMap { $0 as? NSTextField }.first { $0.stringValue.hasPrefix("Agents are still working.") })
        XCTAssertEqual(detail.maximumNumberOfLines, 0)
        XCTAssertEqual(detail.lineBreakMode, .byWordWrapping)
        controller.showProgress(AppUpdateProgress(.rollback))
        XCTAssertTrue(descendants(view).compactMap { $0 as? NSTextField }.contains { $0.stringValue == "Restoring Dispatch" })
    }
    @MainActor func testErrorsLeadWithUserGuidanceAndKeepDetailsBehindDisclosure() throws {
        _ = NSApplication.shared
        let controller = UpdateProgressWindow()
        defer { controller.close() }
        let view = try XCTUnwrap(controller.window?.contentView)
        let controls = descendants(view)
        func label(_ text: String) -> NSTextField? { controls.compactMap { $0 as? NSTextField }.first { $0.stringValue == text } }
        let internals = "Sparkle has an update installer staged; run launchctl bootout."
        controller.update(.stopped(internals))
        XCTAssertNotNil(label("Update didn’t install"))
        XCTAssertNotNil(label("You can try again later from the Dispatch menu."))
        XCTAssertTrue(try XCTUnwrap(label(internals)).isHidden, "Internals stay out of the main message")
        let toggle = try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { $0.title == "Show Details" })
        XCTAssertFalse(toggle.isHidden)
        toggle.performClick(nil)
        XCTAssertFalse(try XCTUnwrap(label(internals)).isHidden)
        XCTAssertEqual(toggle.title, "Hide Details")
        XCTAssertTrue(try XCTUnwrap(controller.window).styleMask.contains(.closable))
        controller.update(.stopped("Agents are still working. Dispatch will retry automatically when agents are idle."))
        XCTAssertNotNil(label("Update postponed"))
        XCTAssertTrue(toggle.isHidden, "A plain postponement has nothing technical to show")
        var retries = 0
        controller.onAction = { retries += 1 }
        controller.update(.cancelFailed("Withdrawal failed"))
        XCTAssertNotNil(label("Couldn’t postpone the update"))
        try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { $0.title == "Try Again" }).performClick(nil)
        XCTAssertEqual(retries, 1)
        controller.update(.preparing)
        XCTAssertFalse(try XCTUnwrap(controller.window).styleMask.contains(.closable), "The protected handoff stays non-closable")
        XCTAssertTrue(controls.compactMap { $0 as? NSButton }.allSatisfy(\.isHidden))
    }
    #if SPARKLE_UPDATES
    @MainActor func testDisplaySleepVetoAcknowledgesWithoutShowingAnError() {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        let veto = NSError(domain: "DispatchUpdateSleep", code: 1)
        let wrapped = NSError(domain: SUSparkleErrorDomain, code: 1000, userInfo: [NSUnderlyingErrorKey: veto])
        XCTAssertTrue(AppUpdater.isSleepVeto(veto)); XCTAssertTrue(AppUpdater.isSleepVeto(wrapped))
        XCTAssertFalse(AppUpdater.isSleepVeto(NSError(domain: "test", code: 1)))
        let visible = NSApp.windows.filter(\.isVisible).count
        var acknowledged = false
        driver.showUpdaterError(wrapped) { acknowledged = true }
        XCTAssertTrue(acknowledged); XCTAssertNil(driver.progress)
        XCTAssertEqual(NSApp.windows.filter(\.isVisible).count, visible)
    }
    @MainActor func testSnapshotPreparationAcknowledgesWithoutShowingAnError() {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        let visible = NSApp.windows.filter(\.isVisible).count
        var acknowledged = false
        driver.showUpdaterError(NSError(domain: AppUpdater.snapshotPreparingDomain, code: 1)) { acknowledged = true }
        XCTAssertTrue(acknowledged)
        XCTAssertNil(driver.progress)
        XCTAssertEqual(NSApp.windows.filter(\.isVisible).count, visible)
    }
    @MainActor func testWebConfirmedMajorInstallsWithoutAMacPromptEvenWhenBusy() {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        defer { driver.progress?.close(); driver.dismissUpdateInstallation() }
        var activityChecks = 0
        driver.checkActivity = { activityChecks += 1; return true }
        var explicitInstalls = 0
        driver.explicitInstall = { explicitInstalls += 1 }
        driver.remoteCycle = true
        let visible = NSApp.windows.filter(\.isVisible).compactMap(\.contentView).flatMap(descendants)
            .compactMap { $0 as? NSButton }.filter { $0.accessibilityIdentifier() == "SUStatusInstallAndRelaunch" }.count
        var replies: [SPUUserUpdateChoice] = []
        driver.showReady(toInstallAndRelaunch: { replies.append($0) })
        XCTAssertEqual(replies, [.install], "The web confirm answers Sparkle at once")
        XCTAssertEqual(activityChecks, 0, "Busy work is left to the protected handoff, not a Mac prompt")
        XCTAssertEqual(explicitInstalls, 0, "An automatic reply must not reset the retry budget like a click")
        let after = NSApp.windows.filter(\.isVisible).compactMap(\.contentView).flatMap(descendants)
            .compactMap { $0 as? NSButton }.filter { $0.accessibilityIdentifier() == "SUStatusInstallAndRelaunch" }.count
        XCTAssertEqual(after, visible, "No Sparkle install prompt opens")
        driver.beginUpdateCycle()
        XCTAssertFalse(driver.remoteCycle, "Consent for the prompt ends with its cycle")
    }
    @MainActor func testSparkleInstallClickImmediatelyReplacesPromptAndRepliesOnce() throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        defer { driver.progress?.close(); driver.dismissUpdateInstallation() }
        var replies = 0
        var explicitInstalls = 0
        driver.explicitInstall = { explicitInstalls += 1 }
        driver.showReady(toInstallAndRelaunch: { choice in
            XCTAssertEqual(choice, .install)
            XCTAssertEqual(explicitInstalls, 1, "Human intent must be recorded before Sparkle receives the final ready reply")
            // Progress must already be visible when Sparkle receives the reply.
            XCTAssertEqual(driver.progress?.phase, .preparing)
            XCTAssertTrue(driver.progress?.window?.isVisible == true)
            replies += 1
        })
        let button = try XCTUnwrap(NSApp.windows.filter(\.isVisible).compactMap(\.contentView).flatMap(descendants).compactMap { $0 as? NSButton }.first { $0.accessibilityIdentifier() == "SUStatusInstallAndRelaunch" })
        let oldWindow = try XCTUnwrap(button.window)
        try capture(try XCTUnwrap(oldWindow.windowController), name: "before-install")
        button.performClick(nil)
        XCTAssertEqual(replies, 1)
        XCTAssertFalse(oldWindow.isVisible)
        button.performClick(nil)
        XCTAssertEqual(replies, 1)
        XCTAssertEqual(explicitInstalls, 1)
        driver.showInstallingUpdate(withApplicationTerminated: false, retryTerminatingApplication: { XCTFail("Must not retry termination") })
        XCTAssertTrue(driver.progress?.window?.isVisible == true)
        driver.restarting()
        XCTAssertEqual(driver.progress?.phase, .restarting)
        var acknowledged = false
        driver.showUpdaterError(NSError(domain: "UpdateTest", code: 1, userInfo: [NSLocalizedDescriptionKey: "Installer failed"]), acknowledgement: { acknowledged = true })
        XCTAssertTrue(acknowledged)
        XCTAssertEqual(driver.progress?.phase, .stopped("Installer failed"))
        driver.preparing()
        driver.stopped("Preparation failed. Open the Dispatch menu and choose Retry Update Recovery.")
        driver.dismissUpdateInstallation()
        XCTAssertTrue(driver.progress?.window?.isVisible == true, "Ending Sparkle's cycle must retain the failure reason")
        try capture(try XCTUnwrap(driver.progress), name: "failed")
        driver.progress?.close()
        XCTAssertNil(driver.progress, "Dismissing must release the old failure window")
    }
    @MainActor func testPausedFeedbackActivatesAndDoesNotCaptureLaterCycles() throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        defer { driver.progress?.close(); driver.dismissUpdateInstallation() }
        var activations = 0
        driver.activateApp = { activations += 1 }
        driver.installationReply { _ in }(.install)
        XCTAssertTrue(driver.stopped("Preparation failed"))
        XCTAssertEqual(activations, 1)
        XCTAssertFalse(driver.handoffInProgress)
        driver.dismissUpdateInstallation()
        XCTAssertFalse(driver.handleHandoffError("Unrelated feed failure"))
        XCTAssertFalse(driver.stopped("Unrelated recovery failure"))
        XCTAssertEqual(driver.progress?.phase, .stopped("Preparation failed"))
        let originalDelivery = UpdateNotifier.shared.deliver
        defer { UpdateNotifier.shared.deliver = originalDelivery }
        var notices = 0
        UpdateNotifier.shared.deliver = { _, done in notices += 1; done(true) }
        driver.retryExhausted("Retries exhausted. Choose Check for Updates when agents are idle.")
        XCTAssertNil(driver.progress)
        XCTAssertEqual(notices, 1)
        XCTAssertEqual(activations, 1, "Retry exhaustion must not activate the app again")
        XCTAssertFalse(driver.handoffInProgress)
        driver.showUserInitiatedUpdateCheck(cancellation: {})
        XCTAssertNil(driver.progress, "A new check clears the old paused feedback")
        driver.dismissUpdateInstallation()
    }
    @MainActor func testInstallerErrorDuringPreparationKeepsControlsLockedUntilSettled() throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        driver.activateApp = {}
        defer { driver.progress?.close(); driver.dismissUpdateInstallation() }
        driver.installationReply { _ in }(.install)
        driver.preparing()
        var acknowledged = false
        driver.showUpdaterError(NSError(domain: "UpdateTest", code: 1, userInfo: [NSLocalizedDescriptionKey: "Installer timed out"]), acknowledgement: { acknowledged = true })
        XCTAssertTrue(acknowledged)
        driver.dismissUpdateInstallation()
        let progress = try XCTUnwrap(driver.progress)
        XCTAssertEqual(progress.phase, .preparing)
        let controls = descendants(try XCTUnwrap(progress.window?.contentView))
        XCTAssertTrue(controls.compactMap { $0 as? NSButton }.allSatisfy(\.isHidden))
        XCTAssertFalse(try XCTUnwrap(progress.window).styleMask.contains(.closable))
        try capture(progress, name: "installer-error-during-preparation")
        driver.restarting()
        XCTAssertEqual(progress.phase, .stopped("Installer timed out"), "Preparation settling must surface the error rather than claim a restart")
        driver.preparationFinished()
        XCTAssertFalse(driver.handoffInProgress)
        try capture(progress, name: "installer-error-after-preparation")
        // A definitive preparation failure supersedes the earlier installer message.
        driver.preparing()
        XCTAssertTrue(driver.handleHandoffError("Another installer error"))
        driver.stopped("Could not stop the server. Choose Retry Update Recovery.")
        driver.preparationFinished()
        XCTAssertEqual(progress.phase, .stopped("Could not stop the server. Choose Retry Update Recovery."))
    }
    @MainActor private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(2)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition(), "Timed out waiting for UI state")
    }
    @MainActor func testBusyActivityWaitsBeforeOfferingInstallAndDismissCancels() async throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        var active = true
        driver.checkActivity = { active }
        driver.activityPollDelay = { try await Task.sleep(for: .milliseconds(10)) }
        var offers = 0
        var dismissals = 0
        driver.offerWhenIdle(reply: { _ in dismissals += 1 }, offer: { _ in offers += 1 })
        try await waitUntil { driver.progress?.phase == .waitingForAgents }
        XCTAssertEqual(driver.progress?.phase, .waitingForAgents)
        XCTAssertEqual(offers, 0)
        try capture(try XCTUnwrap(driver.progress), name: "waiting-for-agents")
        active = false
        try await waitUntil { offers == 1 }
        XCTAssertEqual(offers, 1)
        XCTAssertEqual(dismissals, 0)
        XCTAssertNil(driver.progress)
        active = true
        driver.offerWhenIdle(reply: { choice in XCTAssertEqual(choice, .dismiss); dismissals += 1 }, offer: { _ in offers += 1 })
        try await waitUntil { driver.progress?.phase == .waitingForAgents }
        let controls = descendants(try XCTUnwrap(driver.progress?.window?.contentView))
        let stopWaiting = try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { !$0.isHidden })
        XCTAssertEqual(stopWaiting.title, "Install Later")
        stopWaiting.performClick(nil)
        active = false
        try await waitUntil { driver.progress == nil && dismissals == 1 }
        XCTAssertEqual(offers, 1)
        XCTAssertEqual(dismissals, 1)
        XCTAssertNil(driver.progress)
    }
    @MainActor func testRealInstallPromptWaitsAndReconfirmsAfterIdle() async throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        defer { driver.dismissUpdateInstallation() }
        var active = true
        driver.checkActivity = { active }
        driver.activityPollDelay = { try await Task.sleep(for: .milliseconds(5)) }
        var replies = 0
        driver.showReady(toInstallAndRelaunch: { _ in replies += 1 })
        func installButton() throws -> NSButton {
            try XCTUnwrap(NSApp.windows.filter(\.isVisible).compactMap(\.contentView).flatMap(descendants).compactMap { $0 as? NSButton }.first { $0.accessibilityIdentifier() == "SUStatusInstallAndRelaunch" })
        }
        let initial = try installButton()
        let oldWindow = try XCTUnwrap(initial.window)
        initial.performClick(nil)
        try await waitUntil { driver.progress?.phase == .waitingForAgents }
        XCTAssertFalse(oldWindow.isVisible)
        let controls = descendants(try XCTUnwrap(driver.progress?.window?.contentView))
        XCTAssertTrue(controls.compactMap { $0 as? NSProgressIndicator }.contains { !$0.isHidden })
        XCTAssertEqual(replies, 0)
        try capture(try XCTUnwrap(driver.progress), name: "install-waiting")
        active = false
        try await waitUntil { driver.progress == nil }
        XCTAssertEqual(replies, 0, "Waiting must not auto-install")
        let confirmation = try installButton()
        try capture(try XCTUnwrap(confirmation.window?.windowController), name: "install-confirm-after-idle")
        confirmation.performClick(nil)
        XCTAssertEqual(replies, 1)
    }
    @MainActor func testFailedCancellationCanCloseWithoutRetryAndDismissSparkle() async throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        driver.checkActivity = { true }
        var attempts = 0
        driver.cancelPendingInstall = { attempts += 1; throw NSError(domain: "Withdrawal", code: 1) }
        var dismissals = 0
        driver.offerWhenIdle(reply: { choice in XCTAssertEqual(choice, .dismiss); dismissals += 1 }, offer: { _ in XCTFail("Busy") })
        try await waitUntil { driver.progress?.phase == .waitingForAgents }
        driver.progress?.close()
        try await waitUntil { if case .cancelFailed = driver.progress?.phase { return true }; return false }
        let controls = descendants(try XCTUnwrap(driver.progress?.window?.contentView))
        XCTAssertTrue(controls.compactMap { $0 as? NSButton }.contains { $0.title == "Try Again" && !$0.isHidden })
        XCTAssertTrue(try XCTUnwrap(driver.progress?.window).styleMask.contains(.closable), "Errors are always dismissible")
        // OK leaves the update pending exactly like closing the window; it never retries.
        try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { $0.title == "OK" && !$0.isHidden }).performClick(nil)
        XCTAssertNil(driver.progress)
        XCTAssertEqual(attempts, 1)
        XCTAssertEqual(dismissals, 1)
    }
    @MainActor func testTransportFailureRetriesAndCancellationWaitsForWithdrawal() async throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        var calls = 0
        driver.checkActivity = {
            calls += 1
            if calls == 1 || calls == 3 { throw URLError(.timedOut) }
            return calls == 2
        }
        driver.activityPollDelay = { try await Task.sleep(for: .milliseconds(5)) }
        var offered = false
        driver.offerWhenIdle(reply: { _ in XCTFail("Should not dismiss") }, offer: { waited in XCTAssertTrue(waited); offered = true })
        try await waitUntil { offered }
        XCTAssertEqual(calls, 4)
        driver.checkActivity = { true }
        var withdrawal: CheckedContinuation<Void, Error>?
        driver.cancelPendingInstall = { try await withCheckedThrowingContinuation { withdrawal = $0 } }
        var replied = false
        driver.offerWhenIdle(reply: { _ in replied = true }, offer: { _ in XCTFail("Cancelled") })
        try await waitUntil { driver.progress?.phase == .waitingForAgents }
        driver.progress?.close()
        try await waitUntil { withdrawal != nil }
        XCTAssertFalse(replied, "Do not dismiss Sparkle until withdrawal is proven")
        withdrawal?.resume()
        try await waitUntil { replied }
        XCTAssertNil(driver.progress)
    }
    @MainActor func testSparkleEndingCycleDoesNotReplyAgain() async throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        driver.checkActivity = { true }
        driver.offerWhenIdle(reply: { _ in XCTFail("Cycle already ended") }, offer: { _ in XCTFail("Cycle ended") })
        try await waitUntil { driver.progress?.phase == .waitingForAgents }
        driver.dismissUpdateInstallation()
        XCTAssertNil(driver.progress)
    }
    @MainActor func testFailedActivityCheckDoesNotOfferInstall() async throws {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        driver.checkActivity = { throw NSError(domain: "ActivityCheck", code: 1) }
        var dismissals = 0
        driver.offerWhenIdle(reply: { _ in dismissals += 1 }, offer: { _ in XCTFail("Cannot offer installation after a failed check") })
        try await waitUntil { if case .stopped = driver.progress?.phase { return true }; return false }
        guard case .stopped = driver.progress?.phase else { return XCTFail("Expected actionable failure feedback") }
        try capture(try XCTUnwrap(driver.progress), name: "activity-check-failed")
        driver.progress?.close()
        try await waitUntil { dismissals == 1 }
        XCTAssertEqual(dismissals, 1)
    }
    @MainActor func testPreparationFailureSurvivesAutomaticOfferAndRemainsDismissible() async throws {
        _ = NSApplication.shared
        let suite = "dispatch-auto-failure-ui-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let gate = UpdatePreparationRetryGate(defaults: defaults)
        let cause = "Cannot read recovery file: /state/agents/unreadable-case4.txt."
        let handoff = UpdateHandoff()
        handoff.begin(UpdateRecovery(wasRunning: true, targetBuild: "2"))
        var message = ""
        do {
            try await handoff.cancelPreparation(reason: cause, withdraw: { true }, release: {}, restore: {
                throw ConfigurationError("The updated server could not start. Your settings and database are preserved. Resolve the problem in server.log, then choose Retry Update Recovery.")
            })
            XCTFail("Expected restart failure")
        } catch { message = error.localizedDescription }
        gate.stopAfterFailure(target: "2", error: ConfigurationError(message))
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        driver.activateApp = {}
        defer { driver.progress?.close() }
        driver.preparing()
        XCTAssertTrue(driver.stopped(message))
        let stoppedWindow = try XCTUnwrap(driver.progress)
        driver.beginUpdateCycle()
        XCTAssertNotNil(gate.stoppedFailure(for: "2"))
        var acknowledged = false
        let stopped = NSError(domain: AppUpdater.preparationStoppedDomain, code: 1)
        driver.showUpdaterError(NSError(domain: "Sparkle", code: 1, userInfo: [NSUnderlyingErrorKey: stopped]), acknowledgement: { acknowledged = true })
        driver.dismissUpdateInstallation()
        XCTAssertTrue(acknowledged)
        XCTAssertTrue(driver.progress === stoppedWindow)
        XCTAssertEqual(driver.progress?.phase, .stopped(message))
        let controls = descendants(try XCTUnwrap(stoppedWindow.window?.contentView))
        try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { $0.title == "Show Details" }).performClick(nil)
        try capture(stoppedWindow, name: "preparation-failed-auto-stopped")
        try XCTUnwrap(controls.compactMap { $0 as? NSButton }.first { $0.title == "OK" && !$0.isHidden }).performClick(nil)
        XCTAssertNil(driver.progress)
        XCTAssertNotNil(gate.failure, "Dismissing the dialog must retain the menu/web failure state")
    }
    @MainActor func testIntentionalWithdrawalErrorDoesNotReplaceBusyReason() {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        driver.activateApp = {}
        driver.preparing()
        driver.expectBusyDeferral("Agents are working")
        var acknowledged = 0
        let error = NSError(domain: "Sparkle", code: 1)
        driver.showUpdaterError(error, acknowledgement: { acknowledged += 1 })
        driver.stopped("Agents are working")
        driver.showUpdaterError(error, acknowledgement: { acknowledged += 1 })
        XCTAssertEqual(acknowledged, 2)
        XCTAssertEqual(driver.progress?.phase, .stopped("Agents are working"))
        driver.progress?.close()
        driver.dismissUpdateInstallation()
    }
    @MainActor func testRepeatedAndReentrantRepliesDoNotRestartInstallation() {
        _ = NSApplication.shared
        let driver = UpdateUserDriver(hostBundle: .main, delegate: nil)
        defer { driver.dismissUpdateInstallation() }
        var reply: ((SPUUserUpdateChoice) -> Void)!
        var calls = 0
        reply = driver.installationReply { _ in calls += 1; reply(.install) }
        reply(.install); reply(.install)
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(driver.progress?.phase, .preparing)
        driver.dismissUpdateInstallation()
        XCTAssertNil(driver.progress)
        let dismiss = driver.installationReply { choice in XCTAssertEqual(choice, .dismiss) }
        dismiss(.dismiss)
        XCTAssertNil(driver.progress, "Dismissing must not start progress")
    }
    #endif
}
