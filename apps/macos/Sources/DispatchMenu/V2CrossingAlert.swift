import AppKit
import DispatchCore

/// The Mac app's one question before Sparkle installs an update onto v2.
@MainActor
enum V2CrossingAlert {
    static func make(target: String) -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Update to Dispatch \(target)?"
        alert.informativeText = V2Crossing.consequences
        let update = alert.addButton(withTitle: "Update to \(target)")
        alert.addButton(withTitle: "Cancel")
        // Return must not install by accident; Escape still cancels.
        update.keyEquivalent = ""
        return alert
    }

    /// True only on an explicit click of the update button.
    static func confirm(target: String) -> Bool {
        NSApp.activate(ignoringOtherApps: true)
        return make(target: target).runModal() == .alertFirstButtonReturn
    }
}
