import AppKit

/// What a permission sheet asks for and why: the observer's Context Awareness, or the
/// actuation role's Computer Use. Only Accessibility and Screen Recording are ever listed.
struct SheetPurpose {
    let title: String, detail: String
    let rows: [(permission: Permission, detail: String)]

    static let contextAwareness = SheetPurpose(
        title: "Enable Context Awareness",
        detail: "Aux needs macOS permissions to read on-screen app content. It never records your keystrokes.",
        rows: Permission.allCases.map { ($0, $0.detail) })
    static let computerUse = SheetPurpose(
        title: "Enable Computer Use",
        detail: "Aux needs macOS permissions to read and control apps, and to show you the window it is working in.",
        rows: [(.accessibility, "Reads and controls apps"), (.screenRecording, "Shows and looks at app windows")])
}

/// One window, one row per permission with an Allow button that turns into Allowed. Allow opens that
/// list in System Settings with the guide docked to its window. Polls once a second; the observer's
/// health reports `permissionSheetVisible`. It closes by itself once everything it lists is allowed.
final class PermissionSheet: NSObject, NSWindowDelegate {
    var onVisibilityChange: (() -> Void)?
    private let purpose: SheetPurpose
    private var window: NSWindow?
    private var rows: [Permission: PermissionRow] = [:]
    private var poll: Timer?
    private lazy var guide = SettingsGuide(onBack: { [weak self] in self?.comeBack() }, onAdded: { [weak self] in self?.added($0) })

    init(_ purpose: SheetPurpose = .contextAwareness) { self.purpose = purpose }

    var isVisible: Bool { window?.isVisible ?? false }

    /// Shows the sheet unless every permission the policy needs is already granted.
    func show(screenTextWanted: Bool) {
        show(needed: screenTextWanted ? [.accessibility, .screenRecording] : [.accessibility])
    }

    /// Shows the sheet unless every permission in `needed` is already granted.
    func show(needed: [Permission] = Permission.allCases) {
        guard needed.contains(where: { !$0.granted }) || isVisible else { return }
        let window = self.window ?? build()
        refresh()
        if !window.isVisible { window.center() }
        bringForward(window)
        poll?.invalidate()
        poll = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
        onVisibilityChange?()
    }

    func build() -> NSWindow {
        let window = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 440, height: 380),
                             styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        // The heading is the window's name; the title bar itself shows only the close button.
        window.title = purpose.title
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.standardWindowButton(.miniaturizeButton)?.isHidden = true
        window.standardWindowButton(.zoomButton)?.isHidden = true
        window.isReleasedWhenClosed = false
        // A panel hides while its app is not the active one, which this helper rarely is.
        window.hidesOnDeactivate = false
        // Where the user is, a full-screen app's Space included: the agent may be working for them there.
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.delegate = self

