import AppKit

struct WorkingSessions {
    struct Activity: Equatable { let scope: String, app: String, requestId: String }
    private var activities: [Activity] = []
    var displayed: Activity? { activities.last }

    mutating func show(_ activity: Activity) {
        release(scope: activity.scope)
        activities.append(activity)
    }

    mutating func release(scope: String) { activities.removeAll { $0.scope == scope } }
    mutating func clear() { activities.removeAll() }
}

/// "Aux is working in <app> · Stop" in the menu bar while the actuation role works in an app. It
/// appears with the first snapshot or action in an app and goes when the daemon releases the role
/// (the agent stopped working) or the user chooses Stop. Stop only reports `stop-requested`; the
/// daemon stops the chat's turn, which cancels anything not yet dispatched.
final class WorkingStatus: NSObject {
    static let shared = WorkingStatus()
    private var item: NSStatusItem?
    private var sessions = WorkingSessions()
    private var cursorScope: String?

    func show(app: String, requestId: String, scope: String) {
        let before = sessions.displayed
        sessions.show(.init(scope: scope, app: app, requestId: requestId))
        refresh(previous: before)
    }

    func showCursor(window: CGWindowID, scope: String) throws {
        try GhostCursor.shared.show(window: window)
        cursorScope = scope
    }

    func release(scope: String) {
        let before = sessions.displayed
        sessions.release(scope: scope)
        if cursorScope == scope { GhostCursor.shared.hide(); cursorScope = nil }
        refresh(previous: before)
    }

    func hide() {
        let before = sessions.displayed
        sessions.clear()
        GhostCursor.shared.hide()
        cursorScope = nil
        refresh(previous: before)
    }

    private func refresh(previous: WorkingSessions.Activity?) {
        guard let activity = sessions.displayed else {
            if let item { NSStatusBar.system.removeStatusItem(item) }
            item = nil
            return
        }
        if activity != previous { Output.send("working", ["id": activity.requestId, "sessionScope": activity.scope]) }
        let app = activity.app
        if app == previous?.app { return }
        let item = self.item ?? build()
        item.button?.toolTip = "Aux is working in \(app)"
        item.button?.setAccessibilityLabel("Aux is working in \(app)")
        item.menu = menu(app: app)
    }

    private func build() -> NSStatusItem {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let image = Bundle.main.image(forResource: "MenuBarIcon") ?? NSImage(systemSymbolName: "cursorarrow.motionlines", accessibilityDescription: nil)
        image?.isTemplate = true
        item.button?.image = image
        self.item = item
        return item
    }

    private func menu(app: String) -> NSMenu {
        let menu = NSMenu(title: "Aux is working in \(app)")
        let title = NSMenuItem(title: "Aux is working in \(app)", action: nil, keyEquivalent: "")
        title.isEnabled = false
        menu.addItem(title)
        menu.addItem(.separator())
        let stop = NSMenuItem(title: "Stop", action: #selector(stop), keyEquivalent: ".")
        stop.keyEquivalentModifierMask = .command
        stop.target = self
        menu.addItem(stop)
        return menu
    }

    @objc private func stop() {
        guard let activity = sessions.displayed else { return }
        Output.send("stop-requested", ["app": activity.app, "id": activity.requestId])
        release(scope: activity.scope)
    }
}
