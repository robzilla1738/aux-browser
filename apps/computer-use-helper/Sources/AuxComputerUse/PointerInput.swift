import AppKit
import Carbon.HIToolbox
import AuxComputerUseKit

typealias MoveWait = AuxComputerUseKit.MoveWait

/// Mouse, gesture and keyboard input addressed to one app and window. Callers
/// observe the result because some apps ignore events while in the background.
enum PointerInput {
    static let kinds: Set<String> = ["click", "doubleClick", "tripleClick", "rightClick", "middleClick", "longPress", "drag", "scroll", "move",
                                     "magnify", "rotate", "swipe"]
    /// Gestures with no point of their own: at the window's middle unless one is given.
    static let pointless: Set<String> = ["magnify", "rotate", "swipe"]
    /// The kinds an owner of protocol 5 or older admits.
    static let protocol5Kinds: Set<String> = ["click", "doubleClick", "rightClick", "move", "scroll", "drag"]
    static let maxPoints = 1_000_000, maxText = 1_000_000, maxKeys = 10_000
    /// How long a long press holds by default, and how often the window's place is read while a gesture runs: often
    /// enough to follow a drag of the window, not before every event of a fine stroke.
    static let longPressSeconds: TimeInterval = 0.8, boundsEvery: TimeInterval = 0.03
    /// A drag is sampled at least this often along its path, and paced like a quick hand.
    static let stepPoints: CGFloat = 5, stepSeconds = 0.004
    /// Aux's cursor is moved every few events: about once a display frame.
    static let traceEvery = 3

    private static let source = CGEventSource(stateID: .privateState)

    /// Points between the given ones, no further than `stepPoints` apart, so an app sees a continuous stroke.
    static func stroke(_ points: [CGPoint], spacing: CGFloat = stepPoints) -> AnySequence<CGPoint> {
        AnySequence {
            var index = 0, step = 0, steps = 1
            return AnyIterator<CGPoint> {
                guard index < points.count else { return nil }
                let end = points[index]
                guard index > 0 else { index += 1; return end }
                let start = points[index - 1]
                if step == 0 { steps = max(1, Int(ceil(hypot(end.x - start.x, end.y - start.y) / spacing))) }
                step += 1
                let t = CGFloat(step) / CGFloat(steps)
                if step == steps { index += 1; step = 0; return end }
                return CGPoint(x: start.x + t * (end.x - start.x), y: start.y + t * (end.y - start.y))
            }
        }
    }

    /// Disables macOS's global smart-period substitution (`NSAutomaticPeriodSubstitutionEnabled`)
    /// around synthetic typing so double-spaces never become ". " in AppKit text fields.
    /// Refcounted across concurrent per-app queues and guaranteed to restore in `defer` even on throw/cancel.
    final class PeriodSubstitutionGuard {
        struct Store {
            let read: () -> CFPropertyList?
            let write: (CFPropertyList?) -> Void
            let synchronize: () -> Void

            static let live = Store(
                read: {
                    CFPreferencesCopyValue(
                        "NSAutomaticPeriodSubstitutionEnabled" as CFString,
                        kCFPreferencesAnyApplication,
                        kCFPreferencesCurrentUser,
                        kCFPreferencesAnyHost
                    )
                },
                write: { value in
                    CFPreferencesSetValue(
                        "NSAutomaticPeriodSubstitutionEnabled" as CFString,
                        value,
                        kCFPreferencesAnyApplication,
                        kCFPreferencesCurrentUser,
                        kCFPreferencesAnyHost
                    )
                },
                synchronize: {
                    CFPreferencesSynchronize(
                        kCFPreferencesAnyApplication,
                        kCFPreferencesCurrentUser,
                        kCFPreferencesAnyHost
                    )
                }
            )
        }

        static let shared = PeriodSubstitutionGuard()

        private let lock = NSLock()
        private let store: Store
        private var depth = 0
        private var didOverride = false
        private var savedValue: CFPropertyList?

        init(store: Store = .live) {
            self.store = store
        }

        func withDisabled<T>(_ body: () throws -> T) rethrows -> T {
            begin()
            defer { end() }
            return try body()
        }

        private func begin() {
            lock.withLock {
                depth += 1
                guard depth == 1 else { return }
                let existing = store.read()
                if let flag = existing as? Bool, !flag {
                    didOverride = false
                    savedValue = nil
                    return
                }
                savedValue = existing
                didOverride = true
                store.write(kCFBooleanFalse)
                store.synchronize()
            }
        }

        private func end() {
            lock.withLock {
                guard depth > 0 else { return }
                depth -= 1
                guard depth == 0, didOverride else { return }
                let restore = savedValue
                didOverride = false
                savedValue = nil
                store.write(restore)
                store.synchronize()
            }
        }
    }

    /// Split human-input quiet periods for `global` / `foreground` input so Aux yields briefly
    /// when the user is mid-gesture instead of fighting their hand. Never called for background
    /// window-scoped SkyLight actuation, never refuses or gates, and strictly bounded.
    enum HumanInputQuiet {
        enum ActivityKind {
            case pointer
            case keyboard
        }

        static let pointerWindow: TimeInterval = 0.12
        static let clickWindow: TimeInterval = 0.20
        static let keyboardWindow: TimeInterval = 0.18
        static let maxWait: TimeInterval = 0.35
        static let pollStep: TimeInterval = 0.02
        /// HID tap latency margin so Aux's own just-posted global/foreground event isn't mistaken for new human input.
        static let syntheticMargin: TimeInterval = 0.025

        private static let lock = NSLock()
        private static var lastSyntheticGlobalAt: TimeInterval = -1

        static func noteSyntheticGlobal(at uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) {
            lock.withLock { lastSyntheticGlobalAt = uptime }
        }

        static var lastSyntheticAt: TimeInterval {
            lock.withLock { lastSyntheticGlobalAt }
        }

        static let pointerEvents: [CGEventType] = [
            .mouseMoved, .scrollWheel, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
        ]
        static let clickEvents: [CGEventType] = [
            .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
        ]
        static let keyboardEvents: [CGEventType] = [
            .keyDown, .keyUp, .flagsChanged,
        ]

        static func liveSecondsSinceLastEvent(_ types: [CGEventType]) -> TimeInterval {
            var youngest = TimeInterval.greatestFiniteMagnitude
            for type in types {
                let age = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type)
                if age.isFinite && age >= 0 { youngest = min(youngest, age) }
            }
            return youngest
        }

        static func remainingWait(
            for kind: ActivityKind,
            pointerAge: TimeInterval,
            clickAge: TimeInterval,
            keyboardAge: TimeInterval,
            now: TimeInterval,
            lastSyntheticAt: TimeInterval
        ) -> TimeInterval {
            func effectiveWait(age: TimeInterval, window: TimeInterval) -> TimeInterval {
                guard age.isFinite, age >= 0, age < window else { return 0 }
                if lastSyntheticAt >= 0, now - age <= lastSyntheticAt + syntheticMargin { return 0 }
                return window - age
            }
            switch kind {
            case .pointer:
                return max(
                    effectiveWait(age: pointerAge, window: pointerWindow),
                    effectiveWait(age: clickAge, window: clickWindow)
                )
            case .keyboard:
                return max(
                    effectiveWait(age: keyboardAge, window: keyboardWindow),
                    effectiveWait(age: clickAge, window: clickWindow)
                )
            }
        }