        let icon = NSImageView(image: NSApp.applicationIconImage)
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: 64).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 64).isActive = true
        let heading = NSTextField(labelWithString: purpose.title)
        heading.font = .systemFont(ofSize: 20, weight: .semibold)
        let detail = NSTextField(wrappingLabelWithString: purpose.detail)
        detail.font = .systemFont(ofSize: 13)
        detail.textColor = .secondaryLabelColor
        detail.alignment = .center
        detail.preferredMaxLayoutWidth = 340

        let stack = NSStackView(views: [icon, heading, detail])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 8
        stack.setCustomSpacing(14, after: icon)
        stack.setCustomSpacing(22, after: detail)
        for (permission, detail) in purpose.rows {
            let row = PermissionRow(permission, detail: detail) { [weak self] in self?.allow(permission) }
            rows[permission] = row
            stack.addArrangedSubview(row)
            row.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -48).isActive = true
        }
        stack.edgeInsets = NSEdgeInsets(top: 40, left: 24, bottom: 24, right: 24)
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.widthAnchor.constraint(equalToConstant: 440).isActive = true
        window.contentView = stack
        window.setContentSize(stack.fittingSize)
        self.window = window
        return window
    }

    private func allow(_ permission: Permission) {
        permission.request()
        NSWorkspace.shared.open(permission.settingsURL)
        guide.show(for: permission)
    }

    /// The guide's back button: the sheet again, in front of System Settings.
    private func comeBack() {
        guide.close()
        if let window { bringForward(window) }
    }

    /// The helper was dropped into `permission`'s list: the guide has done its part and goes, whether
    /// or not macOS lets this run see the grant yet; the row says Added instead of asking again.
    private func added(_ permission: Permission) {
        Permission.addedThisRun.insert(permission)
        guide.close()
        refresh()
    }

    /// In front of everything, whether or not macOS lets the helper become the active app: it runs in
    /// the background for the daemon, and the system only activates an app the user turned to.
    private func bringForward(_ window: NSWindow) {
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        window.orderFrontRegardless()
    }

    private func refresh() {
        for (permission, row) in rows { row.state = permission.granted ? .allowed : permission.settled ? .added : .needed }
        // Allowed with the guide up: the guide says so for a moment, then the sheet is back with its row at Allowed.
        if let shown = guide.permission {
            if shown.granted {
                guide.succeed { [weak self] in
                    self?.comeBack()
                    self?.refresh()
                }
            } else if shown.settled { comeBack() }
        }
        // Nothing left to allow: the sheet has done its work, once the guide has said its part.
        if isVisible, guide.permission == nil, rows.keys.allSatisfy(\.settled) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self, self.rows.keys.allSatisfy(\.settled) else { return }
                self.close()
            }
        }
    }

    @objc func close() { window?.close() }

    func windowWillClose(_ notification: Notification) {
        poll?.invalidate()
        poll = nil
        guide.close()
        DispatchQueue.main.async { self.onVisibilityChange?() }
    }
}

/// A card: icon, title, what it is for, and an Allow button that turns into Allowed.
private final class PermissionRow: NSStackView {
    private let button: NSButton
    private let action: () -> Void

    /// Allow, until it is allowed; Added once the helper is in the list and macOS has yet to show it here.
    enum State { case needed, added, allowed }
    var state = State.needed {
        didSet {
            button.title = switch state { case .needed: "Allow"; case .added: "Added"; case .allowed: "Allowed" }
            button.isEnabled = state == .needed
        }
    }

    init(_ permission: Permission, detail: String, action: @escaping () -> Void) {
        self.action = action
        button = FilledButton(title: "Allow", target: nil, action: nil)
        super.init(frame: .zero)
        button.target = self
        button.action = #selector(pressed)
        button.setContentHuggingPriority(.required, for: .horizontal)
        let symbol = NSImageView(image: NSImage(systemSymbolName: permission.symbol, accessibilityDescription: nil) ?? NSImage())
        symbol.symbolConfiguration = .init(pointSize: 22, weight: .regular)
        symbol.contentTintColor = .secondaryLabelColor
        symbol.widthAnchor.constraint(equalToConstant: 32).isActive = true
        let title = NSTextField(labelWithString: permission.title)
        title.font = .systemFont(ofSize: 13, weight: .medium)
        title.lineBreakMode = .byTruncatingTail
        let about = NSTextField(labelWithString: detail)
        about.font = .systemFont(ofSize: 12)
        about.textColor = .secondaryLabelColor
        about.lineBreakMode = .byTruncatingTail
        let text = NSStackView(views: [title, about])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 2
        text.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        setViews([symbol, text, spacer, button], in: .leading)
        orientation = .horizontal
        alignment = .centerY
        spacing = 12
        edgeInsets = NSEdgeInsets(top: 14, left: 14, bottom: 14, right: 14)
        wantsLayer = true
        layer?.cornerRadius = 12
        layer?.cornerCurve = .continuous
    }

    required init?(coder: NSCoder) { nil }

    // A layer's color doesn't follow the appearance by itself.
    override func updateLayer() { layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.05).cgColor }
    override var wantsUpdateLayer: Bool { true }

    @objc private func pressed() { action() }
}

/// Allow, filled with the accent color; Allowed, once it is, quiet and off. A system button only shows
/// its accent in the key window, and the helper's sheet is often not that: it opens from the background.
private final class FilledButton: NSButton {
    override init(frame: NSRect) {
        super.init(frame: frame)
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.cornerCurve = .continuous
        font = .systemFont(ofSize: 13, weight: .medium)
    }

