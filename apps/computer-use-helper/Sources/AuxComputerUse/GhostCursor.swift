import AppKit
import QuartzCore

/// A click-through visual indicator tracks work in another application's window.
///
/// - A borderless, non-activating, click-through panel exactly over the target window, ordered just
///   above it at the window's own level. It never floats over other apps: a window covering the
///   target covers the cursor too, and it hides while the target is off screen.
/// - It is attached to the target window: an Accessibility observer on that window re-places it the
///   moment the window moves, resizes, minimizes or closes, and a display change (size, arrangement,
///   scale) re-places it too, so it stays on its window wherever the window or the screen goes. A
///   short poll covers what neither reports (window order, Spaces).
/// - It never becomes key or main, never activates the helper and never receives an event.
///   `orderFrontRegardless` is never used because it would raise the panel above unrelated windows.
/// - The translucent inner Aux arrow glides between points, rendered by Core Animation at the
///   display's refresh rate. A move that arrives mid-glide starts from where the cursor is drawn,
///   so it never jumps. It sways when stationary and briefly brightens on a press.
/// - Only the inner cursor is drawn.
/// - macOS marks the window Aux streams with its own sharing pill over the window's buttons
///   (WindowStream); Aux draws none. The cursor first appears from where that pill is.
final class GhostCursor {
    static let shared = GhostCursor()

    /// The side of the mark's whole 1024 viewBox in points; the arrow itself spans about a quarter of it (17 pt).
    static let markSide: CGFloat = 64
    /// The inner arrow at the cursor's size, with its apex (the hotspot) at the origin.
    static let markPath: CGPath = {
        let size = markSide / AuxCursorMark.viewBox.width
        // Preserve the entire 1024 viewBox around the apex.
        var transform = CGAffineTransform(a: size, b: 0, c: 0, d: size, tx: -511.36 * size, ty: -495.744 * size)
        return AuxCursorMark.path.copy(using: &transform)!
    }()