        static func idleForStroke() -> Bool {
            let now = ProcessInfo.processInfo.systemUptime
            guard ![CGMouseButton.left, .right, .center].contains(where: { CGEventSource.buttonState(.hidSystemState, button: $0) }) else { return false }
            let pointer = liveSecondsSinceLastEvent(pointerEvents)
            let click = liveSecondsSinceLastEvent(clickEvents)
            let keyboard = liveSecondsSinceLastEvent(keyboardEvents)
            return [ActivityKind.pointer, .keyboard].allSatisfy {
                remainingWait(for: $0, pointerAge: pointer, clickAge: click, keyboardAge: keyboard, now: now, lastSyntheticAt: lastSyntheticAt) == 0
            }
        }

        @discardableResult
        static func wait(
            for kind: ActivityKind,
            lastSyntheticAt: TimeInterval = HumanInputQuiet.lastSyntheticAt,
            now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
            pointerAge: () -> TimeInterval = { liveSecondsSinceLastEvent(pointerEvents) },
            clickAge: () -> TimeInterval = { liveSecondsSinceLastEvent(clickEvents) },
            keyboardAge: () -> TimeInterval = { liveSecondsSinceLastEvent(keyboardEvents) },
            sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
            check: () throws -> Void = {}
        ) throws -> TimeInterval {
            let start = now()
            var yielded: TimeInterval = 0
            while true {
                let current = now()
                let elapsed = current - start
                guard elapsed < maxWait else { return yielded }
                let need = remainingWait(
                    for: kind,
                    pointerAge: pointerAge(),
                    clickAge: clickAge(),
                    keyboardAge: keyboardAge(),
                    now: current,
                    lastSyntheticAt: lastSyntheticAt
                )
                guard need > 0.001 else { return yielded }
                try check()
                let step = min(need, pollStep, max(0.001, maxWait - elapsed))
                sleep(step)
                yielded += step
            }
        }
    }

    /// Some background windows ignore the public pointer event route. Resolve the
    /// window server's SkyLight symbols at runtime to address an individual window
    /// without raising it. Use the public route if a symbol is unavailable.
    enum Sky {
        typealias PostToPid = @convention(c) (pid_t, CGEvent) -> Void
        typealias SetField = @convention(c) (CGEvent, UInt32, Int64) -> Void
        typealias SetWindowLocation = @convention(c) (CGEvent, Double, Double) -> Void
        typealias PostRecord = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32
        typealias MainConnection = @convention(c) () -> UInt32
        typealias WindowOwner = @convention(c) (UInt32, UInt32, UnsafeMutablePointer<UInt32>) -> Int32
        typealias ConnectionPSN = @convention(c) (UInt32, UnsafeMutableRawPointer) -> Int32
        typealias SymbolicHotKeyValue = @convention(c) (UInt32, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt32>) -> Int32

        private static let handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        private static func symbol<T>(_ name: String) -> T? {
            guard let found = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) ?? handle.flatMap({ dlsym($0, name) }) else { return nil }
            return unsafeBitCast(found, to: T.self)
        }
        static let postToPid: PostToPid? = symbol("SLEventPostToPid")
        static let setField: SetField? = symbol("SLEventSetIntegerValueField")
        static let setWindowLocation: SetWindowLocation? = symbol("CGEventSetWindowLocation")
        static let postRecord: PostRecord? = symbol("SLPSPostEventRecordTo")
        static let mainConnection: MainConnection? = symbol("CGSMainConnectionID")
        static let windowOwner: WindowOwner? = symbol("SLSGetWindowOwner")
        static let connectionPSN: ConnectionPSN? = symbol("SLSGetConnectionPSN")
        static let symbolicHotKeyValue: SymbolicHotKeyValue? = symbol("CGSGetSymbolicHotKeyValue") ?? symbol("SLSGetSymbolicHotKeyValue")
        static var available: Bool { postToPid != nil && setField != nil && setWindowLocation != nil }

        /// Makes `window` its app's key window without raising it or taking the user's focus: only the
        /// focus record goes to the target, none to the app in front.
        static func focus(window: CGWindowID) {
            guard let postRecord, let mainConnection, let windowOwner, let connectionPSN else { return }
            var owner: UInt32 = 0, psn = [UInt8](repeating: 0, count: 8)
            guard windowOwner(mainConnection(), window, &owner) == 0, owner != 0,
                  psn.withUnsafeMutableBytes({ connectionPSN(owner, $0.baseAddress!) }) == 0 else { return }
            var record = [UInt8](repeating: 0, count: 0xF8)
            record[0x04] = 0xF8
            record[0x08] = 0x0D
            withUnsafeBytes(of: window.littleEndian) { bytes in for index in 0..<4 { record[0x3C + index] = bytes[index] } }
            record[0x8A] = 0x01
            psn.withUnsafeBytes { target in record.withUnsafeBufferPointer { _ = postRecord(target.baseAddress!, $0.baseAddress!) } }
        }
    }

    static func screenPoint(_ point: CGPoint, in frame: CGRect) -> CGPoint {
        CGPoint(x: frame.minX + point.x, y: frame.minY + point.y)
    }

    /// How a gesture is sent: to the window, through the window server's per-window route (the user's pointer and front
    /// app stay as they are), or to the whole screen (`global`), as a person's own mouse would, for what lies across
    /// windows and apps: a drag from Finder into another app, the Dock, a menu bar extra. The global route moves the
    /// real pointer and puts it back where the person left it.
    struct Route {
        var window: CGWindowID
        var pid: pid_t
        var global = false
        var flags: CGEventFlags = []
    }

    private static func mouse(_ type: CGEventType, at local: CGPoint, in frame: CGRect, button: CGMouseButton,
                              clicks: Int64, route: Route, previous: CGPoint?) -> Bool {
        let point = route.global ? local : screenPoint(local, in: frame)
        let input = route.global ? CGEventSource(stateID: .hidSystemState) : source
        if route.global { input?.localEventsSuppressionInterval = 0 }
        guard let event = CGEvent(mouseEventSource: input, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return false }
        event.setIntegerValueField(.mouseEventClickState, value: clicks)
        if button == .center { event.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
        event.flags = route.flags
        // Keep the curve samples when the target receives several events in one frame.
        if [.leftMouseDragged, .rightMouseDragged, .otherMouseDragged].contains(type) {
            event.flags.insert(.maskNonCoalesced)
            // Some canvases integrate motion deltas instead of using the absolute window coordinate.
            if let previous {
                event.setIntegerValueField(.mouseEventDeltaX, value: Int64(local.x.rounded() - previous.x.rounded()))
                event.setIntegerValueField(.mouseEventDeltaY, value: Int64(local.y.rounded() - previous.y.rounded()))
            }
        }
        if route.global { event.post(tap: .cghidEventTap); return true }
        deliver(event, at: local, button: button, window: route.window, pid: route.pid)
        return true
    }

    /// Addresses an event to its window and posts it to the app.
    /// `pointer` false for a trackpad gesture, which carries no button: AppKit drops the changed events of a pinch or
    /// rotation that also say a button and a pointer kind, and passes only its first.
    private static func deliver(_ event: CGEvent, at local: CGPoint, button: CGMouseButton, window: CGWindowID, pid: pid_t, pointer: Bool = true) {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window))
        guard Sky.available, let post = Sky.postToPid, let set = Sky.setField, let place = Sky.setWindowLocation else { return event.postToPid(pid) }
        if pointer {
            set(event, 3, button == .right ? 1 : button == .center ? 2 : 0) // button number
            set(event, 7, 3) // a touch-originated pointer, as a trackpad's
        }
        set(event, 40, Int64(pid)) // the target process, which Chromium checks before trusting an event
        set(event, 51, Int64(window)) // the event's window
        // The event already has its screen position. The window-relative field must not
        // add the frame origin again (verified on macOS 15.7.7 and 27).
        place(event, local.x, local.y)
        post(pid, event)
    }

    /// What a gesture is asked to do beyond its kind and points.
    struct Options {
        var scroll: CGPoint = .zero
        var flags: CGEventFlags = []
        var button: CGMouseButton? = nil
        var hold: TimeInterval? = nil
        /// A scroll as a trackpad sends it: began, changed and ended, then momentum that slows to a stop.
        var phased = false
        /// A magnification (a fraction: 0.5 zooms in by half), a rotation in degrees, or a swipe's direction.
        var amount: Double = 0
        var direction: String? = nil
        /// The window is already its app's key window (a batch's second gesture): skip making it so, and the wait for it.
        var focused = false
        /// Points are screen points and events go to the screen (`Route.global`).
        var global = false
        /// A foreground drawing surface that samples the system button. Revalidate its path while held.
        var foregroundStroke: (() -> Bool)?
    }

    /// A gesture at window-local points (screen points with `global`). `check` says whether input may still be sent
    /// (Stop). The window's place is read before an event that can advance the gesture, at most every `boundsEvery`:
    /// one that only moved is waited for (`MoveWait`) and the gesture carries on from where it rests; anything else
    /// ends it as `stale-frame`. → the events posted, and whether the gesture waited for a move.
    static func perform(_ kind: String, points: [CGPoint], options: Options = Options(), window: CGWindowID, pid: pid_t, frame start: CGRect,
                        bounds: () -> CGRect?, check allowed: () throws -> Void, progress: (Int, CGPoint) -> Void, trace: (CGPoint) -> Void) throws -> (posted: Int, moved: Bool) {
        guard let first = points.first else { return (0, false) }
        var frame = start, moved = false, lastBounds: TimeInterval = -1
        let strokeInFront = options.foregroundStroke != nil
        let route = Route(window: window, pid: pid, global: options.global || strokeInFront, flags: options.flags)
        let now = { ProcessInfo.processInfo.systemUptime }
        var recent: [CGPoint] = []
        var userMoved = false, userInterrupted = false
        let interruptions: [CGEventType] = strokeInFront ? [.keyDown, .flagsChanged, .rightMouseDown, .otherMouseDown, .scrollWheel] : []
        let counters = interruptions.map { CGEventSource.counterForEventType(.hidSystemState, eventType: $0) }
        func check(force: Bool = false) throws {
            try allowed()
            if let visible = options.foregroundStroke {
                if !recent.isEmpty, let at = CGEvent(source: nil)?.location, !nearStroke(at, recent: recent) {
                    userMoved = true
                    userInterrupted = true
                    throw HelperError(code: "pointer-interrupted", message: "The pointer moved during the stroke.")
                }
                if zip(interruptions, counters).contains(where: { CGEventSource.counterForEventType(.hidSystemState, eventType: $0.0) != $0.1 }) {
                    userInterrupted = true
                    throw HelperError(code: "pointer-interrupted", message: "The user resumed input during the stroke.")
                }
                guard force || now() - lastBounds >= boundsEvery else { return }
                guard visible() else { throw CapturedFrame.stale }
                lastBounds = now()
                return
            }
            // Screen points don't move with a window.
            guard !options.global else { return }
            guard force || now() - lastBounds >= boundsEvery else { return }
            lastBounds = now()
            guard let current = bounds() else { throw CapturedFrame.stale }
            guard current != frame else { return }
            let rested = try MoveWait.follow(from: frame, bounds: bounds, now: now) {
                try allowed()
                Thread.sleep(forTimeInterval: $0)
            }
            guard case .steady(let place) = rested else { throw CapturedFrame.stale }
            frame = place
            moved = true
        }
        try check(force: true)
        if options.global {
            try HumanInputQuiet.wait(for: .pointer, check: allowed)
        }
        let saved = route.global ? CGEvent(source: nil)?.location : nil
        if strokeInFront, let saved { recent.append(saved) }
        defer {
            // The person's pointer goes back where they left it.
            if let saved, !userMoved { CGWarpMouseCursorPosition(saved); CGAssociateMouseAndMouseCursorPosition(1) }
            if route.global && !userInterrupted { HumanInputQuiet.noteSyntheticGlobal() }
        }
        if !route.global && !options.focused {
            Sky.focus(window: window)
            // Short yield so WindowServer processes the key-window record before mouse events arrive.
            Thread.sleep(forTimeInterval: 0.015)
        }
        var posted = 0, pressed = false, lastPoint: CGPoint?
        @discardableResult
        func send(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, _ clicks: Int64 = 1,
                  releaseFrame: CGRect? = nil) -> Bool {
            // Don't pull the pointer back to the stroke when releasing after a human move.
            let displaced = userMoved ? CGEvent(source: nil)?.location : nil
            let at = displaced ?? (strokeInFront ? screenPoint(point, in: frame) : point)
            let previous = lastPoint.map { strokeInFront ? screenPoint($0, in: frame) : $0 }
            guard mouse(type, at: at, in: releaseFrame ?? frame, button: button, clicks: clicks, route: route, previous: previous) else { return false }
            if strokeInFront {
                recent.append(at)
                if recent.count > 6 { recent.removeFirst() }
            }
            posted += 1
            lastPoint = point
            progress(posted, point)
            if [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(type) { pressed = true }
            return true
        }
        func release(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, _ count: Int64 = 1) {
            // Always end a button pair, even after cancellation or a window move.
            let current = route.global ? frame : (bounds() ?? frame)
            send(type, route.global ? point : CursorMotion.clamp(point, to: current.size), button, count, releaseFrame: current)
        }
        let button = options.button ?? (kind == "rightClick" ? .right : kind == "middleClick" ? .center : .left)
        let types = buttonTypes(button)
        func click(_ count: Int64 = 1, hold: TimeInterval = 0.03) throws {
            try check()
            guard send(types.down, first, button, count) else { return }
            defer { release(types.up, first, button, count) }
            if hold > 0.03 {
                // A long press: held, as a person holds it, with Stop still heard.
                let end = now() + hold
                while now() < end { try allowed(); Thread.sleep(forTimeInterval: min(0.05, max(0.001, end - now()))) }
            } else {
                Thread.sleep(forTimeInterval: hold)
            }
        }
        try check()
        send(.mouseMoved, first, .left, 0)
        Thread.sleep(forTimeInterval: 0.02)
        do { switch kind {
        case "move":
            for (index, point) in stroke(points).dropFirst().enumerated() {
                try check()
                send(.mouseMoved, point, .left, 0)
                if index % traceEvery == 0 { trace(point) }
                Thread.sleep(forTimeInterval: stepSeconds)
            }
        case "click", "doubleClick", "tripleClick", "rightClick", "middleClick":
            let count = kind == "tripleClick" ? 3 : kind == "doubleClick" ? 2 : 1
            for number in 1...count {
                try click(Int64(number), hold: options.hold ?? 0.03)
                if number < count { Thread.sleep(forTimeInterval: 0.06) }
            }
        case "longPress":
            try click(1, hold: options.hold ?? longPressSeconds)
        case "drag":
            try drag(stroke(points, spacing: strokeInFront ? 1 : stepPoints), check: { try check(force: strokeInFront && !pressed) }, send: { send($0 == .leftMouseDown ? types.down : types.dragged, $1, button) },
                     release: { release(types.up, $0, button) }, trace: trace, hold: options.hold)
        case "scroll":
            try check(force: true)
            for event in scrollEvents(options.scroll, phased: options.phased) {
                try check()
                event.location = options.global ? first : screenPoint(first, in: frame)
                event.flags = options.flags
                if options.global { event.post(tap: .cghidEventTap) } else { deliver(event, at: first, button: .left, window: window, pid: pid) }
                posted += 1
                if options.phased { Thread.sleep(forTimeInterval: 0.008) }
            }
        case "magnify", "rotate", "swipe":
            try check(force: true)
            for event in gestureEvents(kind, amount: options.amount, direction: options.direction) {
                try check()
                event.location = options.global ? first : screenPoint(first, in: frame)
                event.flags = options.flags
                if options.global { event.post(tap: .cghidEventTap) } else { deliver(event, at: first, button: .left, window: window, pid: pid, pointer: false) }
                posted += 1
                Thread.sleep(forTimeInterval: gestureStep)
            }
        default: break
        } } catch var error as HelperError {
            if error.code == CapturedFrame.stale.code && pressed {
                error = HelperError(code: "pointer-interrupted", message: "The window moved, resized or closed during the input. Inspect the result before trying again.")
            }
            if let lastPoint {
                error.point = [Double(lastPoint.x), Double(lastPoint.y)]
                error.events = posted
            }
            throw error
        }
        return (posted, moved)
    }

    // WindowServer may deliver the last few samples on the next display frame.
    static func nearStroke(_ point: CGPoint, recent: [CGPoint]) -> Bool {
        recent.contains { abs($0.x - point.x) <= 1 && abs($0.y - point.y) <= 1 }
    }

    /// A button's down, dragged and up event types.
    static func buttonTypes(_ button: CGMouseButton) -> (down: CGEventType, dragged: CGEventType, up: CGEventType) {
        switch button {
        case .right: (.rightMouseDown, .rightMouseDragged, .rightMouseUp)
        case .center: (.otherMouseDown, .otherMouseDragged, .otherMouseUp)
        default: (.leftMouseDown, .leftMouseDragged, .leftMouseUp)
        }
    }

    /// The phases of a trackpad scroll by `delta` points: `steps` began/changed/ended, then momentum that slows to a stop.
    /// A plain scroll is one event. Pure but for the events themselves.
    static func scrollPlan(_ delta: CGPoint, phased: Bool, steps: Int = 8, momentum: Int = 6) -> [(delta: CGPoint, phase: Int64, momentum: Int64)] {
        guard phased else { return [(delta, 0, 0)] }
        // Most of the distance under the fingers, the rest in momentum halving each frame.
        let carried = 0.75, weights = (0..<momentum).map { pow(0.5, Double($0 + 1)) }, total = weights.reduce(0, +)
        var plan: [(delta: CGPoint, phase: Int64, momentum: Int64)] = []
        for step in 0..<steps {
            let part = carried / Double(steps)
            plan.append((CGPoint(x: delta.x * part, y: delta.y * part), step == 0 ? 1 : 2, 0))
        }
        plan.append((.zero, 4, 0))
        for (index, weight) in weights.enumerated() {
            let part = (1 - carried) * weight / total
            plan.append((CGPoint(x: delta.x * part, y: delta.y * part), 0, index == 0 ? 1 : index == momentum - 1 ? 3 : 2))
        }
        return plan
    }

    private static func scrollEvents(_ delta: CGPoint, phased: Bool) -> [CGEvent] {
        scrollPlan(delta, phased: phased).compactMap { step in
            guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                      wheel1: Int32((-step.delta.y).rounded()), wheel2: Int32((-step.delta.x).rounded()), wheel3: 0) else { return nil }
            if phased {
                event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                event.setIntegerValueField(.scrollWheelEventScrollPhase, value: step.phase)
                event.setIntegerValueField(.scrollWheelEventMomentumPhase, value: step.momentum)
                event.setDoubleValueField(.scrollWheelEventPointDeltaAxis1, value: -step.delta.y)
                event.setDoubleValueField(.scrollWheelEventPointDeltaAxis2, value: -step.delta.x)
                event.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: -step.delta.y)
                event.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: -step.delta.x)
            }
            return event
        }
    }

    /// The trackpad's own gesture events (NSEventTypeGesture with its IOHID kind), as a pinch, a two-finger rotation or
    /// a three-finger swipe sends them: began, changed in small steps, ended. The fields are the window server's own.
    /// Pinch and rotation changes arrive one trackpad frame apart.
    static let gestureStep: TimeInterval = 0.016

    enum Gesture {
        static let type = CGEventType(rawValue: 29)! // NSEventTypeGesture
        static let hidType = CGEventField(rawValue: 110)!, zoom = CGEventField(rawValue: 113)!, rotation = CGEventField(rawValue: 114)!
        static let swipe = CGEventField(rawValue: 115)!, phase = CGEventField(rawValue: 132)!
        static let hidZoom: Int64 = 8, hidRotation: Int64 = 5, hidSwipe: Int64 = 16
        /// A swipe's direction as the window server numbers it.
        static let directions: [String: Int64] = ["up": 1, "down": 2, "left": 4, "right": 8]
    }

    /// The value each changed event of a gesture carries, so that they add up to `amount`.
    static func gesturePlan(_ amount: Double, steps: Int = 10) -> [Double] {
        (0..<steps).map { _ in amount / Double(steps) }
    }

    private static func gestureEvents(_ kind: String, amount: Double, direction: String?) -> [CGEvent] {
        func event(_ phase: Int64, _ value: Double) -> CGEvent? {
            guard let event = CGEvent(source: source) else { return nil }
            event.type = Gesture.type
            switch kind {
            case "magnify":
                event.setIntegerValueField(Gesture.hidType, value: Gesture.hidZoom)
                event.setDoubleValueField(Gesture.zoom, value: value)
            case "rotate":
                event.setIntegerValueField(Gesture.hidType, value: Gesture.hidRotation)
                event.setDoubleValueField(Gesture.rotation, value: value)
            default:
                event.setIntegerValueField(Gesture.hidType, value: Gesture.hidSwipe)
                event.setIntegerValueField(Gesture.swipe, value: Gesture.directions[direction ?? "left"] ?? 4)
            }
            event.setIntegerValueField(Gesture.phase, value: phase)
            return event
        }
        if kind == "swipe" { return [event(1, 0), event(4, 0)].compactMap { $0 } }
        return ([event(1, 0)] + gesturePlan(amount).map { event(2, $0) } + [event(4, 0)]).compactMap { $0 }
    }

    /// Releases the button at the last local point posted, including when interrupted.
    static func drag(_ path: some Sequence<CGPoint>, check: () throws -> Void, send: (CGEventType, CGPoint) -> Bool,
                     release: (CGPoint) -> Void, trace: (CGPoint) -> Void, hold: TimeInterval? = nil) throws {
        var points = path.makeIterator()
        guard let first = points.next() else { return }
        try check()
        guard send(.leftMouseDown, first) else { return }
        var last = first
        defer {
            release(last)
            trace(last)
        }
        // A drag that must be held before it moves (a file picked up in Finder, a long-press to reorder) waits `hold`.
        do {
            let clock = ProcessInfo.processInfo
            let start = clock.systemUptime
            let end = start + max(0.03, hold ?? 0)
            while clock.systemUptime < end {
                try check()
                Thread.sleep(forTimeInterval: min(0.05, max(0, end - clock.systemUptime)))
            }
            var index = 0
            while let point = points.next() {
                try check()
                if send(.leftMouseDragged, point) {
                    last = point
                    if index % traceEvery == 0 { trace(point) }
                }
                index += 1
                Thread.sleep(forTimeInterval: stepSeconds)
            }
            Thread.sleep(forTimeInterval: 0.02)
            try check()
        } catch let error as HelperError where error.code == CapturedFrame.stale.code {
            throw HelperError(code: "pointer-interrupted", message: "The window moved, resized or closed during the drag. Some input may already have reached it. Inspect the result before trying again.")
        }
    }

    // MARK: - Keyboard

    static let named: [String: Int] = [
        "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space, "escape": kVK_Escape, "esc": kVK_Escape,
        "delete": kVK_Delete, "backspace": kVK_Delete, "forwarddelete": kVK_ForwardDelete, "up": kVK_UpArrow, "down": kVK_DownArrow,
        "left": kVK_LeftArrow, "right": kVK_RightArrow, "home": kVK_Home, "end": kVK_End, "pageup": kVK_PageUp, "pagedown": kVK_PageDown,
        "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9,
        "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12, "f13": kVK_F13, "f14": kVK_F14, "f15": kVK_F15, "f16": kVK_F16, "f17": kVK_F17,
        "f18": kVK_F18, "f19": kVK_F19, "f20": kVK_F20, "help": kVK_Help, "capslock": kVK_CapsLock,
        "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E, "f": kVK_ANSI_F, "g": kVK_ANSI_G, "h": kVK_ANSI_H,
        "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L, "m": kVK_ANSI_M, "n": kVK_ANSI_N, "o": kVK_ANSI_O, "p": kVK_ANSI_P,
        "q": kVK_ANSI_Q, "r": kVK_ANSI_R, "s": kVK_ANSI_S, "t": kVK_ANSI_T, "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X,
        "y": kVK_ANSI_Y, "z": kVK_ANSI_Z,
        "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4, "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7,
        "8": kVK_ANSI_8, "9": kVK_ANSI_9,
        "-": kVK_ANSI_Minus, "=": kVK_ANSI_Equal, "[": kVK_ANSI_LeftBracket, "]": kVK_ANSI_RightBracket, ";": kVK_ANSI_Semicolon,
        "'": kVK_ANSI_Quote, ",": kVK_ANSI_Comma, ".": kVK_ANSI_Period, "/": kVK_ANSI_Slash, "\\": kVK_ANSI_Backslash, "`": kVK_ANSI_Grave,
        "minus": kVK_ANSI_Minus, "equal": kVK_ANSI_Equal, "bracketleft": kVK_ANSI_LeftBracket, "bracketright": kVK_ANSI_RightBracket,
        "semicolon": kVK_ANSI_Semicolon, "apostrophe": kVK_ANSI_Quote, "comma": kVK_ANSI_Comma, "period": kVK_ANSI_Period, "slash": kVK_ANSI_Slash,
        "backslash": kVK_ANSI_Backslash, "grave": kVK_ANSI_Grave,
        // The keypad, by its own keys: a number typed there is not the row's number to every app.
        "kp0": kVK_ANSI_Keypad0, "kp1": kVK_ANSI_Keypad1, "kp2": kVK_ANSI_Keypad2, "kp3": kVK_ANSI_Keypad3, "kp4": kVK_ANSI_Keypad4,
        "kp5": kVK_ANSI_Keypad5, "kp6": kVK_ANSI_Keypad6, "kp7": kVK_ANSI_Keypad7, "kp8": kVK_ANSI_Keypad8, "kp9": kVK_ANSI_Keypad9,
        "kpdecimal": kVK_ANSI_KeypadDecimal, "kpplus": kVK_ANSI_KeypadPlus, "kpminus": kVK_ANSI_KeypadMinus, "kpmultiply": kVK_ANSI_KeypadMultiply,
        "kpdivide": kVK_ANSI_KeypadDivide, "kpenter": kVK_ANSI_KeypadEnter, "kpequals": kVK_ANSI_KeypadEquals, "kpclear": kVK_ANSI_KeypadClear,
    ]
    /// A symbol a person types with shift, by itself or by name: "!" and "exclam" are shift+1.
    static let shifted: [String: String] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", "_": "-", "{": "[", "}": "]",
        "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
        "exclam": "1", "at": "2", "hash": "3", "numbersign": "3", "dollar": "4", "percent": "5", "caret": "6", "ampersand": "7", "asterisk": "8",
        "parenleft": "9", "parenright": "0", "underscore": "-", "plus": "=", "braceleft": "[", "braceright": "]", "bar": "\\", "colon": ";",
        "quote": "'", "less": ",", "greater": ".", "question": "/", "tilde": "`",
    ]
    /// The keys the system itself takes, wherever the keyboard focus is (NX_KEYTYPE_*): sound, brightness, media.
    static let media: [String: Int] = [
        "volumeup": 0, "soundup": 0, "volumedown": 1, "sounddown": 1, "brightnessup": 2, "brightnessdown": 3, "mute": 7,
        "eject": 14, "playpause": 16, "play": 16, "next": 17, "previous": 18, "fast": 19, "fastforward": 19, "rewind": 20,
        "illuminationup": 21, "illuminationdown": 22, "illuminationtoggle": 23,
    ]
    /// The keys that put no character into a text field, whatever the modifiers: they submit, move, delete or cancel.
    static let typesNoCharacter: Set<CGKeyCode> = Set([
        kVK_Return, kVK_Tab, kVK_Escape, kVK_Delete, kVK_ForwardDelete, kVK_UpArrow, kVK_DownArrow, kVK_LeftArrow, kVK_RightArrow,
        kVK_Home, kVK_End, kVK_PageUp, kVK_PageDown, kVK_F1, kVK_F2, kVK_F3, kVK_F4, kVK_F5, kVK_F6, kVK_F7, kVK_F8, kVK_F9, kVK_F10,
        kVK_F11, kVK_F12, kVK_F13, kVK_F14, kVK_F15, kVK_F16, kVK_F17, kVK_F18, kVK_F19, kVK_F20, kVK_Help, kVK_CapsLock,
        kVK_ANSI_KeypadEnter, kVK_ANSI_KeypadClear, kVK_Command, kVK_Shift, kVK_Option, kVK_Control, kVK_Function,
    ].map { CGKeyCode($0) })
    static let modifiers: [String: CGEventFlags] = [
        "cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "option": .maskAlternate,
        "opt": .maskAlternate, "ctrl": .maskControl, "control": .maskControl, "fn": .maskSecondaryFn,
    ]
    /// Each modifier can be used as a key itself, as well as in a chord such as shift+tab.
    static let modifierCodes: [String: Int] = [
        "cmd": kVK_Command, "command": kVK_Command, "shift": kVK_Shift, "alt": kVK_Option, "option": kVK_Option,
        "opt": kVK_Option, "ctrl": kVK_Control, "control": kVK_Control, "fn": kVK_Function,
    ]
    static let modifierFlagsByCode = modifierCodes.reduce(into: [CGKeyCode: CGEventFlags]()) { flags, name in
        flags[CGKeyCode(name.value)] = modifiers[name.key]
    }

    /// A media key's code, marked apart from the keyboard's own codes: it is posted as a system event (`press`).
    static let mediaBase: CGKeyCode = 0x1000

    /// The flags of a modifier list (`["cmd", "shift"]`); nil when one isn't a modifier.
    static func flags(_ names: [String]) -> CGEventFlags? {
        var flags: CGEventFlags = []
        for name in names {
            guard let flag = modifiers[name.lowercased()] else { return nil }
            flags.insert(flag)
        }
        return flags
    }

    /// Layout-resolved ASCII key map built safely on the main thread via Carbon UCKeyTranslate,
    /// falling back to US-ANSI `named`/`shifted` tables when unavailable (e.g. headless unit tests).
    private static let layoutLock = NSLock()
    private static var layoutMap: [String: (key: Int, shift: Bool)] = [:]
    private static var layoutObserver: NSObjectProtocol?

    /// Refreshes the cached keyboard-layout table. Must run on the main thread (TIS asserts main queue).
    static func refreshKeyboardLayout() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { refreshKeyboardLayout() }
            return
        }
        if layoutObserver == nil {
            layoutObserver = NotificationCenter.default.addObserver(
                forName: NSTextInputContext.keyboardSelectionDidChangeNotification,
                object: nil,
                queue: .main
            ) { _ in refreshKeyboardLayout() }
        }
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return }
        let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
        let mapped = buildLayoutMap(from: data, keyboardType: UInt32(LMGetKbdType()))
        if !mapped.isEmpty {
            layoutLock.withLock { layoutMap = mapped }
        }
    }

    /// Translates physical keycodes 0..<128 against a `UCKeyboardLayout` buffer into printable ASCII
    /// characters (unshifted first, then shifted). Pure given layout bytes so it is unit-tested.
    static func buildLayoutMap(from data: Data, keyboardType: UInt32 = 40) -> [String: (key: Int, shift: Bool)] {
        var result: [String: (key: Int, shift: Bool)] = [:]
        // Exclude keypad keycodes so digits/symbols resolve to the main keyboard row, not numpad.
        let keypadCodes: Set<Int> = [
            kVK_ANSI_Keypad0, kVK_ANSI_Keypad1, kVK_ANSI_Keypad2, kVK_ANSI_Keypad3, kVK_ANSI_Keypad4,
            kVK_ANSI_Keypad5, kVK_ANSI_Keypad6, kVK_ANSI_Keypad7, kVK_ANSI_Keypad8, kVK_ANSI_Keypad9,
            kVK_ANSI_KeypadDecimal, kVK_ANSI_KeypadPlus, kVK_ANSI_KeypadMinus, kVK_ANSI_KeypadMultiply,
            kVK_ANSI_KeypadDivide, kVK_ANSI_KeypadEnter, kVK_ANSI_KeypadEquals, kVK_ANSI_KeypadClear,
        ]
        data.withUnsafeBytes { rawBuffer in
            guard let ptr = rawBuffer.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return }
            let shiftMod = UInt32(shiftKey >> 8) & 0xFF
            for (useShift, modState) in [(false, UInt32(0)), (true, shiftMod)] {
                for code in 0..<128 where !keypadCodes.contains(code) {
                    var deadKeyState: UInt32 = 0
                    var chars = [UniChar](repeating: 0, count: 4)
                    var length = 0
                    let status = UCKeyTranslate(
                        ptr, UInt16(code), UInt16(kUCKeyActionDisplay),
                        modState, keyboardType, OptionBits(kUCKeyTranslateNoDeadKeysBit),
                        &deadKeyState, chars.count, &length, &chars
                    )
                    guard status == noErr, length == 1, chars[0] >= 0x21, chars[0] <= 0x7E else { continue }
                    let scalar = String(UnicodeScalar(chars[0])!)
                    let key = scalar.lowercased()
                    if result[key] == nil {
                        result[key] = (code, useShift)
                    }
                }
            }
        }
        return result
    }

    /// A macOS symbolic system hotkey: its Carbon/CoreGraphics ID, standard default chord, and whether
    /// it targets the desktop/session as a whole (`isGlobal: true`) vs the active app/window (`isGlobal: false`).
    struct SymbolicHotKeySpec: Equatable {
        let id: UInt32
        let defaultKey: CGKeyCode
        let defaultFlags: CGEventFlags
        let isGlobal: Bool
    }

    static let symbolicHotKeys: [String: SymbolicHotKeySpec] = [
        "spotlight": SymbolicHotKeySpec(id: 64, defaultKey: CGKeyCode(kVK_Space), defaultFlags: .maskCommand, isGlobal: true),
        "mission_control": SymbolicHotKeySpec(id: 32, defaultKey: CGKeyCode(kVK_UpArrow), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: true),
        "application_windows": SymbolicHotKeySpec(id: 33, defaultKey: CGKeyCode(kVK_DownArrow), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: true),
        "show_desktop": SymbolicHotKeySpec(id: 36, defaultKey: CGKeyCode(kVK_F11), defaultFlags: .maskSecondaryFn, isGlobal: true),
        "space_left": SymbolicHotKeySpec(id: 79, defaultKey: CGKeyCode(kVK_LeftArrow), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: true),
        "space_right": SymbolicHotKeySpec(id: 81, defaultKey: CGKeyCode(kVK_RightArrow), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: true),
        "focus_menu_bar": SymbolicHotKeySpec(id: 7, defaultKey: CGKeyCode(kVK_F2), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: false),
        "focus_dock": SymbolicHotKeySpec(id: 8, defaultKey: CGKeyCode(kVK_F3), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: true),
        "focus_toolbar": SymbolicHotKeySpec(id: 10, defaultKey: CGKeyCode(kVK_F5), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: false),
        "focus_next_window": SymbolicHotKeySpec(id: 9, defaultKey: CGKeyCode(kVK_F4), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: false),
        "focus_next_control": SymbolicHotKeySpec(id: 13, defaultKey: CGKeyCode(kVK_F7), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: false),
        "next_input_source": SymbolicHotKeySpec(id: 61, defaultKey: CGKeyCode(kVK_Space), defaultFlags: [.maskControl, .maskAlternate], isGlobal: false),
        "previous_input_source": SymbolicHotKeySpec(id: 60, defaultKey: CGKeyCode(kVK_Space), defaultFlags: .maskControl, isGlobal: false),
        "focus_floating_window": SymbolicHotKeySpec(id: 11, defaultKey: CGKeyCode(kVK_F6), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: false),
        "focus_status_items": SymbolicHotKeySpec(id: 57, defaultKey: CGKeyCode(kVK_F8), defaultFlags: [.maskControl, .maskSecondaryFn], isGlobal: true),
        "focus_application_window": SymbolicHotKeySpec(id: 27, defaultKey: CGKeyCode(kVK_ANSI_Grave), defaultFlags: .maskCommand, isGlobal: false),
        "toggle_dock_autohide": SymbolicHotKeySpec(id: 52, defaultKey: CGKeyCode(kVK_ANSI_D), defaultFlags: [.maskCommand, .maskAlternate], isGlobal: true),
        "look_up_word": SymbolicHotKeySpec(id: 70, defaultKey: CGKeyCode(kVK_ANSI_D), defaultFlags: [.maskCommand, .maskControl], isGlobal: false),
        "screenshot": SymbolicHotKeySpec(id: 184, defaultKey: CGKeyCode(kVK_ANSI_5), defaultFlags: [.maskCommand, .maskShift], isGlobal: true),
    ]

    static let symbolicModifierMask: UInt64 =
        CGEventFlags.maskShift.rawValue | CGEventFlags.maskControl.rawValue
        | CGEventFlags.maskAlternate.rawValue | CGEventFlags.maskCommand.rawValue
        | CGEventFlags.maskSecondaryFn.rawValue

    /// Translates Carbon `EventModifiers` bits (`kHISymbolicHotKeyModifiers`: `cmdKey`, `shiftKey`,
    /// `optionKey`, `controlKey`) into `CGEventFlags`, preserving masks already in `CGEventFlags` space.
    static func cgFlags(fromSymbolicModifiers raw: UInt64) -> CGEventFlags {
        let direct = raw & symbolicModifierMask
        if direct != 0 { return CGEventFlags(rawValue: direct) }
        var flags: CGEventFlags = []
        if (raw & UInt64(cmdKey)) != 0 { flags.insert(.maskCommand) }
        if (raw & UInt64(shiftKey | rightShiftKey)) != 0 { flags.insert(.maskShift) }
        if (raw & UInt64(optionKey | rightOptionKey)) != 0 { flags.insert(.maskAlternate) }
        if (raw & UInt64(controlKey | rightControlKey)) != 0 { flags.insert(.maskControl) }
        return flags
    }

    static func liveSystemSymbolicHotKey(_ id: UInt32) -> (key: CGKeyCode, flags: CGEventFlags)? {
        guard let query = Sky.symbolicHotKeyValue else { return nil }
        var keyEquivalent: UInt16 = 0
        var virtualKey: UInt16 = 0
        var modifiers: UInt32 = 0
        guard query(id, &keyEquivalent, &virtualKey, &modifiers) == 0, virtualKey < 128 else { return nil }
        return (CGKeyCode(virtualKey), CGEventFlags(rawValue: UInt64(modifiers) & symbolicModifierMask))
    }

    static func liveSymbolicHotKeyPreferences() -> [String: Any]? {
        CFPreferencesCopyAppValue("AppleSymbolicHotKeys" as CFString, "com.apple.symbolichotkeys" as CFString) as? [String: Any]
    }

    /// Parses one symbolic hotkey dictionary from either `com.apple.symbolichotkeys`
    /// (`value.parameters = [ascii, keyCode, modifiers]`) or `CopySymbolicHotKeys`
    /// (`kHISymbolicHotKeyCode` / `kHISymbolicHotKeyModifiers`, Carbon `EventModifiers` bits).
    static func parseSymbolicHotKeyEntry(_ entry: [String: Any]) -> (key: CGKeyCode, flags: CGEventFlags)? {
        if let code = (entry[kHISymbolicHotKeyCode as String] as? NSNumber)?.intValue,
           (0..<128).contains(code) {
            let rawMods = (entry[kHISymbolicHotKeyModifiers as String] as? NSNumber)?.uint64Value ?? 0
            return (CGKeyCode(code), cgFlags(fromSymbolicModifiers: rawMods))
        }
        guard let value = entry["value"] as? [String: Any],
              let params = value["parameters"] as? [NSNumber], params.count >= 3 else { return nil }
        let code = params[1].intValue
        guard (0..<128).contains(code) else { return nil }
        let rawMods = params[2].uint64Value
        return (CGKeyCode(code), CGEventFlags(rawValue: rawMods & symbolicModifierMask))
    }

    /// Resolves a named macOS symbolic hotkey (`spotlight`, `mission_control`, `space_left`, …)
    /// against live WindowServer state, `com.apple.symbolichotkeys` preferences, or the macOS default.
    static func resolveSymbolicHotKey(
        _ name: String,
        systemQuery: (UInt32) -> (key: CGKeyCode, flags: CGEventFlags)? = liveSystemSymbolicHotKey,
        preferences: () -> [String: Any]? = liveSymbolicHotKeyPreferences
    ) -> (key: CGKeyCode, flags: CGEventFlags)? {
        guard let spec = symbolicHotKeys[name.lowercased()] else { return nil }
        if let live = systemQuery(spec.id) { return live }
        if let entry = preferences()?[String(spec.id)] as? [String: Any],
           let parsed = parseSymbolicHotKeyEntry(entry) {
            return parsed
        }
        return (spec.defaultKey, spec.defaultFlags)
    }

    struct ResolvedChord: Equatable {
        let key: CGKeyCode
        let flags: CGEventFlags
        /// Default route for media keys and macOS symbolic hotkeys unless the caller specifies the process.
        let system: Bool
        /// True specifically for macOS symbolic system hotkeys (`spotlight`, `focus_toolbar`, …).
        let symbolic: Bool
        /// True for desktop-wide symbolic hotkeys (`spotlight`, `mission_control`, …) that don't target a window.
        let globalSymbolic: Bool

        var canMoveFocus: Bool {
            symbolic || flags.contains(.maskCommand) || flags.contains(.maskControl) ||
                [kVK_Tab, kVK_Return, kVK_Escape, kVK_LeftArrow, kVK_RightArrow, kVK_DownArrow, kVK_UpArrow].contains(Int(key))
        }

        init(key: CGKeyCode, flags: CGEventFlags, system: Bool, symbolic: Bool, globalSymbolic: Bool = false) {
            self.key = key
            self.flags = flags
            self.system = system
            self.symbolic = symbolic
            self.globalSymbolic = globalSymbolic
        }
    }

    /// `cmd+shift+s` → its key code, flags, and routing; nil when a part isn't a known key, symbolic hotkey, or modifier.
    static func resolveChord(
        _ text: String,
        symbolicResolver: (String) -> (key: CGKeyCode, flags: CGEventFlags)? = { resolveSymbolicHotKey($0) }
    ) -> ResolvedChord? {
        let parts = text.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        // "cmd++" and a bare "+" name the plus key, which is shift and equals.
        var names = parts.filter { !$0.isEmpty }, flags: CGEventFlags = []
        if parts.count != names.count || text == "+" { names.append("="); flags.insert(.maskShift) }
        guard let raw = names.last else { return nil }
        // Names and letters in either case ("cmd+S" is cmd+s, as it always was); a symbol is itself.
        let last = raw.lowercased()
        var key: Int
        var system = false
        var symbolic = false
        var globalSymbolic = false
        if last.utf8.count == 1, let mapped = layoutLock.withLock({ layoutMap[last] }) {
            key = mapped.key
            if mapped.shift { flags.insert(.maskShift) }
        } else if let known = named[last] ?? modifierCodes[last] {
            key = known
        } else if let base = shifted[last], let known = named[base] {
            key = known
            flags.insert(.maskShift)
        } else if let type = media[last] {
            key = Int(mediaBase) + type
            system = true
        } else if let resolved = symbolicResolver(last) {
            key = Int(resolved.key)
            flags.formUnion(resolved.flags)
            system = true
            symbolic = true
            globalSymbolic = symbolicHotKeys[last]?.isGlobal == true
        } else {
            return nil
        }
        for name in names.dropLast() {
            guard let flag = modifiers[name.lowercased()] else { return nil }
            flags.insert(flag)
        }
        return ResolvedChord(key: CGKeyCode(key), flags: flags, system: system, symbolic: symbolic, globalSymbolic: globalSymbolic)
    }

    /// `cmd+shift+s` → its key code and flags; nil when a part isn't a known key or modifier. A shifted symbol ("?",
    /// "cmd+?", "exclam") is its key with shift; a media key ("volumeup") is `mediaBase` plus its system key type.
    static func chord(_ text: String) -> (key: CGKeyCode, flags: CGEventFlags)? {
        resolveChord(text).map { ($0.key, $0.flags) }
    }

    /// A focus check can fail between events. Report the exact posted prefix without
    /// replacing the original reason or marking a refusal before the first key as sent.
    static func checkKeyboard(_ check: () throws -> Void, events: Int) throws {
        do { try check() }
        catch var error as HelperError {
            if events > 0 { error.events = (error.events ?? 0) + events }
            throw error
        }
    }

    /// Presses each chord in turn: to the app's process, or with `global` to the whole system as the person's own keyboard
    /// would (a global hotkey, Spotlight, Mission Control). Media keys and symbolic hotkeys default to the system.
    static func press(_ chords: [(key: CGKeyCode, flags: CGEventFlags)], pid: pid_t, global: Bool = false, hold: TimeInterval = 0.012,
                      gap: TimeInterval = 0.042, check: () throws -> Void, progress: () -> Void = {}) throws -> Int {
        try pressResolved(chords.map { ResolvedChord(key: $0.key, flags: $0.flags, system: $0.key >= mediaBase, symbolic: false) },
                          pid: pid, global: global, hold: hold, gap: gap, check: check, progress: progress)
    }

    static func usesSystemKeyboard(_ chord: ResolvedChord, global: Bool, processOnly: Bool) -> Bool {
        global || (!processOnly && (chord.system || chord.key >= mediaBase))
    }

    static func pressResolved(_ chords: [ResolvedChord], pid: pid_t, global: Bool = false, hold: TimeInterval = 0.012,
                              gap: TimeInterval = 0.042, processOnly: Bool = false,
                              afterChord: (ResolvedChord) -> Void = { _ in },
                              check: () throws -> Void, progress: () -> Void = {}) throws -> Int {
        var posted = 0
        var postedSystem = false
        defer { if postedSystem { HumanInputQuiet.noteSyntheticGlobal() } }
        let clock = ProcessInfo.processInfo
        var lastProgress = clock.systemUptime
        for (index, chord) in chords.enumerated() {
            try checkKeyboard(check, events: posted * 2)
            let system = usesSystemKeyboard(chord, global: global, processOnly: processOnly)
            func event(down: Bool) -> CGEvent? {
                if chord.key >= mediaBase { return mediaEvent(Int(chord.key - mediaBase), down: down) }
                let key = CGEvent(keyboardEventSource: system ? nil : source, virtualKey: chord.key, keyDown: down)
                if let modifier = modifierFlagsByCode[chord.key] {
                    key?.type = .flagsChanged
                    key?.flags = down ? chord.flags.union(modifier) : chord.flags.subtracting(modifier)
                } else {
                    key?.flags = chord.flags
                }
                return key
            }
            guard let down = event(down: true), let up = event(down: false) else { continue }
            func post(_ event: CGEvent) {
                if system {
                    postedSystem = true
                    event.post(tap: .cghidEventTap)
                } else {
                    event.postToPid(pid)
                }
            }
            do {
                post(down)
                defer { post(up) }
                let ends = clock.systemUptime + hold
                while clock.systemUptime < ends {
                    let now = clock.systemUptime
                    if now - lastProgress >= 1 { progress(); lastProgress = now }
                    let remaining = min(0.05, ends - now)
                    if remaining > 0 { Thread.sleep(forTimeInterval: remaining) }
                    // The deferred key-up also runs when a held key is interrupted.
                    if clock.systemUptime < ends { try checkKeyboard(check, events: (posted + 1) * 2) }
                }
            }
            posted += 1
            if index + 1 < chords.count || gap > 0 {
                Thread.sleep(forTimeInterval: index + 1 < chords.count ? gap : min(gap, 0.012))
            }
            if index + 1 < chords.count { afterChord(chord) }
        }
        return posted
    }

    /// A media key, exactly as the keyboard's own media keys send it.
    private static func mediaEvent(_ type: Int, down: Bool) -> CGEvent? {
        let flags = NSEvent.ModifierFlags(rawValue: down ? 0xa00 : 0xb00)
        let data = (type << 16) | ((down ? 0xa : 0xb) << 8)
        return NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
                                  subtype: 8, data1: data, data2: -1)?.cgEvent
    }

    /// Delay between synthetic unicode text events (seconds). Batched up to 16 UTF-16 units per event,
    /// so 1 ms keeps down/up ordering reliable in background `postToPid` while staying well under 0.13 ms/char.
    static let textEventDelay: TimeInterval = 0.001

    /// Splits text into segments separated by `\n` (kVK_Return) and `\t` (kVK_Tab) so control keys
    /// are delivered as real virtual key events while preserving surrogate pairs. Pure, so it is unit-tested.
    enum TypeSegment: Equatable {
        case text(String)
        case special(CGKeyCode)
    }

    static func typeSegments(_ text: String) -> [TypeSegment] {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        var segments: [TypeSegment] = []
        var current = ""
        for ch in normalized {
            if ch == "\n" {
                if !current.isEmpty { segments.append(.text(current)); current = "" }
                segments.append(.special(CGKeyCode(kVK_Return)))
            } else if ch == "\t" {
                if !current.isEmpty { segments.append(.text(current)); current = "" }
                segments.append(.special(CGKeyCode(kVK_Tab)))
            } else {
                current.append(ch)
            }
        }
        if !current.isEmpty { segments.append(.text(current)) }
        return segments
    }

    /// Types text as the characters themselves, whatever the keyboard layout. `\n` is sent as Return,
    /// `\t` as Tab, and unicode strings are attached only on keyDown (never duplicated on keyUp).
    /// Disables macOS automatic period substitution while typing space-containing text.
    /// Returns the UTF-16 units sent.
    static func type(_ text: String, pid: pid_t, global: Bool = false, check: () throws -> Void) throws -> Int {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        func sendAll() throws -> Int {
            let units = Array(normalized.utf16)
            var sent = 0, events = 0
            defer { if global && events > 0 { HumanInputQuiet.noteSyntheticGlobal() } }
            for segment in typeSegments(normalized) {
                switch segment {
                case .special(let keyCode):
                    let pressed = try press([(keyCode, [])], pid: pid, global: global, hold: 0.008, gap: 0.015, check: {
                        try checkKeyboard(check, events: events)
                    })
                    events += pressed * 2
                    sent += pressed
                case .text(let chunk):
                    let piece = Array(chunk.utf16)
                    var at = 0
                    while at < piece.count {
                        try checkKeyboard(check, events: events)
                        // Keep a surrogate pair in one event.
                        var end = min(at + 16, piece.count)
                        if end < piece.count, UTF16.isLeadSurrogate(piece[end - 1]) { end -= 1 }
                        let slice = Array(piece[at..<end])
                        for down in [true, false] {
                            guard let event = CGEvent(keyboardEventSource: global ? nil : source, virtualKey: 0, keyDown: down) else { continue }
                            event.flags = []
                            if down {
                                slice.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: $0.baseAddress) }
                            }
                            if global { event.post(tap: .cghidEventTap) } else { event.postToPid(pid) }
                            events += 1
                            Thread.sleep(forTimeInterval: textEventDelay)
                        }
                        sent += slice.count
                        at = end
                    }
                }
            }
            return min(sent, units.count)
        }
        guard normalized.contains(" ") else { return try sendAll() }
        return try PeriodSubstitutionGuard.shared.withDisabled(sendAll)
    }
}