    required init?(coder: NSCoder) { nil }

    // Wide enough for Allow, Added and Allowed alike: a row's button keeps its size and its left edge as it changes.
    override var intrinsicContentSize: NSSize { NSSize(width: max(80, super.intrinsicContentSize.width + 24), height: 30) }
    override var title: String { didSet { restyle() } }
    override var isEnabled: Bool { didSet { restyle() } }
    override var isHighlighted: Bool { didSet { needsDisplay = true } }
    override var wantsUpdateLayer: Bool { true }

    private func restyle() {
        attributedTitle = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: isEnabled ? NSColor.white : NSColor.secondaryLabelColor])
        invalidateIntrinsicContentSize()
        needsDisplay = true
    }

    override func updateLayer() {
        let fill: NSColor = !isEnabled ? .labelColor.withAlphaComponent(0.08)
            : isHighlighted ? (NSColor.controlAccentColor.blended(withFraction: 0.18, of: .black) ?? .controlAccentColor) : .controlAccentColor
        layer?.backgroundColor = fill.cgColor
    }
}

/// Beside the System Settings window while a permission is being allowed: which list this is about
/// and which switch in it, and, for a list that takes the helper itself (`Permission.takesHelper`), the
/// helper as a row to drag into it (the helper is nested in Aux.app, so the list's own + button can't
/// reach it). It sits just under the window, under the pane it points up at; docked inside the window
/// it lay over the list's last rows and its + and − buttons. The back button returns to the sheet. It
/// follows the Settings window as it moves, shows only while System Settings is the app in front (it
/// floats, so left up it sat over whatever the person went back to), has its own close button, goes
/// once the helper has been dropped in the list, and says so for a moment when the permission is allowed.
final class SettingsGuide: NSObject {
    private(set) var permission: Permission?
    private let onBack: () -> Void
    private let onAdded: (Permission) -> Void
    private var panel: NSPanel?
    private var face: GuideView?
    private var follow: Timer?
    private var stage = Stage.out
    private var dock = Dock.below
    /// Counts the fades, so one that was overtaken leaves the panel to the one that overtook it.
    private var fades = 0
    /// The Settings window as last seen, and when it last moved: while it moves the guide keeps up with it.
    private var settings = CGRect.null, movedAt = Date.distantPast
    /// The moment on "… is on" before the guide goes.
    private var parting: DispatchWorkItem?

    /// Where the guide is against the Settings window.
    enum Dock { case below, above, inside }
    private enum Stage { case out, arriving, up, leaving }

    static let name = "Aux Computer Use"
    /// Between the guide and the Settings window's edge, and the least it keeps from the screen's.
    static let gap: CGFloat = 8
    /// Between the guide and the pane's edges; the lists in a pane are set in about as far.
    private static let margin: CGFloat = 16
    /// System Settings keeps its list of panes on the left; the guide sits under the pane itself.
    private static let sidebar: CGFloat = 216
    /// How long the guide takes to fade and slide in or out, and how far it slides.
    static let fade = 0.18
    private static let slide: CGFloat = 8

    private static let settingsBundle = "com.apple.systempreferences"

    init(onBack: @escaping () -> Void = {}, onAdded: @escaping (Permission) -> Void = { _ in }) {
        self.onBack = onBack
        self.onAdded = onAdded
    }

    func show(for permission: Permission) {
        self.permission = permission
        parting?.cancel()
        parting = nil
        let panel = self.panel ?? build()
        face?.show(.instruction(permission))
        track(panel)
    }

    func close() {
        follow?.invalidate()
        follow = nil
        parting?.cancel()
        parting = nil
        permission = nil
        if let panel { leave(panel) }
    }