    private final class Panel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
        // The frame always mirrors the target window, even where it hangs off a screen edge.
        override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
    }

    private final class Canvas: NSView {
        override var isFlipped: Bool { true }
    }

    private var panel: Panel?
    private let pointer = CALayer(), mark = CAShapeLayer()
    private var badgeFrame = CursorMotion.badgeFrame(window: .zero, buttons: nil)
    private var badgeButtons: CGRect?
    private var badgeCenter: CGPoint { CGPoint(x: badgeFrame.midX, y: badgeFrame.midY) }
    /// A soft dark edge: enough to hold the white arrow on a white page without reading as a black border.
    static let markOutline = CGColor(gray: 0.06, alpha: 0.4)
    static let markLineWidth: CGFloat = 1
    private static let idleShadowOpacity: Float = 0.4
    private var window: CGWindowID = 0
    private var bounds: CGRect = .zero
    private var tracker: Timer?
    private var observer: AXObserver?
    private var element: AXUIElement?
    private var level = 0, owner = 0
    private var screenObserver: NSObjectProtocol?
    private var pendingPress: DispatchWorkItem?
    private var pendingIdle: DispatchWorkItem?
    private var visibilityGeneration = 0
    private var firstPlacement = false
    /// Thread-safe snapshot of the active cursor target and window-local position, so captures on the
    /// actuation queue never block on `DispatchQueue.main.sync`.
    private let pointerLock = NSLock()
    private var syncedPointer: (window: CGWindowID, visible: Bool, point: CGPoint) = (0, false, .zero)

    private func syncPointerState() {
        let visible = window != 0 && panel?.isVisible == true && !pointer.isHidden
        let point = pointer.position
        let target = window
        pointerLock.withLock { syncedPointer = (target, visible, point) }
    }

    var state: JSON {
        var s: JSON = ["visible": panel?.isVisible == true, "windowId": Int(window), "attached": observer != nil]
        if let panel { s["panelWindowId"] = panel.windowNumber }
        if window != 0 {
            let presented = pointer.presentation() ?? pointer
            let at = presented.position
            s["x"] = (bounds.minX + at.x).rounded(); s["y"] = (bounds.minY + at.y).rounded()
            s["onScreen"] = Self.info(window) != nil
            s["rotation"] = atan2(presented.transform.m12, presented.transform.m11)
            s["reduceMotion"] = Self.reduceMotion
        }
        return s
    }

    /// The target window's bounds (top-left), level and owner, or nil when it is not on screen.
    static func info(_ window: CGWindowID) -> (bounds: CGRect, layer: Int, pid: Int)? {
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]],
              let entry = list.first, (entry[kCGWindowIsOnscreen as String] as? Bool) == true,
              let raw = entry[kCGWindowBounds as String] as? NSDictionary, let rect = CGRect(dictionaryRepresentation: raw as CFDictionary) else { return nil }
        return (rect, entry[kCGWindowLayer as String] as? Int ?? 0, entry[kCGWindowOwnerPID as String] as? Int ?? 0)
    }

    /// The cursor's window-local point while it shows on `target`, for the live view's picture.
    /// Safe to call from any thread without blocking on `DispatchQueue.main.sync`.
    func pointer(on target: CGWindowID) -> CGPoint? {
        if Thread.isMainThread {
            guard window == target, panel?.isVisible == true, !pointer.isHidden else { return nil }
            return pointer.presentation()?.position ?? pointer.position
        }
        return pointerLock.withLock { syncedPointer.visible && syncedPointer.window == target ? syncedPointer.point : nil }
    }

    /// Attaches to a window and shows the cursor on it, first at the window's buttons, where macOS
    /// shows its sharing pill. `pointer: false` leaves the cursor out until the first action.
    func show(window target: CGWindowID, pointer showPointer: Bool = true) throws {
        guard let info = Self.info(target) else { throw HelperError.failed("window \(target) is not on screen") }
        guard info.pid != Int(getpid()) else { throw HelperError.failed("the ghost cursor never sits over the helper's own windows") }
        let panel = self.panel ?? makePanel()
        let wasVisible = panel.isVisible
        let targetChanged = window != target
        if targetChanged {
            pendingPress?.cancel()
            pointer.removeAnimation(forKey: "glide")
        }
        visibilityGeneration += 1
        window = target
        let firstShow = !wasVisible || targetChanged
        let cursorAppeared = showPointer && pointer.isHidden
        let fade = firstShow || panel.alphaValue < 1
        // Prepare the first frame before ordering the panel, so a reused cursor cannot flash.
        if firstShow {
            setPointer(CGPoint(x: info.bounds.width / 2, y: info.bounds.height / 2))
            setHidden(pointer, !showPointer)
            firstPlacement = true
        }
        if fade { panel.alphaValue = 0 }
        place(info)
        if fade {
            NSAnimationContext.runAnimationGroup { context in context.duration = 0.15; panel.animator().alphaValue = 1 }
        }
        if targetChanged || observer == nil { attach(pid: pid_t(info.pid)) }
        // A cursor that has just appeared starts beside the window's buttons, not in mid-window.
        if firstPlacement, showPointer { setPointer(CGPoint(x: badgeFrame.maxX + 14, y: badgeFrame.maxY + 10)) }
        firstPlacement = false
        if showPointer && pointer.isHidden {
            setPointer(badgeCenter)
            setHidden(pointer, false)
        }
        syncPointerState()
        // A fresh snapshot of the same window should leave a stationary cursor swaying.
        if firstShow || cursorAppeared { rest(after: 0.45) }
        tracker?.invalidate()
        // A window dragged by hand is moved by the window server, and its app may announce the move only
        // when the drag ends, so while a mouse button is down in/near the tracked app the cursor follows at 15 Hz.
        // Otherwise the observer reports moves as they happen and the poll is a slow backstop (7.5 Hz unattached, 3 Hz attached).
        var tick = 0
        tracker = Timer.scheduledTimer(withTimeInterval: 1.0 / 15, repeats: true) { [weak self] _ in
            guard let self else { return }
            tick += 1
            let draggingTarget = NSEvent.pressedMouseButtons != 0
                && (NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(self.owner)
                    || self.panel?.frame.insetBy(dx: -80, dy: -80).contains(NSEvent.mouseLocation) == true)
            if draggingTarget || tick % (self.observer == nil ? 2 : 5) == 0 { self.track() }
        }
        screenObserver = screenObserver ?? NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in self?.track() }
    }

    /// Glides to a global point; returns the glide's duration. `quick` is the pace of back-to-back actions.
    @discardableResult
    func move(to point: CGPoint, quick: Bool = false) throws -> TimeInterval {
        guard window != 0 else { throw HelperError.failed("show the cursor first") }
        track() // resolve the point against where the window is now, not where it last was
        pendingPress?.cancel()
        let start = pointer.presentation()?.position ?? pointer.position, end = CursorMotion.local(point, in: bounds)
        let usual = Self.reduceMotion ? 0 : CursorMotion.duration(from: start, to: end)
        let duration = quick ? CursorMotion.quick(usual) : usual
        pointer.removeAnimation(forKey: "glide")
        setPointer(end)
        rest(after: duration + 0.45)
        guard duration > 0 else { return 0 }
        let (c1, c2) = CursorMotion.controls(from: start, to: end)
        let path = CGMutablePath()
        path.move(to: start)
        path.addCurve(to: end, control1: c1, control2: c2)
        let glide = CAKeyframeAnimation(keyPath: "position")
        glide.path = path
        glide.calculationMode = .paced
        glide.duration = duration
        glide.timingFunction = CAMediaTimingFunction(controlPoints: 0.32, 0.0, 0.18, 1.0)
        pointer.add(glide, forKey: "glide")
        return duration
    }

    /// Puts the cursor at a global point at once, with no glide (clicks that aren't animated).
    func jump(to point: CGPoint) {
        guard window != 0 else { return }
        track()
        pendingPress?.cancel()
        pointer.removeAnimation(forKey: "glide")
        setPointer(CursorMotion.local(point, in: bounds))
        rest(after: 0.45)
    }

    /// Keep the cursor at the gesture's window-local point even if its overlay has moved.
    func follow(_ point: CGPoint, in target: CGWindowID) {
        guard window == target, !pointer.isHidden else { return }
        pendingPress?.cancel()
        pointer.removeAnimation(forKey: "glide")
        setPointer(CursorMotion.clamp(point, to: bounds.size))
        rest(after: 0.45)
    }

    /// A press where the cursor is (after gliding there when a point is given).
    func press(at point: CGPoint?, quick: Bool = false) throws {
        pendingPress?.cancel()
        let wait = try point.map { try move(to: $0, quick: quick) } ?? 0
        let press = DispatchWorkItem { [weak self] in self?.pulse() }
        pendingPress = press
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: press)
    }

    func hide() {
        pendingPress?.cancel()
        pendingPress = nil
        pendingIdle?.cancel()
        pendingIdle = nil
        pointer.removeAnimation(forKey: "idle")
        visibilityGeneration += 1
        let generation = visibilityGeneration
        tracker?.invalidate()
        tracker = nil
        detach()
        window = 0
        syncPointerState()
        guard let panel, panel.isVisible else { return }
        NSAnimationContext.runAnimationGroup({ context in context.duration = 0.15; panel.animator().alphaValue = 0 }, completionHandler: { [weak self] in
            if self?.visibilityGeneration == generation { panel.orderOut(nil) }
        })
    }

    // MARK: - Panel

    private func makePanel() -> Panel {
        let panel = Panel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.isFloatingPanel = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.animationBehavior = .none
        panel.isExcludedFromWindowsMenu = true
        panel.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
        let view = Canvas()
        view.wantsLayer = true
        panel.contentView = view
        buildLayers(in: view.layer!, scale: NSScreen.main?.backingScaleFactor ?? 2)
        self.panel = panel
        return panel
    }

    /// Frames the panel over the target and orders it directly above it, at its level, if it isn't already.
    /// The AppKit frame is derived from the live window bounds and the primary screen's current height
    /// every time: a display change moves that frame even when the window's own bounds stay the same.
    private func place(_ info: (bounds: CGRect, layer: Int, pid: Int)) {
        guard let panel, let primary = NSScreen.screens.first else { return }
        let frame = CursorMotion.cocoaFrame(info.bounds, primaryScreenHeight: primary.frame.height)
        if info.bounds.size != bounds.size {
            keepPointer(inside: info.bounds.size)
            setBadge(CursorMotion.badgeFrame(window: info.bounds.size, buttons: badgeButtons))
        }
        bounds = info.bounds
        level = info.layer; owner = info.pid
        if panel.frame != frame || !panel.isVisible { panel.setFrame(frame, display: false) }
        let scale = panel.backingScaleFactor
        if mark.contentsScale != scale { for layer in [pointer, mark] as [CALayer] { layer.contentsScale = scale } }
        if panel.level.rawValue != info.layer { panel.level = NSWindow.Level(rawValue: info.layer) }
        let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], window) as? [[String: Any]]
        let directlyAbove = (above?.last?[kCGWindowNumber as String] as? Int) == panel.windowNumber
        if !panel.isVisible || !directlyAbove { panel.order(.above, relativeTo: Int(window)) }
        syncPointerState()
    }

    /// Follows the target: its frame, its place in the window order, and whether it is on screen.
    private func track() {
        guard window != 0, let panel else { return }
        if let info = Self.info(window) { place(info) } else if panel.isVisible { panel.orderOut(nil); syncPointerState() }
    }

    /// A resized window keeps the cursor where it was, pulled back inside when the window shrank past it.
    private func keepPointer(inside size: CGSize) {
        let at = pointer.presentation()?.position ?? pointer.position
        let kept = CursorMotion.clamp(at, to: size)
        guard kept != at else { return }
        pointer.removeAnimation(forKey: "glide")
        setPointer(kept)
    }

    // MARK: - Attachment

    /// Observes the target's Accessibility window, so its moves and resizes re-place the cursor at once.
    /// Without Accessibility the poll alone keeps up.
    private func attach(pid: pid_t) {
        detach()
        badgeButtons = nil
        setBadge(CursorMotion.badgeFrame(window: bounds.size, buttons: nil))
        guard AXIsProcessTrusted(), let element = AXActions.window(window, pid: pid) else { return }
        // Over the window's own buttons, wherever this app puts them.
        let buttons = [kAXCloseButtonAttribute, kAXMinimizeButtonAttribute, kAXZoomButtonAttribute, kAXFullScreenButtonAttribute]
            .compactMap { AXActions.attribute(element, $0) as AXUIElement? }.compactMap(AXActions.frame(of:))
            .filter { $0.width > 0 && $0.height > 0 }
        if let frame = AXActions.frame(of: element), let first = buttons.first {
            let all = buttons.dropFirst().reduce(first) { $0.union($1) }
            badgeButtons = all.offsetBy(dx: -frame.minX, dy: -frame.minY)
            setBadge(CursorMotion.badgeFrame(window: frame.size, buttons: badgeButtons))
        }
        var created: AXObserver?
        guard AXObserverCreate(pid, { _, _, name, _ in GhostCursor.shared.windowChanged(name as String) }, &created) == .success, let created else { return }
        for name in [kAXMovedNotification, kAXResizedNotification, kAXWindowMiniaturizedNotification,
                     kAXWindowDeminiaturizedNotification, kAXUIElementDestroyedNotification] {
            AXObserverAddNotification(created, element, name as CFString, nil)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
        observer = created
        self.element = element
    }

    /// A move or resize is placed from the window's own Accessibility frame: the notification can arrive
    /// before the window list shows the new bounds, and waiting for it would leave the cursor a poll behind.
    private func windowChanged(_ name: String) {
        guard window != 0, panel?.isVisible == true, name == kAXMovedNotification || name == kAXResizedNotification,
              let element, let frame = AXActions.frame(of: element), frame.width > 0, frame.height > 0 else { return track() }
        place((frame, level, owner))
    }

    private func detach() {
        guard let observer else { return }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        self.observer = nil
        element = nil
    }

    // MARK: - Layers

    private func setPointer(_ point: CGPoint) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        pointer.position = point
        CATransaction.commit()
        syncPointerState()
    }

    private func setBadge(_ frame: CGRect) { badgeFrame = frame }

    private func setHidden(_ layer: CALayer, _ hidden: Bool) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.isHidden = hidden
        CATransaction.commit()
        syncPointerState()
    }

    private func buildLayers(in root: CALayer, scale: CGFloat) {
        for layer in [pointer, mark] as [CALayer] { layer.contentsScale = scale }
        pointer.anchorPoint = .zero
        pointer.bounds = CGRect(x: 0, y: 0, width: Self.markSide, height: Self.markSide)
        mark.path = Self.markPath
        mark.fillColor = NSColor.white.cgColor
        mark.strokeColor = Self.markOutline
        mark.lineWidth = Self.markLineWidth
        mark.lineJoin = .round
        mark.shadowColor = NSColor.white.cgColor
        mark.shadowOpacity = Self.idleShadowOpacity
        mark.shadowRadius = 3
        mark.shadowOffset = .zero
        pointer.addSublayer(mark)
        root.addSublayer(pointer)
    }

    private static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    private func rest(after delay: TimeInterval) {
        pendingIdle?.cancel()
        pointer.removeAnimation(forKey: "idle")
        guard !Self.reduceMotion, window != 0, !pointer.isHidden else { return }
        let idle = DispatchWorkItem { [weak self] in
            guard let self else { return }
            // The pointer container has real bounds and its anchor is the mark's hotspot.
            let sway = CAKeyframeAnimation(keyPath: "transform")
            sway.values = [0, -0.14, 0.14, 0].map { NSValue(caTransform3D: CATransform3DMakeRotation($0, 0, 0, 1)) }
            sway.keyTimes = [0, 0.25, 0.75, 1]
            sway.duration = 2.8
            sway.repeatCount = .greatestFiniteMagnitude
            sway.timingFunctions = [.easeOut, .easeInEaseOut, .easeIn].map { CAMediaTimingFunction(name: $0) }
            self.pointer.add(sway, forKey: "idle")
        }
        pendingIdle = idle
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: idle)
    }

    private func pulse() {
        let pulse = CAKeyframeAnimation(keyPath: "shadowOpacity")
        pulse.values = [Self.idleShadowOpacity, 0.85, Self.idleShadowOpacity]
        pulse.keyTimes = [0, 0.45, 1]
        pulse.duration = 0.16
        pulse.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeInEaseOut)]
        mark.add(pulse, forKey: "press")
    }
}