    /// The permission was allowed while the guide was up: a checkmark and "Screen Recording is on" for a
    /// moment, then the guide goes and `done` runs. Out of sight (another app is in front) it has nobody
    /// to tell and goes at once. Called again during the moment, as a poll does, it changes nothing.
    func succeed(then done: @escaping () -> Void) {
        guard let permission, parting == nil else { return }
        guard let panel, stage == .arriving || stage == .up else {
            close()
            return done()
        }
        face?.show(.success(permission), fading: Self.moves)
        NSAccessibility.post(element: panel, notification: .announcementRequested, userInfo: [
            .announcement: GuideView.confirmation(for: permission).string, .priority: NSAccessibilityPriorityLevel.high.rawValue])
        let parting = DispatchWorkItem { [weak self] in
            self?.close()
            done()
        }
        self.parting = parting
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: parting)
    }

    /// "Drag Aux Computer Use into the Accessibility list, or turn it on there", or, where macOS adds the
    /// switch itself, "Turn on Aux in the Screen Recording list": the two names in the label color.
    static func instruction(for permission: Permission) -> NSAttributedString {
        let quiet: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: NSColor.secondaryLabelColor]
        let strong: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.labelColor]
        let words: [(String, Bool)] = permission.takesHelper
            ? [("Drag ", false), (permission.listName, true), (" into the ", false), (permission.title, true), (" list, or turn it on there", false)]
            : [("Turn on ", false), (permission.listName, true), (" in the ", false), (permission.title, true), (" list", false)]
        let text = NSMutableAttributedString()
        for (word, named) in words { text.append(NSAttributedString(string: word, attributes: named ? strong : quiet)) }
        return text
    }

    func build() -> NSPanel {
        let face = GuideView(onBack: { [weak self] in self?.onBack() }, onClose: { [weak self] in self?.close() }, onDropped: { [weak self] in
            guard let self, let permission = self.permission else { return }
            self.onAdded(permission)
        })
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 480, height: GuideView.height(words: 0, helper: false)),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .floating
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        // The guide fades itself in and out, and macOS adds no window animation of its own to that.
        panel.animationBehavior = .none
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        panel.setAccessibilityTitle("\(Self.name): allow in System Settings")
        panel.contentView = face
        self.panel = panel
        self.face = face
        return panel
    }

    // MARK: Where it goes

    /// Window list bounds are top-left based on the primary screen, whichever screen the window is on;
    /// AppKit frames are bottom-left based on it. `primaryTop` is the primary screen's height.
    static func appKit(_ rect: CGRect, primaryTop: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: primaryTop - rect.maxY, width: rect.width, height: rect.height)
    }

    /// The screen a window is on: the one that holds most of it. None when it is on none.
    static func screen(holding window: CGRect, among screens: [CGRect]) -> Int? {
        let shared = screens.map { screen -> CGFloat in
            let overlap = screen.intersection(window)
            return overlap.isNull ? 0 : overlap.width * overlap.height
        }
        return shared.indices.max { shared[$0] < shared[$1] }.flatMap { shared[$0] > 0 ? $0 : nil }
    }

    /// The pane's part of a Settings window, left to right: beside the sidebar, or the whole window
    /// when it is too narrow to have room beside one.
    static func pane(of settings: CGRect) -> (minX: CGFloat, width: CGFloat) {
        let inset = settings.width - sidebar - 2 * margin >= 340 ? sidebar : 0
        return (settings.minX + inset, settings.width - inset)
    }

    /// How wide the guide is: as wide as its words on one line (`natural`) where the pane has the room,
    /// and the pane's width less its margins where it has not, so the words wrap. Never under 280 pt,
    /// which a narrow window takes, and never wider than the screen.
    static func width(natural: CGFloat, settings: CGRect, visible: CGRect) -> CGFloat {
        min(max(min(natural, pane(of: settings).width - 2 * margin), 280), visible.width - 2 * gap)
    }

    /// Where a guide of `size` goes for the Settings window at `settings` on the screen whose visible
    /// frame is `visible` (AppKit coordinates), centred on the pane. Just under the window, where its
    /// arrow points up at the pane's list and it covers none of it. With no room there (the window
    /// reaches the bottom of the screen), just above the window, pointing down. With room in neither,
    /// along the bottom of the pane, inside the window. Always wholly on the screen.
    static func placement(_ size: CGSize, settings: CGRect, visible: CGRect) -> (frame: CGRect, dock: Dock) {
        let pane = pane(of: settings)
        let x = min(max(pane.minX + (pane.width - size.width) / 2, visible.minX + gap), visible.maxX - gap - size.width).rounded()
        let lowest = visible.minY + gap, highest = visible.maxY - gap - size.height
        let at = { (y: CGFloat) in CGRect(x: x, y: y, width: size.width, height: size.height) }
        let below = settings.minY - gap - size.height, above = settings.maxY + gap
        if below >= lowest, below <= highest { return (at(below), .below) }
        if above >= lowest, above <= highest { return (at(above), .above) }
        return (at(min(max(settings.minY + margin, lowest), highest)), .inside)
    }

    /// How soon to look at the Settings window again: every frame while it moves, so the guide keeps up
    /// with a drag (looked at four times a second, it trailed the window), and ten times a second while it rests.
    static func followInterval(sinceMoved: TimeInterval) -> TimeInterval { sinceMoved < 0.5 ? 1.0 / 60 : 0.1 }

    /// Keeps the panel by the Settings window: System Settings takes a moment to open it, and the person may move it.
    private func track(_ panel: NSPanel) {
        follow?.invalidate()
        position(panel)
        let timer = Timer(timeInterval: Self.followInterval(sinceMoved: Date().timeIntervalSince(movedAt)), repeats: false) { [weak self] _ in
            guard let self, let panel = self.panel, self.permission != nil else { return }
            self.track(panel)
        }
        // Every run loop mode: it keeps following while one of its own buttons is held down.
        RunLoop.main.add(timer, forMode: .common)
        follow = timer
    }

    /// By the System Settings window while there is one and System Settings is in front, out of sight
    /// otherwise. While System Settings has a dialog of its own over that spot (macOS asking for the
    /// password to flip the switch), the guide steps aside: it floats above other apps' windows, and it
    /// covered the password field.
    private func position(_ panel: NSPanel) {
        // The guide belongs to System Settings: with any other app in front it is out of the way, and
        // it is back when the person returns there. A drag from it keeps Settings in front.
        let screens = NSScreen.screens
        guard let face, let primary = screens.first, Self.belongsInFront(NSWorkspace.shared.frontmostApplication?.bundleIdentifier) else { return leave(panel) }
        let windows = settingsFrames()
        guard let main = Self.mainWindow(of: windows) else { return leave(panel) }
        if main != settings { (settings, movedAt) = (main, Date()) }
        let appKit = { Self.appKit($0, primaryTop: primary.frame.maxY) }
        guard let screen = Self.screen(holding: appKit(main), among: screens.map(\.frame)) else { return leave(panel) }
        let visible = screens[screen].visibleFrame, width = Self.width(natural: face.naturalWidth, settings: appKit(main), visible: visible)
        let place = Self.placement(CGSize(width: width, height: face.height(at: width)), settings: appKit(main), visible: visible)
        guard !Self.covered(place.frame, by: windows.filter { $0 != main }.map(appKit)) else { return leave(panel) }
        dock = place.dock
        face.pointsDown = dock == .above
        arrive(panel, at: place.frame)
    }

    // MARK: In and out

    /// Whether the guide may fade and slide: not for someone who asked macOS to reduce motion.
    private static var moves: Bool { !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    /// The slide starts and ends on the side away from the Settings window.
    private var away: CGFloat { dock == .above ? Self.slide : -Self.slide }

    /// The panel at `frame`: faded and slid in when it was out, and moved there at once when it is up.
    /// It moves to follow the Settings window, and an animated move trails a window being dragged.
    private func arrive(_ panel: NSPanel, at frame: CGRect) {
        switch stage {
        case .arriving: return
        case .up:
            guard panel.frame != frame else { return }
            let resized = panel.frame.size != frame.size
            panel.setFrame(frame, display: true)
            if resized { panel.invalidateShadow() }
            return
        case .out, .leaving: break
        }
        fades += 1
        guard Self.moves else {
            panel.alphaValue = 1
            panel.setFrame(frame, display: true)
            panel.orderFrontRegardless()
            stage = .up
            return
        }
        if stage == .out {
            panel.alphaValue = 0
            panel.setFrame(frame.offsetBy(dx: 0, dy: away), display: true)
            panel.orderFrontRegardless()
        }
        stage = .arriving
        let fade = fades
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = Self.fade
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().alphaValue = 1
            panel.animator().setFrame(frame, display: true)
        }, completionHandler: { [weak self] in
            guard let self, self.fades == fade else { return }
            self.stage = .up
        })
    }

    /// Faded and slid out, then off the screen.
    private func leave(_ panel: NSPanel) {
        guard stage == .arriving || stage == .up else { return }
        fades += 1
        guard Self.moves else {
            panel.orderOut(nil)
            stage = .out
            return
        }
        stage = .leaving
        let fade = fades, gone = panel.frame.offsetBy(dx: 0, dy: away)
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = Self.fade
            context.timingFunction = CAMediaTimingFunction(name: .easeIn)
            panel.animator().alphaValue = 0
            panel.animator().setFrame(gone, display: true)
        }, completionHandler: { [weak self] in
            guard let self, self.fades == fade else { return }
            panel.orderOut(nil)
            self.stage = .out
        })
    }

    /// Whether the guide shows with `frontmost` as the app in front: System Settings only (or the helper
    /// itself, should macOS ever make it active).
    static func belongsInFront(_ frontmost: String?) -> Bool {
        frontmost == settingsBundle || (frontmost != nil && frontmost == Bundle.main.bundleIdentifier)
    }

    /// System Settings' window is the largest of its windows; a dialog it shows is a smaller one.
    static func mainWindow(of windows: [CGRect]) -> CGRect? {
        windows.max { $0.width * $0.height < $1.width * $1.height }
    }

    /// Whether one of System Settings' other windows (a dialog) lies over where the guide goes.
    static func covered(_ guide: CGRect, by others: [CGRect]) -> Bool {
        others.contains { $0.intersects(guide) }
    }

    /// Every ordinary window System Settings has on screen (top-left based bounds).
    private func settingsFrames() -> [CGRect] {
        guard let pid = NSRunningApplication.runningApplications(withBundleIdentifier: Self.settingsBundle).first?.processIdentifier,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON] else { return [] }
        return windows.compactMap { window in
            guard (window[kCGWindowOwnerPID as String] as? Int32) == pid, (window[kCGWindowLayer as String] as? Int) == 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary, let rect = CGRect(dictionaryRepresentation: bounds), rect.height > 200 else { return nil }
            return rect
        }
    }
}

/// The guide's face: one row (back, an arrow at the list, the instruction, close) with everything on
/// one centre line, the helper to drag under it where the list takes one, and "… is on" in their place
/// once the permission is allowed. On an 8 pt grid: 8 around and between, 28 pt buttons, a 40 pt row to
/// drag. A list that takes no helper gets the one row and nothing under it.
final class GuideView: NSVisualEffectView {
    enum Content: Equatable { case instruction(Permission), success(Permission) }

    static let pad: CGFloat = 8, button: CGFloat = 28, symbol: CGFloat = 16, row: CGFloat = 40
    /// The first row without its words: the two buttons, the arrow, and the room around and between.
    static let chrome = 5 * pad + 2 * button + symbol

    private(set) var content: Content?
    /// Under the Settings window the list is above the guide; above the window, below it.
    var pointsDown = false { didSet { if pointsDown != oldValue { aim() } } }
    /// As wide as the first row with its words on one line.
    private(set) var naturalWidth: CGFloat = 0
    private let onBack: () -> Void, onClose: () -> Void
    private let arrow = NSImageView(), label = NSTextField(wrappingLabelWithString: ""), said = NSTextField(labelWithString: "")
    private let helper: DraggableApplicationView
    private let steps = NSStackView(), done = NSStackView(), both = NSView()

    init(onBack: @escaping () -> Void = {}, onClose: @escaping () -> Void = {}, onDropped: @escaping () -> Void = {}) {
        self.onBack = onBack
        self.onClose = onClose
        helper = DraggableApplicationView(onDropped: onDropped)
        super.init(frame: .zero)
        material = .popover
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        layer?.cornerRadius = 2 * Self.pad
        layer?.cornerCurve = .continuous
        layer?.masksToBounds = true

        arrow.symbolConfiguration = .init(pointSize: 13, weight: .semibold)
        arrow.contentTintColor = .controlAccentColor
        // The words say where; the arrow only repeats it.
        arrow.setAccessibilityElement(false)
        aim()
        label.isSelectable = false
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let back = DiscButton(symbol: "chevron.left", label: "Back", target: self, action: #selector(goBack))
        let close = DiscButton(symbol: "xmark", label: "Close", target: self, action: #selector(dismiss))
        let heading = NSStackView(views: [back, arrow, label, close])
        heading.spacing = Self.pad
        heading.alignment = .centerY
        // The words take what room there is, so Close is always at the row's end.
        heading.distribution = .fill
        label.setContentHuggingPriority(.init(1), for: .horizontal)
        steps.setViews([heading, helper], in: .top)
        steps.orientation = .vertical
        steps.alignment = .leading
        steps.spacing = Self.pad

        let check = NSImageView(image: NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: nil) ?? NSImage())
        check.symbolConfiguration = .init(pointSize: 15, weight: .medium)
        check.contentTintColor = .systemGreen
        check.setAccessibilityElement(false)
        said.lineBreakMode = .byTruncatingTail
        said.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        done.setViews([check, said], in: .leading)
        done.spacing = Self.pad
        done.alignment = .centerY
        done.setHuggingPriority(.defaultHigh, for: .horizontal)
        done.isHidden = true

        both.wantsLayer = true
        for (view, parent) in [(both, self), (steps, both), (done, both)] as [(NSView, NSView)] {
            view.translatesAutoresizingMaskIntoConstraints = false
            parent.addSubview(view)
        }
        NSLayoutConstraint.activate([
            both.leadingAnchor.constraint(equalTo: leadingAnchor), both.trailingAnchor.constraint(equalTo: trailingAnchor),
            both.topAnchor.constraint(equalTo: topAnchor), both.bottomAnchor.constraint(equalTo: bottomAnchor),
            steps.leadingAnchor.constraint(equalTo: both.leadingAnchor, constant: Self.pad), steps.trailingAnchor.constraint(equalTo: both.trailingAnchor, constant: -Self.pad),
            steps.topAnchor.constraint(equalTo: both.topAnchor, constant: Self.pad), steps.bottomAnchor.constraint(equalTo: both.bottomAnchor, constant: -Self.pad),
            heading.widthAnchor.constraint(equalTo: steps.widthAnchor), helper.widthAnchor.constraint(equalTo: steps.widthAnchor),
            helper.heightAnchor.constraint(equalToConstant: Self.row), arrow.widthAnchor.constraint(equalToConstant: Self.symbol),
            done.centerXAnchor.constraint(equalTo: both.centerXAnchor), done.centerYAnchor.constraint(equalTo: both.centerYAnchor),
            done.leadingAnchor.constraint(greaterThanOrEqualTo: both.leadingAnchor, constant: 2 * Self.pad),
        ])
    }

    required init?(coder: NSCoder) { nil }

    /// The instruction for a permission, or that it is on. `fading` crosses from one to the other.
    func show(_ content: Content, fading: Bool = false) {
        guard content != self.content else { return }
        self.content = content
        if fading {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = SettingsGuide.fade
            both.layer?.add(fade, forKey: nil)
        }
        switch content {
        case .instruction(let permission):
            label.attributedStringValue = SettingsGuide.instruction(for: permission)
            helper.isHidden = !permission.takesHelper
            naturalWidth = Self.chrome + ceil(label.attributedStringValue.size().width)
        case .success(let permission):
            said.attributedStringValue = Self.confirmation(for: permission)
        }
        let succeeded = if case .success = content { true } else { false }
        steps.isHidden = succeeded
        done.isHidden = !succeeded
    }

    /// "Screen Recording is on": what the guide says once the permission is allowed.
    static func confirmation(for permission: Permission) -> NSAttributedString {
        let text = NSMutableAttributedString(string: permission.title, attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.labelColor])
        text.append(NSAttributedString(string: " is on", attributes: [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: NSColor.labelColor]))
        return text
    }

    private func aim() { arrow.image = NSImage(systemSymbolName: pointsDown ? "arrow.down" : "arrow.up", accessibilityDescription: nil) }

    /// As tall as its rows are at `width`. "… is on" keeps the instruction's size: the guide changes
    /// what it says and stays where it is.
    func height(at width: CGFloat) -> CGFloat {
        if label.preferredMaxLayoutWidth != width - Self.chrome { label.preferredMaxLayoutWidth = width - Self.chrome }
        return Self.height(words: label.intrinsicContentSize.height, helper: !helper.isHidden)
    }

    /// The first row is as tall as its buttons, or as its words when they wrap; the row to drag goes under it.
    static func height(words: CGFloat, helper: Bool) -> CGFloat {
        pad + max(button, words) + (helper ? pad + row : 0) + pad
    }

    @objc private func goBack() { onBack() }
    /// The close button: the guide goes and stays gone; the list in System Settings is still there.
    @objc private func dismiss() { onClose() }
}

/// Back and Close: the same disc at either end of the row, quiet until pressed.
private final class DiscButton: NSButton {
    init(symbol: String, label: String, target: AnyObject, action: Selector) {
        super.init(frame: .zero)
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
        symbolConfiguration = .init(pointSize: 11, weight: .semibold)
        contentTintColor = .secondaryLabelColor
        imagePosition = .imageOnly
        isBordered = false
        toolTip = label
        setAccessibilityLabel(label)
        wantsLayer = true
        layer?.cornerRadius = GuideView.button / 2
        self.target = target
        self.action = action
        widthAnchor.constraint(equalToConstant: GuideView.button).isActive = true
        heightAnchor.constraint(equalToConstant: GuideView.button).isActive = true
    }

    required init?(coder: NSCoder) { nil }

    // A button lays out by its image's alignment rect, which made Back and Close two sizes, neither of them the disc's.
    override var alignmentRectInsets: NSEdgeInsets { NSEdgeInsetsZero }
    override var isHighlighted: Bool { didSet { needsDisplay = true } }
    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() { layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(isHighlighted ? 0.16 : 0.08).cgColor }
}

/// The helper as a row to drag: its icon, its file name and a grip. The drag carries the app
/// bundle's file URL, which a Privacy & Security list takes like a file from the Finder.
private final class DraggableApplicationView: NSView, NSDraggingSource {
    private let image = NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
    private let onDropped: () -> Void

    init(onDropped: @escaping () -> Void) {
        self.onDropped = onDropped
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = GuideView.pad
        layer?.cornerCurve = .continuous
        let icon = NSImageView(image: image)
        icon.widthAnchor.constraint(equalToConstant: 24).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 24).isActive = true
        let name = NSTextField(labelWithString: Bundle.main.bundleURL.lastPathComponent)
        name.font = .systemFont(ofSize: 13)
        name.lineBreakMode = .byTruncatingMiddle
        name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let grip = NSImageView(image: NSImage(systemSymbolName: "line.3.horizontal", accessibilityDescription: nil) ?? NSImage())
        grip.contentTintColor = .tertiaryLabelColor
        let stack = NSStackView(views: [icon, name, spacer, grip])
        stack.spacing = GuideView.pad
        stack.edgeInsets = NSEdgeInsets(top: 0, left: GuideView.pad, bottom: 0, right: 12)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor), stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor), stack.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel("\(SettingsGuide.name), drag into the list")
    }

    required init?(coder: NSCoder) { nil }

    override func updateLayer() { layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.07).cgColor }
    override var wantsUpdateLayer: Bool { true }
    // The row is the thing to drag, wherever in it the pointer goes down.
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }

    override func mouseDown(with event: NSEvent) {
        let item = NSDraggingItem(pasteboardWriter: Bundle.main.bundleURL as NSURL)
        item.setDraggingFrame(NSRect(x: GuideView.pad, y: (bounds.height - 24) / 2, width: 24, height: 24), contents: image)
        beginDraggingSession(with: [item], event: event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }

    /// Dropped somewhere that took it (the list): the drag did what it was for.
    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        if !operation.isEmpty { onDropped() }
    }
}
