import AppKit
import ApplicationServices
import AuxComputerUseKit

/// The actuation role (`aux-computer-use --actuator`), a second fixed role beside the observer. The
/// daemon's native owner launches it with its own sandbox profile and admits only the commands below,
/// so the observer never gains a way to act.
///
/// NDJSON on stdin and stdout, like the observer. Every `act.*` command carries an `id` and is answered
/// by one `result` line; operations run one at a time, in order.
/// - `act.windows`: the windows Aux could act in (`windowId`, `pid`, `bundleId`, `app`, `title`, `bounds`,
///   `onScreen`, `minimized`).
/// - `act.snapshot {windowId, pid, bundleId, scope?, find?}`: that window's controls (`scope` "window", the
///   default) or its app's menu bar ("menu"), each with a `ref`, under a new snapshot id that replaces
///   the window's previous one of that scope. A secure field's value is left out
///   (`redacted: true`). A window snapshot attaches Aux to the window and starts its stream, and answers
///   `appWindows`, its app's windows. From protocol 3 one without `find` leaves out what is scrolled out
///   of view (`VisibleWalk`): the first few such controls come with `offscreen: true`, the rest are
///   counted in `outside`. A Chromium-based app is asked for its tree first (`askForTree`).
/// - `act.perform {snapshot, ref, action, bundleId, value?, cursor?}`: one action on one element of the
///   window's current snapshot. It is refused when the snapshot was replaced or released, the app or
///   window is gone or changed hands, the element no longer matches what the snapshot saw, the action
///   would type into a credential field, or the element doesn't support the action.
/// - `act.capture {windowId, pid, bundleId, maxEdge?, fresh?, knownFrame?, region?, marks?}`: a picture of that one window
///   with the ghost cursor on it. For the chat's live view, a JPEG of the newest frame of the window's live
///   stream, which starts when Aux attaches and makes macOS mark the window as shared. `fresh` (the agent
///   looking) takes a new one, sharp (`PictureFormat`), of a `region` when given, with `marks` drawn on it
///   (`CaptureMarks`). Needs Screen Recording (`screen-recording-required`).
/// - `act.pointer {snapshot, bundleId, kind, points, dx?, dy?, cursor?}`: one pointer gesture in the window of a
///   current window snapshot: `click`, `doubleClick`, `rightClick`, `move` or `scroll` at the first
///   point, or `drag` along them. Points are window points from the window's top-left corner.
/// - `act.keys {snapshot, bundleId, text? | keys?}`: types text, or presses key chords like `cmd+s`, in
///   that app. Text is refused while the app's focus is in a credential field.
/// - `act.permissions {show? | request?}`: `{accessibility, screenRecording, sheetVisible, names}`, whether macOS
///   lets the helper read and control apps and see their windows, and what this macOS calls each list. `show`
///   opens the "Enable Computer Use" sheet when one is missing; `request` (`accessibility` or `screenRecording`)
///   goes straight to that list in System Settings with the guide docked to its window, for a page that lists
///   the permissions itself (onboarding). Answered at once, never queued.
/// - `act.cancel {target}`: cancels a queued operation or stops posting pointer and keyboard input
///   between events. An Accessibility action already dispatched runs to its own result.
/// - `act.release`: forgets every snapshot, stops the stream and hides the ghost cursor and the working status.
/// After `act.perform`, `act.pointer` and `act.keys` the helper waits until the app has stopped posting
/// Accessibility notifications (`ChangeWatch`, `Settle`) and answers `activity` and `settled`; an app it
/// can't listen to gets the fixed wait and neither field. An action right after another in the same
/// window glides and presses at a quick pace (`CursorMotion.isBackToBack`).
/// - Unprompted `stop-requested {app}`: the user chose Stop in the menu-bar working status.
/// - `health`, `shutdown`. `cursor` drives the ghost cursor directly for the cursor check; the native
///   role does not admit it.
final class ActuatorAppDelegate: NSObject, NSApplicationDelegate {
    // The same helper can run behind an older signed owner which accepts only the commands of its version;
    // the owner names its version when it starts the helper.
    static let protocolVersion = version(for: ProcessInfo.processInfo.environment["AUX_ACTUATION_PROTOCOL"])
    static let newest = 6
    static func version(for environment: String?) -> Int {
        guard let environment, let version = Int(environment), (3...newest).contains(version) else { return 2 }
        return version
    }
    // Earlier protocol 6 owners validate their original set of request fields.
    #if AUX_RIG_START
    static let preserveFocus = protocolVersion >= 6
    static let afterDelta = protocolVersion >= 6
    #else
    static let preserveFocus = protocolVersion >= 6 && ProcessInfo.processInfo.environment["AUX_ACTUATION_PRESERVE_FOCUS"] == "1"
    static let afterDelta = protocolVersion >= 6 && ProcessInfo.processInfo.environment["AUX_ACTUATION_AFTER_DELTA"] == "1"
    #endif
    private let actuator = Actuator()
    private var signalSources: [DispatchSourceSignal] = []
    private var parentSource: DispatchSourceProcess?
    private var stopping = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        Output.onDisconnect = { [weak self] in self?.terminate("stdout-closed") }
        for signal in [SIGTERM, SIGINT] {
            Darwin.signal(signal, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: signal, queue: .main)
            source.setEventHandler { [weak self] in self?.terminate("signal") }
            source.resume()
            signalSources.append(source)
        }
        let parent = getppid()
        guard parent > 1 else { terminate("parent-exited"); return }
        let source = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .main)
        source.setEventHandler { [weak self] in self?.terminate("parent-exited") }
        source.resume()
        parentSource = source
        if getppid() != parent { terminate("parent-exited"); return }
        PointerInput.refreshKeyboardLayout()
        sendHealth()
        Thread.detachNewThread { [weak self] in
            while let line = readLine(strippingNewline: true) {
                self?.handle(line)
            }
            DispatchQueue.main.async { self?.terminate("stdin-closed") }
        }
    }

    func handle(_ line: String) {
        let text = line.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        guard let command = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? JSON,
              let name = command["command"] as? String else { return protocolError("Invalid command: expected one JSON object with a command") }
        switch name {
        case "health":
            DispatchQueue.main.async { self.sendHealth() }
        case "shutdown":
            DispatchQueue.main.async { self.terminate("shutdown") }
        case "cursor":
            DispatchQueue.main.async { self.cursor(command) }
        case "act.cancel":
            guard let id = Actuator.id(command["id"]), let target = Actuator.id(command["target"]) else { return protocolError("act.cancel requires id and target") }
            Output.send("result", ["id": id, "ok": true, "data": actuator.cancel(target)])
        case "act.permissions":
            // Answered at once, not queued behind an action: Settings asks while the agent may be working.
            guard let id = Actuator.id(command["id"]) else { return protocolError("act.permissions requires an act- id") }
            DispatchQueue.main.async {
                if let request = command["request"] as? String {
                    guard let permission = Permission(rawValue: request) else { return self.protocolError("act.permissions: unknown permission") }
                    ComputerUseAccess.request(permission)
                } else if command["show"] as? Bool == true { ComputerUseAccess.show() }
                Output.send("result", ["id": id, "ok": true, "data": ComputerUseAccess.status()])
            }
        case "act.windows", "act.snapshot", "act.readText", "act.perform", "act.capture", "act.pointer", "act.keys", "act.release":
            guard let id = Actuator.id(command["id"]) else { return protocolError("\(name) requires an act- id") }
            actuator.submit(name, id: id, command)
        case _ where Self.protocolVersion >= 6 && Actuator.protocol6.contains(name):
            guard let id = Actuator.id(command["id"]) else { return protocolError("\(name) requires an act- id") }
            actuator.submit(name, id: id, command)
        default:
            protocolError("Unknown command: \(name)")
        }
    }

    private func cursor(_ command: JSON) {
        let cursor = GhostCursor.shared
        let point: CGPoint? = {
            guard let x = (command["x"] as? NSNumber)?.doubleValue, let y = (command["y"] as? NSNumber)?.doubleValue else { return nil }
            return CGPoint(x: x, y: y)
        }()
        do {
            var extra: JSON = [:]
            switch command["action"] as? String {
            case "show":
                guard let id = (command["windowId"] as? NSNumber)?.uint32Value, id != 0 else { throw HelperError.usage("cursor show requires windowId") }
                try cursor.show(window: CGWindowID(id))
            case "move":
                guard let point else { throw HelperError.usage("cursor move requires x and y") }
                extra["durationMs"] = (try cursor.move(to: point) * 1000).rounded()
            case "press": try cursor.press(at: point)
            case "hide": cursor.hide()
            case "state": break
            default: throw HelperError.usage("cursor action must be show, move, press, hide or state")
            }
            Output.send("cursor", cursor.state.merging(extra) { $1 })
        } catch let error as HelperError {
            Output.send("cursor", ["error": error.json])
        } catch {
            Output.send("cursor", ["error": HelperError.failed(error.localizedDescription).json])
        }
    }

    private func protocolError(_ message: String) { Output.send("protocol-error", ["message": message]) }

    func health(state: String = "running") -> JSON {
        var health: JSON = [
            "state": state, "role": "actuator", "protocolVersion": Self.protocolVersion,
            "accessibilityTrusted": Permission.accessibility.granted, "screenRecordingTrusted": Permission.screenRecording.granted, "scopedSessions": true,
            "secureInput": Permissions.secureInput, "pid": Int(getpid()), "responsibleSelf": Responsibility.isSelf,
        ]
        if Self.preserveFocus { health["preserveFocus"] = true }
        if Self.afterDelta { health["afterDelta"] = true }
        if !Permission.accessibility.granted { health["message"] = Actuator.accessibilityRequired.message }
        return health
    }

    private func sendHealth() {
        guard !stopping else { return }
        Output.send("health", health())
    }

    func terminate(_ reason: String) {
        guard !stopping else { return }
        stopping = true
        parentSource?.cancel()
        parentSource = nil
        Output.log("actuator exiting (\(reason))")
        WindowStreams.shared.stop()
        WorkingStatus.shared.hide()
        ComputerUseAccess.close()
        Output.send("health", health(state: "stopped"))
        Output.flush()
        exit(0)
    }
}

/// Runs actuation operations on one serial queue and owns their snapshots and cancellation.
final class Actuator {
    static var accessibilityRequired: HelperError {
        HelperError(code: "accessibility-required",
                    message: "Aux Computer Use needs \(Permission.accessibility.title) to act in other apps. Turn on Aux Computer Use in System Settings › Privacy & Security › \(Permission.accessibility.title).")
    }
    /// A read's bounds: guards against an app with an unbounded or hung tree, not a cap on a big window (protocol 6 raised
    /// them tenfold, from 10,000 elements, 50,000 visited and 10 s). Visible reads retain a time budget.
    /// A protocol-6 search can finish a slow tree, reporting progress and responding to Stop.
    static let maxElements = 100_000, maxMenuElements = 100_000, maxVisited = 500_000, maxWalk: TimeInterval = 20
    static let maxValueBytes = 4 * 1024 * 1024
    static let scopes: Set<String> = ["window", "menu", "extras"]

    struct WindowScope: Hashable { let session: String; let window: CGWindowID }
    struct SnapshotScope: Hashable { let window: WindowScope; let kind: String }

    struct Snapshot {
        let id: String, pid: pid_t, bundleId: String, windowId: CGWindowID, window: AXUIElement, scope: String
        let session: String
        let focused: AXUIElement?
        let origin: CGRect?
        let windowSize: CGSize?
        var elements: [String: (element: AXUIElement, fingerprint: AXActions.Fingerprint)]
        var detachedEditor = false
        /// What each element walked could do, for the snapshot that replaces this one, and when it was asked.
        var abilities: [AXKey: Ability] = [:]
        var abilitiesAt: TimeInterval = 0
        /// How many notifications the app had posted when the read began (`ChangeWatch`); nil when it isn't listened to.
        var abilitiesSerial: Int? = nil
        var mutation = 0
        var outside = 0
        var valuesMode: String?
        var valueInline: Int?
        var continuation: WalkCursor?
        var find: String?
        /// The read's entries as walked (protocol 6), for `act.do` to find a control by name.
        var entries: [JSON] = []
        /// The entries the caller received, including any requested value previews, for `since`.
        var presentedEntries: [JSON] = []
    }

    typealias TableCell = (display: String?, search: String?)

    struct TableCacheEntry {
        let revision: String
        let pid: pid_t
        let contentSerial: Int
        let mutation: Int
        let headers: [String?]
        // A missing cell has not been read. A cell whose display is nil has been read and has no text.
        let rows: [Int: [TableCell?]]
        let columns: Int
    }

    struct TableRowIndexEntry {
        let pid: pid_t
        let contentSerial: Int
        let mutation: Int
        let rows: [AXKey: String]
    }

    /// The commands only an owner of protocol 6 admits.
    static let protocol6: Set<String> = ["act.do", "act.batch", "act.wait", "act.text", "act.window", "act.table", "act.clipboard", "act.open",
                                         "act.displays", "act.screen", "act.recognize", "act.system"]

    /// One queue per app: operations in one app run one at a time, in order, while another app's run beside them (until
    /// protocol 6 one queue held every app, so a slow read in one stalled an action in another). What no app owns
    /// (the window list, the clipboard, the screen) has its own queue. `act.release` waits for every queue.
    private var queues: [String: DispatchQueue] = [:] // under `lock`
    private let lock = NSLock()
    private let systemKeyboardLock = NSLock()
    static let pasteboardLock = NSLock()
    private var lastSkyFocus: [pid_t: (windowId: CGWindowID, serial: Int?)] = [:]
    private var pending: [String: String] = [:]
    private var cancelled: Set<String> = [], dispatchCounts: [String: Int] = [:]
    /// What the queues share, under `state`.
    let state = NSRecursiveLock()
    var snapshots: [String: Snapshot] = [:] // by snapshot ID
    var latestSnapshots: [SnapshotScope: String] = [:]
    private var observedEditorWindows: [pid_t: Set<CGWindowID>] = [:]
    /// Each replaced snapshot's window and kind (protocol 6): its id still names that window for a command that uses no ref.
    var retired: [String: SnapshotScope] = [:]
    var generation = 0
    var recognizeGeneration = 0, nextTextTarget = 0
    var frames: [WindowScope: (pid: pid_t, bundleId: String, capture: CapturedFrame)] = [:]
    private var treeAsked: [pid_t: Date] = [:] // each process asked for its tree, by when it launched
    private var catalystApps: [pid_t: (launched: Date, isCatalyst: Bool)] = [:]
    private var lastAction: (window: CGWindowID, end: TimeInterval)?
    /// Each element a read has named, by its lasting id (`u1`…), for as long as Aux is attached.
    var elementIds = ElementIds()
    /// Text recognised in a window's picture (`act.recognize`), by window, for `t…` targets.
    var textTargets: [WindowScope: TextTargets.Found] = [:]
    /// Per-process mutation counter incremented whenever Aux dispatches an action to that app.
    var mutations: [pid_t: Int] = [:]
    /// Cached whole-table reads keyed by table element, valid while ChangeWatch serial and `mutations[pid]` hold.
    var tableCache: [AXKey: TableCacheEntry] = [:]
    /// Cached per-table lowercase row text keyed by row element, accelerating repeat offscreen `find` walks.
    var tableRowIndex: [AXKey: TableRowIndexEntry] = [:]

    func locked<T>(_ body: () throws -> T) rethrows -> T {
        state.lock()
        defer { state.unlock() }
        return try body()
    }

    private func queue(for name: String, _ command: JSON) -> DispatchQueue {
        let key = (command["bundleId"] as? String).map { "app:" + $0 } ?? "shared"
        return lock.withLock {
            if let known = queues[key] { return known }
            let made = DispatchQueue(label: "dev.aux.computer-use.actuation.\(key)")
            queues[key] = made
            return made
        }
    }

    static func id(_ value: Any?) -> String? {
        guard let text = value as? String, text.hasPrefix("act-"), text.count <= 128 else { return nil }
        return text
    }

    func submit(_ name: String, id: String, _ command: JSON) {
        lock.withLock { pending[id] = name }
        queue(for: name, command).async { [self] in
            var reply: JSON = ["id": id]
            do {
                reply["ok"] = true
                reply["data"] = try runObservingActivation(name, id: id, command)
            } catch let error as HelperError {
                reply["ok"] = false
                reply["error"] = error.json
            } catch {
                reply["ok"] = false
                reply["error"] = HelperError.failed(error.localizedDescription).json
            }
            lock.withLock { pending[id] = nil; _ = cancelled.remove(id); dispatchCounts[id] = nil }
            Output.send("result", reply)
        }
    }

    // An app can come forward and relinquish focus between two samples. Remember the
    // activation event itself for the entire gesture, including fallback input and batches.
    private func runObservingActivation(_ name: String, id: String, _ command: JSON) throws -> JSON {
        guard ["act.pointer", "act.keys", "act.perform", "act.do", "act.batch", "act.text"].contains(name),
              let bundleId = command["bundleId"] as? String,
              NSWorkspace.shared.frontmostApplication?.bundleIdentifier != bundleId else {
            return try run(name, id: id, command)
        }
        let center = NSWorkspace.shared.notificationCenter
        let observed = ActivationRecord()
        let token = center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if app?.bundleIdentifier == bundleId { observed.record() }
        }
        defer { center.removeObserver(token) }
        var result = try run(name, id: id, command)
        if observed.activated || NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleId {
            result["targetActivated"] = true
        }
        return result
    }

    private final class ActivationRecord: @unchecked Sendable {
        private let lock = NSLock()
        private var value = false
        func record() { lock.withLock { value = true } }
        var activated: Bool { lock.withLock { value } }
    }

    func cancel(_ target: String) -> JSON {
        lock.withLock {
            guard let operation = pending[target] else { return ["cancelled": false, "dispatched": false, "unknown": true] }
            let wasDispatched = dispatchCounts[target] != nil
            // Input stops between events, and a batch or a wait between its steps; an Accessibility action already sent runs on.
            if wasDispatched && !["act.pointer", "act.keys", "act.batch", "act.wait", "act.system"].contains(operation) {
                return ["cancelled": false, "dispatched": true]
            }
            cancelled.insert(target)
            return ["cancelled": true, "dispatched": wasDispatched]
        }
    }

    func checkCancelled(_ id: String) throws {
        try lock.withLock {
            if cancelled.contains(id) {
                let message = dispatchCounts[id] != nil ? "Stopped posting input. Some input may have reached the app." : "Cancelled before it was dispatched."
                throw HelperError(code: "cancelled", message: message)
            }
        }
    }

    /// Process-targeted input checks the intended control. The daemon supplies
    /// credential authorization for text entry into secure fields.
    func checkInputAllowed(_ id: String) throws {
        try checkCancelled(id)
    }

    static let credentialRefused = HelperError(code: "credential-field", message: "This is a password or other protected field, and Aux didn't clear typing into it: it needs a value the user gave in the chat, their yes, or Full access.")

    // A batch shares one cancellation ID, but a failure belongs to just one step.
    func dispatchCount(_ id: String) -> Int { lock.withLock { dispatchCounts[id, default: 0] } }

    /// Marks an effect as dispatched before making the first call into the target.
    func beginDispatch(_ id: String) throws {
        try lock.withLock {
            if cancelled.contains(id) { throw HelperError(code: "cancelled", message: "Cancelled before it was dispatched.") }
            dispatchCounts[id, default: 0] += 1
        }
    }

    func run(_ name: String, id: String, _ command: JSON) throws -> JSON {
        try checkCancelled(id)
        switch name {
        case "act.windows":
            if let name = command["lookupApplication"] as? String { return ["applications": LiveApplications.candidates(name)] }
            return ["windows": listedWindows(bundleId: command["bundleId"] as? String)]
        case "act.snapshot": return try snapshot(command, requestId: id)
        case "act.readText": return try readText(command)
        case "act.perform": return try perform(id: id, command)
        case "act.capture": return try capture(command)
        case "act.pointer": return try pointer(id: id, command)
        case "act.keys": return try keys(id: id, command)
        case "act.do": return try doAction(id: id, command)
        case "act.batch": return try batch(id: id, command)
        case "act.wait": return try wait(id: id, command)
        case "act.text": return try text(id: id, command)
        case "act.window": return try window(id: id, command)
        case "act.table": return try table(id: id, command)
        case "act.clipboard": return try Clipboard.run(command)
        case "act.open": return try open(id: id, command)
        case "act.displays":
            let snap = Displays.snapshot()
            var result: JSON = ["displays": snap.entries]
            if let cursorDisplay = snap.cursorDisplay { result["cursorDisplay"] = cursorDisplay }
            return result
        case "act.screen": return try screen(command)
        case "act.recognize": return try recognize(command)
        case "act.system": return try system(id: id, command)
        default:
            // Whatever is still running in another app's queue finishes first, as it did behind the one queue.
            let others = lock.withLock { Array(queues.values) }
            for other in others where other.label != DispatchQueue.currentLabel { other.sync {} }
            if let session = command["sessionScope"] as? String {
                locked {
                    snapshots = snapshots.filter { $0.value.session != session }
                    latestSnapshots = latestSnapshots.filter { $0.key.window.session != session }
                    retired = retired.filter { $0.value.window.session != session }
                    frames = frames.filter { $0.key.session != session }
                    textTargets = textTargets.filter { $0.key.session != session }
                    elementIds.release(session: session)
                    let active = Set(snapshots.values.map(\.pid))
                    tableCache = tableCache.filter { active.contains($0.value.pid) }
                    tableRowIndex = tableRowIndex.filter { active.contains($0.value.pid) }
                }
                ChangeWatch.shared.detach(scope: session)
                DispatchQueue.main.sync { WorkingStatus.shared.release(scope: session) }
                return ["released": true]
            }
            locked {
                snapshots.removeAll()
                latestSnapshots.removeAll()
                retired.removeAll()
                frames.removeAll()
                textTargets.removeAll()
                mutations.removeAll()
                tableCache.removeAll()
                tableRowIndex.removeAll()
                observedEditorWindows.removeAll()
                elementIds = ElementIds()
                lastAction = nil
                lastSkyFocus.removeAll()
                catalystApps.removeAll()
            }
            ChangeWatch.shared.detachAll()
            WindowStreams.shared.stop()
            DispatchQueue.main.sync { WorkingStatus.shared.hide() }
            return ["released": true]
        }
    }

    /// How long one Accessibility question waits for an app's answer (the helper's own messaging timeout).
    static let answerWait: Float = 0.4

    static func unresponsive(_ app: NSRunningApplication, sent: Bool = false) -> HelperError {
        let name = app.localizedName ?? app.bundleIdentifier ?? "The app"
        var error = HelperError(code: "app-unresponsive", message: sent
            ? "\(name) took the action but didn't answer within \(answerWait) s: it is busy or hung and may still apply it. Look again before repeating it."
            : "\(name) isn't answering Accessibility (busy or hung). A picture, the pointer and keys still reach it; ask again in a moment.")
        error.reason = sent ? "sent" : "not-asked"
        return error
    }

    /// The running app behind `pid`, only when it is `bundleId` and Aux may act in it.
    static func scopedApp(pid: pid_t, bundleId: String) throws -> NSRunningApplication {
        guard AXIsProcessTrusted() else {
            ComputerUseAccess.ask(for: .accessibility)
            throw accessibilityRequired
        }
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
            throw HelperError(code: "stale-target", message: "That app is no longer running. Take a new snapshot.")
        }
        guard app.bundleIdentifier == bundleId else { throw HelperError(code: "app-scope", message: "That window belongs to another app than \(bundleId).") }
        if pid == getpid() || AXActions.refusedBundles.contains(bundleId) {
            throw HelperError(code: "refused", message: "Aux never acts in \(app.localizedName ?? bundleId).")
        }
        return app
    }

    func listedWindows(pid: pid_t? = nil, bundleId: String? = nil) -> [JSON] {
        let windows = Windows.list(pid: pid, bundleId: bundleId)
        if let editor = windows.first(where: { $0["detachedEditor"] as? Bool == true }),
           let editorPID = editor["pid"] as? Int, let id = editor["windowId"] as? Int {
            _ = locked { observedEditorWindows[pid_t(editorPID), default: []].insert(CGWindowID(id)) }
        }
        return windows
    }

    func snapshot(_ command: JSON, requestId: String) throws -> JSON {
        guard let windowId = (command["windowId"] as? NSNumber)?.uint32Value, windowId > 0,
              let pid = (command["pid"] as? NSNumber)?.int32Value, pid > 0,
              let bundleId = command["bundleId"] as? String else { throw HelperError.usage("act.snapshot requires windowId, pid and bundleId") }
        let app = try Self.scopedApp(pid: pid, bundleId: bundleId)
        let scope = command["scope"] as? String ?? "window"
        let v6 = ActuatorAppDelegate.protocolVersion >= 6
        guard Self.scopes.contains(scope), scope != "extras" || v6 else { throw HelperError.usage("scope must be window or menu") }
        let session = command["sessionScope"] as? String ?? ""
        // A read `act.do` makes for itself replaces only its own last one, never the read the agent is working from.
        let key = SnapshotScope(window: WindowScope(session: session, window: windowId), kind: command[Self.ownRead] as? Bool == true ? scope + ":do" : scope)
        let detachment = v6 && scope == "window" ? AX.detachedEditor(pid: pid) : nil
        let editor = detachment?.windowID == windowId ? detachment : nil
        let asked = editor == nil && askForTree(app)
        var ordinary: AXUIElement?
        if editor == nil {
            // A timed-out window list already proves the app is busy. Probing its role would wait a second time.
            var list: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &list)
            if status == .cannotComplete { throw Self.unresponsive(app) }
            ordinary = AXActions.window(windowId, pid: pid, windows: list as? [AXUIElement] ?? [])
        }
        let wasEditor = locked { observedEditorWindows[pid]?.contains(windowId) == true }
        // A previously announced editor cannot rebind to a window chosen only by its rectangle after it closes.
        guard let window = editor?.element ?? ordinary,
              !wasEditor || editor != nil || AXActions.windowId(of: window) == windowId else {
            // Distinguish a busy app from a closed window after the normal lookup, without another round trip on a live app.
            var role: CFTypeRef?
            if AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXRoleAttribute as CFString, &role) == .cannotComplete {
                throw Self.unresponsive(app)
            }
            throw HelperError(code: "window-unavailable", message: "Window \(windowId) of \(app.localizedName ?? bundleId) has no matching Accessibility window.")
        }
        // The menu bar's own menus ("menu") and the status items an app puts at its right end ("extras") are read like a
        // window's controls, by their items.
        let menu = scope != "window"
        let application = AXUIElementCreateApplication(pid)
        func appFocusedControl() -> AXUIElement? { AXActions.attribute(application, kAXFocusedUIElementAttribute) }
        func windowOwns(_ element: AXUIElement) -> Bool { AX.belongsToWindow(element, window: window, pid: pid, windowID: windowId) }
        func windowHasFocus() -> Bool {
            guard !menu else { return false }
            let focusedWindow: AXUIElement? = AXActions.attribute(application, kAXFocusedWindowAttribute)
            return AX.keyboardFocusMatches(focusedWindow, window: window, allowRelated: v6, focused: appFocusedControl, owns: windowOwns)
        }
        func focusInWindow() -> AXUIElement? {
            windowHasFocus() ? appFocusedControl() : nil
        }
        let focused = editor?.element ?? focusInWindow()
        func isFrontWindow() -> Bool {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && windowHasFocus()
        }
        let keyboardFocus: KeyboardFocus? = v6 && !menu && editor == nil ? (focused, { element in
            windowOwns(element) && focusInWindow().map { CFEqual($0, element) } == true
        }, {
            guard isFrontWindow(), let editor = AX.distinctTextFocus(AX.focusedElement(), from: focused, inWindow: windowOwns),
                  let current = AX.focusedElement(), CFEqual(current, editor), isFrontWindow() else { return nil }
            return editor
        }) : nil
        var roots = [window]
        if menu {
            let attribute = scope == "extras" ? "AXExtrasMenuBar" : kAXMenuBarAttribute
            guard let bar: AXUIElement = AXActions.attribute(application, attribute) else {
                throw HelperError(code: "window-unavailable", message: "\(app.localizedName ?? bundleId) has no \(scope == "extras" ? "menu bar extras" : "menu bar") Aux can read.")
            }
            let items: [AXUIElement] = AXActions.attribute(bar, kAXChildrenAttribute) ?? []
            // The Apple menu (Sleep, Restart, Log Out, Force Quit) is the Mac's: read with the app's menus when asked
            // (`appleMenu`, protocol 6), as a person opens it from any app.
            roots = scope == "extras" || (v6 && command["appleMenu"] as? Bool == true) ? items : Array(items.dropFirst())
        } else if v6 && editor == nil {
            // Surface app-level open context menus and SwiftUI/AppKit popovers attached directly to AXApplication.
            if let appChildren: [AXUIElement] = AXActions.attribute(application, kAXChildrenAttribute) {
                for child in appChildren {
                    guard !CFEqual(child, window) else { continue }
                    let childRole = AX.string(child, kAXRoleAttribute)
                    if childRole == "AXMenu" || childRole == "AXPopover" {
                        roots.append(child)
                    }
                }
            }
        }
        let id = locked { generation += 1; return "s\(generation)" }
        let origin = editor?.bounds ?? AXActions.frame(of: window)
        let windowSize = menu ? nil : (editor?.bounds ?? AXActions.windowBounds(CGWindowID(windowId), pid: pid))?.size
        var previous: Snapshot?
        if let cursor = command["resumeSnapshot"] as? String {
            guard let saved = locked({ cursor == latestSnapshots[key] ? snapshots[cursor] : nil }), saved.pid == pid, saved.bundleId == bundleId, saved.continuation != nil else {
                throw HelperError(code: "stale-snapshot", message: "This page cursor expired. Read the window again.")
            }
            previous = saved
        }
        let find = previous?.find ?? command["find"] as? String
        // What is left out must stay findable, and only an owner of protocol 3 admits `find`.
        let visibleOnly = !menu && find == nil && ActuatorAppDelegate.protocolVersion >= 3
        // The rows of a long table that are scrolled away are left out for every owner: an app builds each on being
        // asked, and four hundred of them took two seconds a read and were cut off part way. They are scrolled to,
        // or found with the app's own search; an owner that admits `find` searches them too.
        let rowsShown = !menu && find == nil
        ChangeWatch.shared.attach(pid: pid, scope: session)
        let replaced = locked { latestSnapshots[key].flatMap { snapshots[$0] } }
        let known = Self.knownAbilities(replaced.flatMap { $0.pid == pid ? $0 : nil }, now: ProcessInfo.processInfo.systemUptime)
        let serial = ChangeWatch.shared.serial(pid: pid)
        let valuesMode = command["values"] as? String
        let valueInline = (command["valueInline"] as? NSNumber)?.intValue
        let since = v6 ? (command["since"] as? String).flatMap { wanted in
            locked { wanted == latestSnapshots[key] ? snapshots[wanted] : nil }
        } : nil
        let mutation = locked { mutations[pid] ?? 0 }
        let sameFocus: (AXUIElement?, AXUIElement?) -> Bool = { left, right in
            switch (left, right) {
            case (nil, nil): return true
            case (let l?, let r?): return CFEqual(l, r)
            default: return false
            }
        }
        // When nothing in the process changed since `since` (zero Aux mutations, zero ChangeWatch notifications,
        // identical window geometry and keyboard focus), reuse the prior read without walking the AX tree again.
        // An explicit refresh must see silent AX changes. Keep its delta base for the reply below.
        let catalyst = v6 && !menu && editor == nil && isCatalyst(app)
        if v6, command["fresh"] as? Bool != true, !menu, editor == nil, find == nil, previous == nil, !asked, let since, !since.detachedEditor,
           since.pid == pid, CFEqual(since.window, window), since.find == nil, since.continuation == nil,
           since.mutation == mutation, since.abilitiesSerial != nil, since.abilitiesSerial == serial,
           since.origin == origin, since.windowSize == windowSize,
           sameFocus(since.focused, focused), since.valuesMode == valuesMode, since.valueInline == valueInline {
            let snapshot = Snapshot(id: id, pid: pid, bundleId: bundleId, windowId: CGWindowID(windowId), window: window, scope: scope, session: session, focused: focused,
                origin: origin, windowSize: windowSize, elements: since.elements, abilities: since.abilities, abilitiesAt: since.abilitiesAt, abilitiesSerial: serial,
                mutation: mutation, outside: since.outside, valuesMode: valuesMode, valueInline: valueInline, continuation: nil, find: nil,
                entries: since.entries, presentedEntries: since.presentedEntries)
            locked {
                if let prior = latestSnapshots.updateValue(id, forKey: key) { snapshots[prior] = nil; retired[prior] = key }
                snapshots[id] = snapshot
            }
            let name = app.localizedName ?? bundleId
            let onScreen = GhostCursor.info(CGWindowID(windowId)) != nil
            if command["showWorkingStatus"] as? Bool != false {
                DispatchQueue.main.async {
                    WorkingStatus.shared.show(app: name, requestId: requestId, scope: session)
                    if onScreen { try? WorkingStatus.shared.showCursor(window: windowId, scope: session) }
                }
            }
            var result: JSON = ["snapshot": id, "scope": scope, "windowId": Int(windowId), "pid": Int(pid), "bundleId": bundleId,
                                "app": name, "title": AX.string(window, kAXTitleAttribute) as Any, "onScreen": onScreen,
                                "delta": true, "since": since.id, "changed": [JSON](), "removed": [String](), "moved": [[String]](),
                                "unchanged": since.presentedEntries.count, "appActive": app.isActive]
            if catalyst { result["catalyst"] = true }
            if let origin { result["size"] = [Int(origin.width), Int(origin.height)] }
            if since.outside > 0 { result["outside"] = since.outside }
            result["appWindows"] = listedWindows(pid: pid)
            return result
        }
        var lastProgress = ProcessInfo.processInfo.systemUptime
        let progress: (Int) -> Void = { count in
            guard v6 else { return }
            let now = ProcessInfo.processInfo.systemUptime
            guard now - lastProgress >= 1 else { return }
            lastProgress = now
            Output.send("progress", ["id": requestId, "elements": count])
        }
        let read = { (known: [AXKey: Ability]) throws -> Walk in
            let deadline: Date? = v6 && find?.isEmpty == false ? nil : Date().addingTimeInterval(Self.maxWalk)
            return try self.indexedWalk(pid: pid, continuing: previous != nil) { lookup in
                let walked = Self.walk(roots, continuing: previous?.continuation, menu: menu, origin: menu ? nil : origin?.origin,
                    find: find, visibleOnly: visibleOnly, rowsShown: rowsShown, known: known, windowButtons: v6, tables: v6,
                    catalyst: catalyst, keyboardFocus: keyboardFocus, editorRoot: editor != nil, cachedRowIndex: lookup, deadline: deadline,
                    stopped: { (try? self.checkCancelled(requestId)) == nil }, progress: progress)
                try self.checkCancelled(requestId)
                return walked
            }
        }
        var walk = try read(known)
        // Detect both genuinely sparse trees and Electron/Chromium windows whose chrome has >=5 buttons
        // but whose embedded AXWebArea hasn't populated yet (or Catalyst windows exposing only window-chrome buttons).
        // Wake immediately on ChangeWatch notifications instead of burning fixed 250ms Thread.sleep loops.
        func needsTree(_ read: Walk) -> Bool {
            if read.truncated != nil { return false }
            if read.candidates < Self.sparseTree || read.hasEmptyWebArea { return true }
            return catalyst && read.elements.allSatisfy { ($0["role"] as? String) == "AXButton" }
        }
        func waitForTree(_ prior: Walk) throws -> Bool {
            let before = ChangeWatch.shared.serial(pid: pid)
            let arrived: Bool
            if let before {
                arrived = ChangeWatch.shared.waitForActivity(pid: pid, after: before, timeout: Self.treeWait)
            } else {
                Thread.sleep(forTimeInterval: Self.treeWait)
                arrived = true
            }
            try checkCancelled(requestId)
            return arrived
        }
        if asked && previous == nil {
            // The app took the switch just now and builds its tree in the background.
            for attempt in 0..<Self.treeLooks where needsTree(walk) {
                let arrived = try waitForTree(walk)
                walk = try read(known)
                if !arrived && !walk.hasEmptyWebArea && attempt >= 0 { break }
            }
        }
        if v6, !menu, editor == nil, previous == nil, needsTree(walk), enhance(app) {
            // Some apps (older Electron, a few cross-platform toolkits) build a tree only for an assistive app that says so.
            for attempt in 0..<Self.treeLooks where needsTree(walk) {
                let arrived = try waitForTree(walk)
                walk = try read([:])
                // Native canvas windows that post zero AX activity after AXEnhancedUserInterface have nothing more to emit.
                if !arrived && !walk.hasEmptyWebArea && attempt >= 0 { break }
            }
        }
        let truncated = walk.truncated
        // Each control's lasting id (protocol 6): the same element keeps it from read to read, so a step can name it
        // without a new read, and a read can say only what changed.
        if v6 {
            locked {
                for index in walk.elements.indices {
                    guard let ref = walk.elements[index]["ref"] as? String, let target = walk.refs[ref] else { continue }
                    walk.elements[index]["id"] = elementIds.id(for: target.element, pid: pid, role: target.fingerprint.role, session: session, window: CGWindowID(windowId))
                }
            }
        }
        let shownElements = v6 ? Self.shapeValues(walk.elements, mode: valuesMode, inline: valueInline) : walk.elements
        let snapshot = Snapshot(id: id, pid: pid, bundleId: bundleId, windowId: CGWindowID(windowId), window: window, scope: scope, session: session, focused: focused,
            origin: origin, windowSize: windowSize, elements: walk.refs, detachedEditor: editor != nil, abilities: walk.abilities, abilitiesAt: ProcessInfo.processInfo.systemUptime,
            abilitiesSerial: serial, mutation: mutation, outside: walk.outside, valuesMode: valuesMode, valueInline: valueInline,
            continuation: ActuatorAppDelegate.protocolVersion >= 5 && !menu && truncated != nil ? walk.cursor : nil, find: find, entries: v6 ? walk.elements : [],
            presentedEntries: v6 ? shownElements : [])
        locked {
            if let prior = latestSnapshots.updateValue(id, forKey: key), let replaced = snapshots.removeValue(forKey: prior), !replaced.detachedEditor {
                retired[prior] = key
            }
            snapshots[id] = snapshot
            if editor != nil { observedEditorWindows[pid, default: []].insert(windowId) }
        }
        let name = app.localizedName ?? bundleId
        let onScreen = editor != nil || GhostCursor.info(CGWindowID(windowId)) != nil
        if command["showWorkingStatus"] as? Bool != false {
            DispatchQueue.main.async {
                WorkingStatus.shared.show(app: name, requestId: requestId, scope: session)
                // The cursor shows as soon as Aux attaches, so the user sees where it is before it acts.
                if onScreen, editor == nil { try? WorkingStatus.shared.showCursor(window: windowId, scope: session) }
            }
        }
        let title: String? = editor == nil ? AX.string(window, kAXTitleAttribute) : Windows.editorTitle
        var result: JSON = ["snapshot": id, "scope": scope, "windowId": Int(windowId), "pid": Int(pid), "bundleId": bundleId,
                            "app": app.localizedName ?? bundleId, "title": title as Any,
                            "onScreen": onScreen, "appActive": app.isActive]
        if catalyst { result["catalyst"] = true }
        if editor != nil { result["detachedEditor"] = true }
        if let since, since.pid == pid, CFEqual(since.window, window) {
            let delta = Self.delta(from: since.presentedEntries, to: shownElements)
            result["delta"] = true
            result["since"] = since.id
            result["changed"] = delta.changed
            result["removed"] = delta.removed
            result["moved"] = delta.moved
            result["unchanged"] = delta.unchanged
        } else {
            result["elements"] = shownElements
        }
        if let find { result["find"] = find }
        if previous != nil { result["continued"] = true }
        if !menu, let origin { result["size"] = [Int(origin.width), Int(origin.height)] }
        if let truncated {
            result["truncated"] = truncated
            if !menu && ActuatorAppDelegate.protocolVersion >= 5 { result["cursor"] = id }
        }
        if walk.outside > 0 { result["outside"] = walk.outside }
        // The app's own windows, so a sheet or window an action opened is seen without listing every app's.
        if !menu { result["appWindows"] = listedWindows(pid: pid) }
        return result
    }

    /// What the elements of the read being replaced could do, for the next read to reuse. An app Aux listens to says
    /// which elements changed: everything else is reused however long ago it was asked and whatever was done since.
    /// One it can't listen to keeps the old rule: only from a read of the last few seconds with no action since.
    static func knownAbilities(_ replaced: Snapshot?, now: TimeInterval) -> [AXKey: Ability] {
        guard let replaced else { return [:] }
        if let serial = replaced.abilitiesSerial, let changed = ChangeWatch.shared.changed(pid: replaced.pid, since: serial) {
            return replaced.abilities.filter { !changed.contains($0.key) }
        }
        return now - replaced.abilitiesAt <= abilitiesKeep ? replaced.abilities : [:]
    }

    /// Asks an app that still reads as empty to build its tree for an assistive app (`AXEnhancedUserInterface`), once
    /// per process. → whether it took the switch.
    private var enhanced: Set<pid_t> = []
    private func enhance(_ app: NSRunningApplication) -> Bool {
        let pid = app.processIdentifier
        guard locked({ enhanced.insert(pid).inserted }) else { return false }
        return AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) == .success
    }

    private func isCatalyst(_ app: NSRunningApplication) -> Bool {
        let pid = app.processIdentifier, launched = app.launchDate ?? .distantPast
        if let cached = locked({ catalystApps[pid] }), cached.launched == launched { return cached.isCatalyst }
        let flag = AX.isCatalyst(AXUIElementCreateApplication(pid))
        locked {
            if catalystApps.count > 64 {
                catalystApps = catalystApps.filter { NSRunningApplication(processIdentifier: $0.key)?.isTerminated == false }
            }
            catalystApps[pid] = (launched, flag)
        }
        return flag
    }

    /// Marks a read the helper makes for one of its own commands (`act.do`); the owner admits no such field from the daemon.
    static let ownRead = "_ownRead"
    static let treeLooks = 4, sparseTree = 5, treeWait: TimeInterval = 0.25
    static let abilitiesKeep: TimeInterval = 5
    /// Controls whose value is a text a person reads or writes at length, and how much of it a snapshot carries:
    /// a guard against an app answering with an unbounded value, not a cap on a document. A value cut short says so
    /// (`valueCut`).
    static let longTextRoles: Set<String> = ["AXTextArea", "AXTextField", "AXStaticText"], maxLongText = 1_000_000
    /// How much of a control's value a snapshot carries, at every protocol: the daemon compares and counts the
    /// value it is given, and shortens a long one for display itself; `act.readText` pages past this limit.
    static func valueLimit(role: String) -> Int { longTextRoles.contains(role) ? maxLongText : maxShortValue }
    /// Any other control's value (a cell's, a pop-up's, a slider's): was 500 characters until protocol 6.
    static let maxShortValue = 100_000, maxLabel = 10_000

    /// What a control's label element says: its text, as a person would read it beside the control.
    static func labelText(_ value: Any?) -> String? {
        guard let value, CFGetTypeID(value as AnyObject) == AXUIElementGetTypeID() else { return nil }
        let element = value as! AXUIElement
        let text = AX.string(element, kAXValueAttribute) ?? AX.string(element, kAXTitleAttribute)
        return text.map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxLabel)) }.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// An action was sent to `pid`: increment its mutation counter, drop cached table reads, and clear abilities if unwatched.
    /// An app Aux listens to says itself what changed (`knownAbilities`), so its reads keep what they knew.
    func forgetAbilities(pid: pid_t) {
        ChangeWatch.shared.noteAction(pid: pid)
        locked {
            mutations[pid, default: 0] += 1
            tableCache = tableCache.filter { $0.value.pid != pid }
            tableRowIndex = tableRowIndex.filter { $0.value.pid != pid }
            guard !ChangeWatch.shared.watching(pid: pid) else { return }
            for key in snapshots.keys where snapshots[key]?.pid == pid { snapshots[key]?.abilities = [:] }
        }
    }

    /// Asks a Chromium-based app for its Accessibility tree, once per process: such an app builds one only
    /// when asked, and without it its window reads as nearly empty. `AXManualAccessibility` is Electron's
    /// own switch, which any other app refuses. `AXEnhancedUserInterface` is never set: it changes how
    /// other tools move the app's windows, so it is asked for only when a read still finds next to nothing (`enhance`,
    /// protocol 6). → whether the app took the switch just now.
    private func askForTree(_ app: NSRunningApplication) -> Bool {
        let pid = app.processIdentifier, launched = app.launchDate ?? .distantPast
        let ask = locked {
            guard treeAsked[pid] != launched else { return false }
            treeAsked = treeAsked.filter { NSRunningApplication(processIdentifier: $0.key)?.isTerminated == false }
            treeAsked[pid] = launched
            return true
        }
        guard ask else { return false }
        return AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
    }

    /// `⌘⇧S` for a menu item with a key equivalent.
    static func shortcut(character: String?, modifiers: Int) -> String? {
        guard let character, !character.isEmpty else { return nil }
        return (modifiers & 4 != 0 ? "⌃" : "") + (modifiers & 2 != 0 ? "⌥" : "") + (modifiers & 1 != 0 ? "⇧" : "") + (modifiers & 8 == 0 ? "⌘" : "") + character.uppercased()
    }

    /// One walk's findings: the controls as answered, each one's element by ref, why it stopped short,
    /// how many controls out of view were left out, and what every element asked could do.
    struct WalkNode {
        let element: AXUIElement
        let depth: Int
        let path: String
        let clip: CGRect?
        let tableKey: AXKey?
    }

    enum WalkStep {
        case enter(WalkNode)
        case leave(AXKey)
    }

    struct WalkCursor {
        var pending: [WalkStep]
        var ancestors: Set<AXKey> = []
        // AX tables can expose the same cells through both their rows and their columns.
        var searched: Set<AXKey> = []
    }

    struct Walk {
        var cursor = WalkCursor(pending: [])
        var elements: [JSON] = []
        var refs: [String: (element: AXUIElement, fingerprint: AXActions.Fingerprint)] = [:]
        var truncated: String?
        var outside = 0
        var candidates = 0
        var hasEmptyWebArea = false
        var abilities: [AXKey: Ability] = [:]
        var tableRows: [AXKey: [AXKey: String]] = [:]
    }

    struct WalkIO {
        var read: (AXUIElement, [String]) -> [String: Any]
        var labelText: (Any?) -> String?
        var offered: (AXUIElement, String?) -> [String]
        var childrenAttribute: (AXUIElement, String) -> [AXUIElement]?
        var offeredFor: ((AXUIElement, String?, String?, Bool) -> [String])? = nil
        var fallbackText: ((AXUIElement) -> String?)? = nil
        var isSystemSymbol: (String) -> Bool = AX.liveIsSystemSymbol

        func actions(for element: AXUIElement, role: String?, subrole: String?, labelled: Bool) -> [String] {
            if let offeredFor { return offeredFor(element, role, subrole, labelled) }
            return offered(element, role)
        }

        static let live = WalkIO(
            read: { AXActions.read($0, $1) },
            labelText: { Actuator.labelText($0) },
            offered: { AXActions.offered($0, role: $1) },
            childrenAttribute: { AXActions.attribute($0, $1) },
            offeredFor: { AXActions.offered($0, role: $1, subrole: $2, labelled: $3) },
            fallbackText: { AX.fallbackText(of: $0) },
            isSystemSymbol: AX.liveIsSystemSymbol
        )
    }

    typealias KeyboardFocus = (reported: AXUIElement?, stillInWindow: (AXUIElement) -> Bool, systemTextFocus: () -> AXUIElement?)

    typealias RowLookup = (AXUIElement) -> [AXKey: String]?

    /// Searches and waits share only complete row text. Match candidates are always read live.
    /// Never publish a partial walk, or rows read across an app change or an Aux action.
    func indexedWalk(pid: pid_t, continuing: Bool = false, reuse: Bool = true,
                     serial: @escaping (pid_t) -> Int? = ChangeWatch.shared.contentSerial,
                     read: (RowLookup?) throws -> Walk) rethrows -> Walk {
        guard let before = serial(pid) else { return try read(nil) }
        let mutation = locked { mutations[pid] ?? 0 }
        let lookup: RowLookup = { [self] table in
            guard before == serial(pid) else { return nil }
            return locked {
                guard let entry = tableRowIndex[AXKey(element: table)], entry.pid == pid,
                      entry.contentSerial == before, entry.mutation == (mutations[pid] ?? 0) else { return nil }
                return entry.rows
            }
        }
        let walk = try read(reuse ? lookup : nil)
        guard walk.truncated == nil, walk.cursor.pending.isEmpty, !continuing, !walk.tableRows.isEmpty, before == serial(pid) else { return walk }
        locked {
            guard mutation == (mutations[pid] ?? 0) else { return }
            if tableRowIndex.count >= 8 { tableRowIndex.removeAll() }
            for (key, rows) in walk.tableRows where !rows.isEmpty {
                tableRowIndex[key] = TableRowIndexEntry(pid: pid, contentSerial: before, mutation: mutation, rows: rows)
            }
        }
        return walk
    }

    static func searchWords(_ query: String?) -> [Substring] {
        let parts = (query ?? "").lowercased().split(whereSeparator: \.isWhitespace)
        let words = parts.filter { $0 != "|" }
        return words.isEmpty ? parts : words
    }

    /// `visibleOnly` leaves out what is scrolled out of view (`VisibleWalk`), `rowsShown` only the scrolled-away rows
    /// of a long table or list; `known` is what the elements of the snapshot being replaced could do.
    static func walk(_ roots: [AXUIElement], continuing: WalkCursor? = nil, menu: Bool, origin: CGPoint?, find: String?, visibleOnly: Bool = false, rowsShown: Bool = false,
                     known: [AXKey: Ability] = [:], windowButtons: Bool = false, tables: Bool = false, catalyst: Bool = false, io: WalkIO = .live,
                     keyboardFocus: KeyboardFocus? = nil, editorRoot: Bool = false,
                     cachedRowIndex: RowLookup? = nil, firstRowMatching: (([JSON]) -> Bool)? = nil,
                     deadline: Date? = Date().addingTimeInterval(Actuator.maxWalk), stopped: () -> Bool = { false },
                     progress: ((Int) -> Void)? = nil) -> Walk {
        let maxElements = menu ? maxMenuElements : maxElements
        let words = searchWords(find)
        let twoPhase = !words.isEmpty && !visibleOnly
        var walk = Walk()
        var visited = 0, offscreen = 0
        let menuNames = menu ? [kAXMenuItemCmdCharAttribute, kAXMenuItemCmdModifiersAttribute, kAXMenuItemMarkCharAttribute] : []
        let filterNames = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                           kAXValueAttribute, kAXPlaceholderValueAttribute, kAXChildrenAttribute, kAXTitleUIElementAttribute] + menuNames
        // AppKit NSTableView AXCell proxies materialize cell views separately on AXDescription, AXTitleUIElement, and
        // AXChildren. Deferring AXDescription/AXTitleUIElement for child-bearing AXCells avoids 3x view materialization.
        let cellFilterNames = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute,
                               kAXValueAttribute, kAXPlaceholderValueAttribute, kAXChildrenAttribute] + menuNames
        let deferredCellNames = [kAXDescriptionAttribute, kAXTitleUIElementAttribute]
        let clipFrameNames = [kAXPositionAttribute, kAXSizeAttribute]
        let stateNames = [kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXDisclosingAttribute]
        let hydrateNames = clipFrameNames + stateNames + [kAXURLAttribute]
        let allNames = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
                        kAXPlaceholderValueAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXDisclosingAttribute,
                        kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute, kAXTitleUIElementAttribute, kAXURLAttribute] + menuNames
        func searchText(_ role: String, _ fingerprint: AXActions.Fingerprint, _ placeholder: String?, _ label: String?, _ symbol: String?, _ secure: Bool, _ value: String?) -> String {
            [role, fingerprint.subrole, fingerprint.title, fingerprint.description, fingerprint.identifier, placeholder, label, symbol, secure ? nil : value]
                .compactMap { $0 }.joined(separator: " ").lowercased()
        }
        func emit(_ element: AXUIElement, _ depth: Int, _ path: String, _ clip: CGRect?, _ values: [String: Any], _ fingerprint: AXActions.Fingerprint,
                  _ role: String, _ placeholder: String?, _ label: String?, _ symbol: String?, _ secure: Bool, _ value: String?, _ namedControl: Bool, _ dialog: Bool,
                  _ readableTable: Bool, _ frame: CGRect?, _ hasFrame: Bool, detachedFocus: Bool = false, forceRow: Bool = false) {
            guard walk.elements.count < maxElements else { walk.truncated = "elements"; return }
            var values = values, frame = frame
            if twoPhase {
                let extra = io.read(element, hasFrame ? stateNames : hydrateNames)
                values.merge(extra) { _, new in new }
                if !hasFrame {
                    frame = AXActions.rect(position: values[kAXPositionAttribute], size: values[kAXSizeAttribute])
                }
            }
            let outside = !menu && VisibleWalk.isOutside(frame, clip: clip), outOfView = visibleOnly && outside
            let enabled = values[kAXEnabledAttribute] as? Bool != false, key = AXKey(element: element)
            let isLabelled = fingerprint.title != nil || fingerprint.description != nil || value != nil || label != nil || symbol != nil
            let ability = known[key].flatMap { $0.stands(role: role, subrole: fingerprint.subrole, enabled: enabled) ? $0 : nil }
                ?? Ability(role: role, subrole: fingerprint.subrole, enabled: enabled, offered: io.actions(for: element, role: role, subrole: fingerprint.subrole, labelled: isLabelled))
            walk.abilities[key] = ability
            let offered = ability.offered.filter { !menu || $0 == "press" }
            let valueLimit = Self.valueLimit(role: role)
            let url = !secure && (role == "AXLink" || role == "AXWebArea") ? AXActions.valueText(values[kAXURLAttribute]) : nil
            if dialog || readableTable || !offered.isEmpty || namedControl || detachedFocus || forceRow || url != nil {
                if !twoPhase { walk.candidates += 1 }
                let ref = "e\(walk.elements.count + 1)"
                var entry: JSON = ["ref": ref, "role": role, "depth": depth, "treePath": path]
                entry["subrole"] = fingerprint.subrole
                entry["title"] = fingerprint.title ?? label
                entry["description"] = fingerprint.description
                entry["identifier"] = fingerprint.identifier
                entry["placeholder"] = placeholder
                entry["url"] = url
                if let symbol, fingerprint.title == nil, fingerprint.description == nil {
                    entry["symbol"] = symbol
                }
                if let value {
                    if secure { entry["redacted"] = true } else {
                        let shown = value.prefix(valueLimit)
                        entry["value"] = String(shown)
                        if shown.endIndex != value.endIndex { entry["valueCut"] = true }
                    }
                }
                if secure { entry["secure"] = true }
                if let origin, let frame, frame.width > 0, frame.height > 0 {
                    entry["frame"] = [Int(frame.minX - origin.x), Int(frame.minY - origin.y), Int(frame.width), Int(frame.height)]
                }
                if outside { entry["offscreen"] = true }
                if outOfView { offscreen += 1 }
                if let origin, let frame, let clip, !outside, let part = VisibleWalk.shown(frame, clip: clip) {
                    entry["shown"] = [Int(part.minX - origin.x), Int(part.minY - origin.y), Int(part.width), Int(part.height)]
                }
                if !enabled { entry["enabled"] = false }
                if detachedFocus || values[kAXFocusedAttribute] as? Bool == true { entry["focused"] = true }
                if offered.contains("select"), values[kAXSelectedAttribute] as? Bool == true { entry["selected"] = true }
                if let disclosing = values[kAXDisclosingAttribute] as? Bool {
                    entry["expanded"] = disclosing
                } else if offered.contains("expand") {
                    entry["expanded"] = false
                } else if role == "AXDisclosureTriangle", let rawValue = values[kAXValueAttribute] {
                    if let flag = rawValue as? Bool { entry["expanded"] = flag }
                    else if let number = rawValue as? NSNumber { entry["expanded"] = number.intValue != 0 }
                    else if let text = rawValue as? String, text == "0" || text == "1" { entry["expanded"] = text == "1" }
                }
                if menu {
                    entry["shortcut"] = shortcut(character: AXActions.text(values[kAXMenuItemCmdCharAttribute]),
                                                 modifiers: (values[kAXMenuItemCmdModifiersAttribute] as? NSNumber)?.intValue ?? 0)
                    if AXActions.text(values[kAXMenuItemMarkCharAttribute]) != nil { entry["checked"] = true }
                }
                if !offered.isEmpty { entry["actions"] = offered }
                walk.elements.append(entry)
                walk.refs[ref] = (element, fingerprint)
            }
        }
        /// During a `find` walk, evaluate an `AXRow` and its cells as one logical row so cross-column queries
        /// ("Contoso June Cancelled") match and single-column matches ("ORD-0350") include sibling cells.
        /// Non-matching rows still incur zero Phase-2 geometry, state, or offered-action IPC.
        func visitRowForFind(_ row: AXUIElement, _ rowDepth: Int, _ rowPath: String, _ rowClip: CGRect?, _ rowTableKey: AXKey?,
                             _ rowValues: [String: Any], _ rowFingerprint: AXActions.Fingerprint, _ rowChildren: [AXUIElement],
                             _ rowPlaceholder: String?, _ rowLabel: String?, _ rowSymbol: String?, _ rowSecure: Bool, _ rowValue: String?,
                             _ rowNamedControl: Bool, _ rowDialog: Bool, _ rowReadableTable: Bool) {
            struct RowItem {
                let element: AXUIElement, depth: Int, path: String, clip: CGRect?, values: [String: Any]
                let fingerprint: AXActions.Fingerprint, role: String, placeholder: String?, label: String?, symbol: String?
                let secure: Bool, value: String?, namedControl: Bool, dialog: Bool, readableTable: Bool
                let frame: CGRect?, hasFrame: Bool, text: String, deferredCell: Bool
            }
            let rowText = searchText("AXRow", rowFingerprint, rowPlaceholder, rowLabel, rowSymbol, rowSecure, rowValue)
            var collected: [RowItem] = [RowItem(element: row, depth: rowDepth, path: rowPath, clip: rowClip, values: rowValues,
                fingerprint: rowFingerprint, role: "AXRow", placeholder: rowPlaceholder, label: rowLabel, symbol: rowSymbol, secure: rowSecure,
                value: rowValue, namedControl: rowNamedControl, dialog: rowDialog, readableTable: rowReadableTable,
                frame: nil, hasFrame: false, text: rowText, deferredCell: false)]
            var rowStack: [WalkNode] = rowChildren.indices.reversed().map {
                WalkNode(element: rowChildren[$0], depth: rowDepth + 1, path: "\(rowPath).\($0)", clip: rowClip, tableKey: nil)
            }
            var rowSeen: Set<AXKey> = [AXKey(element: row)]
            while let node = rowStack.popLast() {
                if stopped() { return }
                if visited > 0, let deadline, Date() > deadline { walk.truncated = "time"; return }
                if visited >= maxVisited { walk.truncated = "nodes"; return }
                let key = AXKey(element: node.element)
                guard rowSeen.insert(key).inserted, walk.cursor.searched.insert(key).inserted else { continue }
                visited += 1
                let directCell = node.depth == rowDepth + 1
                var values = io.read(node.element, directCell ? cellFilterNames : filterNames)
                let initialRole = AXActions.text(values[kAXRoleAttribute]) ?? "AXUnknown"
                let children = values[kAXChildrenAttribute] as? [AXUIElement] ?? []
                let hasCellText = AXActions.text(values[kAXTitleAttribute]) != nil || AXActions.text(values[kAXValueAttribute]) != nil
                let deferredCell = directCell && initialRole == "AXCell" && (!children.isEmpty || hasCellText)
                if directCell && !deferredCell {
                    values.merge(io.read(node.element, deferredCellNames)) { _, new in new }
                }
                let fingerprint = AXActions.Fingerprint(values)
                let role = fingerprint.role ?? "AXUnknown"
                if AX.skippedRoles.contains(role) || (!windowButtons && fingerprint.subrole.map(AX.skippedSubroles.contains) == true) { continue }
                let placeholder = AXActions.text(values[kAXPlaceholderValueAttribute])
                let label: String? = fingerprint.title == nil && fingerprint.description == nil
                    ? values[kAXTitleUIElementAttribute].flatMap(io.labelText) : nil
                let symbol: String? = fingerprint.title == nil && fingerprint.description == nil
                    ? AX.sfSymbolName(from: fingerprint.identifier, isValidSymbol: io.isSystemSymbol) : nil
                let secure = role == "AXSecureTextField" || fingerprint.subrole == "AXSecureTextField"
                let value = AXActions.text(values[kAXValueAttribute])
                let labelled = fingerprint.title != nil || fingerprint.description != nil || value != nil || label != nil || symbol != nil
                let clip = VisibleWalk.clip(for: role, under: node.clip)
                var frame: CGRect?, hasFrame = false
                if VisibleWalk.clipRoles.contains(role) {
                    let bounds = io.read(node.element, clipFrameNames)
                    frame = AXActions.rect(position: bounds[kAXPositionAttribute], size: bounds[kAXSizeAttribute])
                    hasFrame = true
                }
                let below = VisibleWalk.childClip(role: role, frame: frame, clip: clip)
                let dialog = role == "AXSheet" || fingerprint.subrole == "AXDialog"
                let readableTable = tables && (VisibleWalk.rowRoles.contains(role) || role == "AXGrid")
                let namedControl = labelled && !VisibleWalk.structuralRoles.contains(role)
                if dialog || readableTable || namedControl { walk.candidates += 1 }
                let text = searchText(role, fingerprint, placeholder, label, symbol, secure, value)
                collected.append(RowItem(element: node.element, depth: node.depth, path: node.path, clip: clip, values: values,
                    fingerprint: fingerprint, role: role, placeholder: placeholder, label: label, symbol: symbol, secure: secure,
                    value: value, namedControl: namedControl, dialog: dialog, readableTable: readableTable,
                    frame: frame, hasFrame: hasFrame, text: text, deferredCell: deferredCell))
                for index in children.indices.reversed() {
                    rowStack.append(WalkNode(element: children[index], depth: node.depth + 1, path: "\(node.path).\(index)", clip: below, tableKey: nil))
                }
            }
            let combined = collected.map(\.text).joined(separator: " ")
            if let rowTableKey { walk.tableRows[rowTableKey, default: [:]][AXKey(element: row)] = combined }
            guard words.allSatisfy({ combined.contains($0) }) else { return }
            let singleCellRow = collected.filter { $0.role == "AXCell" }.count <= 1 && collected.count <= 2
            let directMatch = collected.dropFirst().contains { item in words.allSatisfy { item.text.contains($0) } }
            for (index, item) in collected.enumerated() {
                if walk.truncated != nil { return }
                // For a single-cell row whose cell already matched directly and whose row has no own label/actions,
                // keep only the matched element; for multi-column rows emit the row and its cells so sibling columns stay visible.
                if index == 0, singleCellRow, directMatch, !item.namedControl { continue }
                var values = item.values, fingerprint = item.fingerprint, label = item.label, namedControl = item.namedControl
                if item.deferredCell {
                    let extra = io.read(item.element, deferredCellNames)
                    values.merge(extra) { _, new in new }
                    fingerprint = AXActions.Fingerprint(values)
                    label = fingerprint.title == nil && fingerprint.description == nil ? values[kAXTitleUIElementAttribute].flatMap(io.labelText) : nil
                    let labelled = fingerprint.title != nil || fingerprint.description != nil || item.value != nil || label != nil || item.symbol != nil
                    namedControl = labelled && !VisibleWalk.structuralRoles.contains(item.role)
                }
                emit(item.element, item.depth, item.path, item.clip, values, fingerprint, item.role,
                     item.placeholder, label, item.symbol, item.secure, item.value, namedControl, item.dialog,
                     item.readableTable, item.frame, item.hasFrame, forceRow: index == 0 && !singleCellRow)
            }
        }
        // `clip`: what the nearest scroll or web area above shows, in screen points; nil with none above.
        func visit(_ element: AXUIElement, _ depth: Int, _ path: String, _ clip: CGRect?, tableKey: AXKey? = nil, detachedFocus: Bool = false) {
            // One round trip for everything the entry shows; the actions and what can be set are asked after.
            // During a `find` walk, read lightweight identity/text attributes first so off-screen rows never pay for
            // geometry or state layout unless they establish a clip or match `words`.
            let names = twoPhase ? filterNames : allNames
            let values = io.read(element, detachedFocus ? names.filter { $0 != kAXChildrenAttribute } : names)
            let fingerprint = AXActions.Fingerprint(values)
            if detachedFocus && fingerprint.role == nil { return }
            let role = fingerprint.role ?? "AXUnknown"
            let children = values[kAXChildrenAttribute] as? [AXUIElement] ?? []
            if role == "AXWebArea" && children.isEmpty { walk.hasEmptyWebArea = true }
            // A window's close, minimise, zoom and full-screen buttons are controls like any other from protocol 6.
            if AX.skippedRoles.contains(role) || (!windowButtons && fingerprint.subrole.map(AX.skippedSubroles.contains) == true) { return }
            // A menu's separators and containers are not choices.
            if menu && fingerprint.title == nil { return descend(element, children, role, depth, path, nil) }
            let placeholder = AXActions.text(values[kAXPlaceholderValueAttribute])
            // A form's field often has no title of its own: the text beside it is its label, and the app says so.
            // It is read only for a control with no name, and is what a person would call the control.
            let nameless = fingerprint.title == nil && fingerprint.description == nil && !menu
            var label: String? = nameless ? values[kAXTitleUIElementAttribute].flatMap(io.labelText) : nil
            var symbol: String? = nameless ? AX.sfSymbolName(from: fingerprint.identifier, isValidSymbol: io.isSystemSymbol) : nil
            // SwiftUI, Catalyst, and Electron frequently put button/link/tab text or SF Symbol icons in a child
            // AXStaticText / AXImage instead of on the control itself. Fold immediate children into nameless controls.
            if nameless, label == nil, !children.isEmpty, Self.foldTextRoles.contains(role) {
                var pieces: [String] = []
                var imageLabel: String?
                for child in children.prefix(6) {
                    let childVals = io.read(child, [kAXRoleAttribute, kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute, kAXChildrenAttribute])
                    let childRole = AXActions.text(childVals[kAXRoleAttribute])
                    if childRole == "AXStaticText" {
                        if let piece = AXActions.text(childVals[kAXValueAttribute]) ?? AXActions.text(childVals[kAXTitleAttribute]) {
                            pieces.append(piece.trimmingCharacters(in: .whitespacesAndNewlines))
                        }
                    } else if childRole == "AXImage" {
                        let imageDesc = AXActions.text(childVals[kAXDescriptionAttribute])
                        let imageId = AXActions.text(childVals[kAXIdentifierAttribute])
                        if symbol == nil {
                            symbol = AX.sfSymbolName(from: imageId, isValidSymbol: io.isSystemSymbol)
                                ?? AX.sfSymbolName(from: imageDesc, isValidSymbol: io.isSystemSymbol)
                        }
                        if imageLabel == nil {
                            let candidate = imageDesc ?? AXActions.text(childVals[kAXTitleAttribute])
                            if let candidate, candidate != symbol {
                                imageLabel = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                            }
                        }
                    } else if childRole == "AXGroup", let grandChildren = childVals[kAXChildrenAttribute] as? [AXUIElement] {
                        for grand in grandChildren.prefix(4) {
                            let gVals = io.read(grand, [kAXRoleAttribute, kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute])
                            let gRole = AXActions.text(gVals[kAXRoleAttribute])
                            if gRole == "AXStaticText",
                               let piece = AXActions.text(gVals[kAXValueAttribute]) ?? AXActions.text(gVals[kAXTitleAttribute]) {
                                pieces.append(piece.trimmingCharacters(in: .whitespacesAndNewlines))
                            } else if gRole == "AXImage", symbol == nil {
                                symbol = AX.sfSymbolName(from: AXActions.text(gVals[kAXIdentifierAttribute]), isValidSymbol: io.isSystemSymbol)
                                    ?? AX.sfSymbolName(from: AXActions.text(gVals[kAXDescriptionAttribute]), isValidSymbol: io.isSystemSymbol)
                            }
                        }
                    }
                }
                let combined = pieces.filter { !$0.isEmpty }.joined(separator: " ")
                if !combined.isEmpty {
                    label = String(combined.prefix(maxLabel))
                } else if let imageLabel, !imageLabel.isEmpty {
                    label = String(imageLabel.prefix(maxLabel))
                }
            }
            if nameless, label == nil, Self.foldTextRoles.contains(role) {
                let extraNames = catalyst ? [kAXHelpAttribute, kAXValueDescriptionAttribute] : [kAXHelpAttribute]
                let extra = io.read(element, extraNames)
                let hint = AXActions.text(extra[kAXHelpAttribute]) ?? (catalyst ? AXActions.text(extra[kAXValueDescriptionAttribute]) : nil)
                if let trimmed = hint?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                    label = String(trimmed.prefix(maxLabel))
                }
            }
            // The Accessibility role or subrole identifies secure fields.
            let secure = role == "AXSecureTextField" || fingerprint.subrole == "AXSecureTextField"
            var value = AXActions.text(values[kAXValueAttribute])
            if !secure, value == nil, !menu, let fallbackText = io.fallbackText,
               AX.supportsMarkerTextFallback(role: role, subrole: fingerprint.subrole, hasChildren: !children.isEmpty),
               role != "AXStaticText" || (fingerprint.title == nil && fingerprint.description == nil) {
                value = fallbackText(element)
            }
            let labelled = fingerprint.title != nil || fingerprint.description != nil || value != nil || label != nil || symbol != nil
            let clip = VisibleWalk.clip(for: role, under: clip)
            var frame: CGRect?
            var hasFrame = !twoPhase
            if !twoPhase {
                frame = AXActions.rect(position: values[kAXPositionAttribute], size: values[kAXSizeAttribute])
            } else if VisibleWalk.clipRoles.contains(role) {
                let bounds = io.read(element, clipFrameNames)
                frame = AXActions.rect(position: bounds[kAXPositionAttribute], size: bounds[kAXSizeAttribute])
                hasFrame = true
            }
            let below = VisibleWalk.childClip(role: role, frame: frame, clip: clip)
            let dialog = role == "AXSheet" || fingerprint.subrole == "AXDialog"
            let readableTable = tables && (VisibleWalk.rowRoles.contains(role) || role == "AXGrid")
            let namedControl = labelled && !VisibleWalk.structuralRoles.contains(role)
            if twoPhase && (dialog || readableTable || namedControl) { walk.candidates += 1 }
            if !twoPhase {
                let outside = !menu && VisibleWalk.isOutside(frame, clip: clip), outOfView = visibleOnly && outside
                // Past the few out-of-view controls a read still carries, one is not listed. A row holds its cells, so
                // it is not walked into either; anything else may hold what is placed apart from it (a page's fixed
                // bar under a section that scrolled away), so its children are still looked at.
                if outOfView && offscreen >= VisibleWalk.budget {
                    if VisibleWalk.counts(role: role, labelled: labelled, hasChildren: !children.isEmpty) { walk.outside += 1 }
                    return VisibleWalk.holdsItsChildren(role) ? () : descend(element, children, role, depth, path, below)
                }
            }
            if twoPhase, !menu, !detachedFocus, role == "AXRow", !children.isEmpty {
                let start = walk.elements.count
                visitRowForFind(element, depth, path, clip, tableKey, values, fingerprint, children, placeholder, label, symbol, secure, value, namedControl, dialog, readableTable)
                // Existence waits need one complete matching row. A find, a value check and
                // an absence check still read all rows and preserve ambiguity and ordering.
                if let firstRowMatching, walk.truncated == nil, walk.elements.count > start,
                   firstRowMatching(Array(walk.elements[start...])) { walk.truncated = "match" }
                return
            }
            if !words.isEmpty {
                let text = searchText(role, fingerprint, placeholder, label, symbol, secure, value)
                if !words.allSatisfy({ text.contains($0) }) { return descend(element, children, role, depth, path, below) }
            }
            emit(element, depth, path, clip, values, fingerprint, role, placeholder, label, symbol, secure, value, namedControl, dialog, readableTable, frame, hasFrame, detachedFocus: detachedFocus)
            descend(element, children, role, depth, path, below)
        }
        func descend(_ element: AXUIElement, _ children: [AXUIElement], _ role: String, _ depth: Int, _ path: String, _ clip: CGRect?) {
            // Fetch AXRows at most once per table/outline and reuse for both visible-row pruning and column dedup.
            let isRowContainer = VisibleWalk.rowRoles.contains(role) && !children.isEmpty
            var fetchedRows: [AXUIElement]?
            var didFetchRows = false
            func getTableRows() -> [AXUIElement]? {
                if !didFetchRows {
                    fetchedRows = io.childrenAttribute(element, kAXRowsAttribute)
                    didFetchRows = true
                }
                return fetchedRows
            }
            // A long table, outline or list is walked by the rows or children its app says show, so the
            // hidden ones are never read at all.
            var keep: [Bool]?
            if visibleOnly || rowsShown, children.count > VisibleWalk.manyChildren, VisibleWalk.listRoles.contains(role) {
                let keys = children.map { AXKey(element: $0) }
                func keysOf(_ name: String) -> [AXKey]? { io.childrenAttribute(element, name)?.map { AXKey(element: $0) } }
                let rows = isRowContainer ? VisibleWalk.rows(children: keys, rows: getTableRows()?.map { AXKey(element: $0) }, visible: keysOf(kAXVisibleRowsAttribute)) : nil
                if let shown = rows ?? VisibleWalk.list(children: keys, visible: keysOf(kAXVisibleChildrenAttribute)) {
                    keep = shown.keep
                    walk.outside += shown.hidden
                }
            }
            // AppKit tables expose every cell twice (via AXRows and via AXColumns). Skip AXColumns when the table
            // exposes AXRows so a find walk never materializes all cells again through every column.
            var indexedRows: [AXKey: String]?
            var childTableKey: AXKey?
            if isRowContainer {
                let tableRows = getTableRows()
                if let columns = io.childrenAttribute(element, kAXColumnsAttribute), !columns.isEmpty,
                   let rows = tableRows, !rows.isEmpty {
                    let columnKeys = Set(columns.map { AXKey(element: $0) })
                    if keep == nil {
                        keep = children.map { !columnKeys.contains(AXKey(element: $0)) }
                    } else {
                        for index in children.indices where columnKeys.contains(AXKey(element: children[index])) {
                            keep?[index] = false
                        }
                    }
                }
                if twoPhase, !menu {
                    if let cached = cachedRowIndex?(element), let rows = tableRows, !rows.isEmpty,
                       rows.allSatisfy({ cached[AXKey(element: $0)] != nil }) {
                        indexedRows = cached
                        if keep == nil { keep = Array(repeating: true, count: children.count) }
                        for index in children.indices where keep?[index] != false {
                            let childKey = AXKey(element: children[index])
                            if let rowText = cached[childKey] {
                                walk.candidates += 1
                                if !words.allSatisfy({ rowText.contains($0) }) { keep?[index] = false }
                            }
                        }
                    } else if continuing == nil {
                        childTableKey = AXKey(element: element)
                    }
                }
            }
            // A menu's container sits between an item and its submenu's items; it adds no level. A child keeps
            // its own place in the path whether or not its siblings are walked.
            for index in children.indices.reversed() where keep?[index] != false {
                let child = children[index]
                walk.cursor.pending.append(.enter(WalkNode(element: child, depth: menu && role == "AXMenu" ? depth : depth + 1,
                                                           path: "\(path).\(index)", clip: clip,
                                                           tableKey: indexedRows == nil ? childTableKey : nil)))
            }
        }
        walk.cursor = continuing ?? WalkCursor(pending: roots.indices.reversed().map {
            .enter(WalkNode(element: roots[$0], depth: 0, path: String($0), clip: nil, tableKey: nil))
        })
        while let step = walk.cursor.pending.last {
            switch step {
            case .leave(let key):
                walk.cursor.pending.removeLast()
                walk.cursor.ancestors.remove(key)
            case .enter(let node):
                if stopped() { return walk }
                if visited > 0, let deadline, Date() > deadline { walk.truncated = "time"; return walk }
                if visited >= maxVisited { walk.truncated = "nodes"; return walk }
                if walk.elements.count >= maxElements { walk.truncated = "elements"; return walk }
                walk.cursor.pending.removeLast()
                let key = AXKey(element: node.element)
                if twoPhase && !walk.cursor.searched.insert(key).inserted { continue }
                guard walk.cursor.ancestors.insert(key).inserted else { continue }
                walk.cursor.pending.append(.leave(key))
                visited += 1
                visit(node.element, node.depth, node.path, node.clip, tableKey: node.tableKey, detachedFocus: editorRoot)
                progress?(walk.elements.count)
                if walk.truncated != nil { return walk }
            }
        }
        // AppKit's temporary editors can sit outside AXChildren. Read only the focused node through the same
        // projection and redaction as the rest of the window, after verifying what still owns the focus.
        if !menu, continuing == nil, visited < maxVisited, walk.elements.count < maxElements, let keyboardFocus, !stopped(),
           deadline.map({ Date() <= $0 }) ?? true {
            let reported = keyboardFocus.reported
            let role = reported.flatMap { element in
                walk.refs.values.first { CFEqual($0.element, element) }?.fingerprint.role
                    ?? AXActions.text(io.read(element, [kAXRoleAttribute])[kAXRoleAttribute])
            }
            // For a container, the system can report its more specific text control, while the app still reports
            // the container itself. Existing keyboard dispatch continues to use the app's own focus.
            let system = AX.isTextControl(role) ? nil : keyboardFocus.systemTextFocus()
            if let element = system ?? reported, !roots.contains(where: { CFEqual($0, element) }),
               !walk.refs.values.contains(where: { CFEqual($0.element, element) }), system != nil || keyboardFocus.stillInWindow(element) {
                visited += 1
                visit(element, 1, "0.focused", nil, detachedFocus: true)
            }
        }
        return walk
    }

    typealias Target = (element: AXUIElement, fingerprint: AXActions.Fingerprint)

    /// The snapshot a command names, in the command's session. A ref belongs to the read that gave it, so a command with
    /// one needs that read. Since protocol 6 a replaced snapshot's id still names its window for any other command (a
    /// lasting id, a wait, window points, a recognised-text target): the window's newest read of the same kind stands in.
    func namedSnapshot(_ snapshotId: String, _ command: JSON) -> Snapshot? {
        let session = command["sessionScope"] as? String ?? ""
        return locked {
            if let snapshot = snapshots[snapshotId] { return snapshot.session == session ? snapshot : nil }
            guard ActuatorAppDelegate.protocolVersion >= 6, command["ref"] == nil, let key = retired[snapshotId], key.window.session == session,
                  let newest = latestSnapshots[key] else { return nil }
            guard let snapshot = snapshots[newest], !snapshot.detachedEditor else { return nil }
            return snapshot
        }
    }

    func requireDetachedEditor(_ snapshot: Snapshot) throws {
        guard snapshot.detachedEditor else { return }
        guard AX.detachedEditor(pid: snapshot.pid, matching: (snapshot.window, snapshot.windowId)) != nil else {
            throw HelperError(code: "stale-target", message: "The detached editor no longer has focus. Read the app’s windows again.")
        }
    }

    /// The snapshot a command names, checked: still the window's latest, in the command's session and app.
    func liveSnapshot(_ command: JSON, _ snapshotId: String, bundleId: String) throws -> (Snapshot, NSRunningApplication) {
        guard let snapshot = namedSnapshot(snapshotId, command) else {
            throw HelperError(code: "stale-snapshot", message: "Snapshot \(snapshotId) was replaced or released. Take a new snapshot.")
        }
        guard snapshot.bundleId == bundleId else { throw HelperError(code: "app-scope", message: "Snapshot \(snapshotId) is of \(snapshot.bundleId), not \(bundleId).") }
        let app = try Self.scopedApp(pid: snapshot.pid, bundleId: bundleId)
        try requireDetachedEditor(snapshot)
        // A read of the Mac's own places (`act.system`) has no window of its own, only the element it was read from.
        var role: CFTypeRef?
        let answer = AXUIElementCopyAttributeValue(snapshot.window, kAXRoleAttribute as CFString, &role)
        if answer == .cannotComplete { throw Self.unresponsive(app) }
        guard snapshot.scope == "system" || AXActions.windowBounds(snapshot.windowId, pid: snapshot.pid) != nil, answer == .success, role != nil else {
            throw HelperError(code: "stale-target", message: "The window was closed. Take a new snapshot.")
        }
        return (snapshot, app)
    }

    /// The element a command names: by `ref` in its snapshot, or (protocol 6) by its lasting `elementId`, which needs no
    /// fresh read: it is the same element as long as it exists and keeps its role.
    func currentTarget(_ command: JSON, snapshotId: String, bundleId: String) throws -> (Snapshot, Target, NSRunningApplication) {
        let (snapshot, app) = try liveSnapshot(command, snapshotId, bundleId: bundleId)
        return (snapshot, try element(command, in: snapshot), app)
    }

    func element(_ command: JSON, in snapshot: Snapshot) throws -> Target {
        if let elementId = command["elementId"] as? String, ActuatorAppDelegate.protocolVersion >= 6 {
            guard let known = locked({ elementIds.element(elementId, session: snapshot.session, window: snapshot.windowId) }), known.pid == snapshot.pid,
                  !snapshot.detachedEditor || CFEqual(known.element, snapshot.window) else {
                throw HelperError(code: "not-found", message: "\(elementId) is not an element Aux has read in this app. Read the window again.")
            }
            let now = AXActions.Fingerprint(known.element)
            guard now.role != nil, now.role == known.role else {
                throw HelperError(code: "stale-target", message: "\(elementId) is gone from the window. Read the window again.")
            }
            return (known.element, now)
        }
        guard let ref = command["ref"] as? String else { throw HelperError.usage("name the element by ref or elementId") }
        guard let target = snapshot.elements[ref] else { throw HelperError(code: "not-found", message: "\(ref) is not in snapshot \(snapshot.id).") }
        guard AXActions.Fingerprint(target.element) == target.fingerprint else {
            throw HelperError(code: "stale-target", message: "\(ref) changed since the snapshot. Take a new snapshot.")
        }
        return target
    }

    private func readText(_ command: JSON) throws -> JSON {
        guard let id = command["snapshot"] as? String, command["ref"] is String || command["elementId"] is String, let bundleId = command["bundleId"] as? String,
              let offset = command["offset"] as? Int, let length = command["length"] as? Int, offset >= 0, (1...Self.maxLongText).contains(length) else {
            throw HelperError.usage("act.readText needs a snapshot, ref, bundleId, offset and length")
        }
        let (_, target, _) = try currentTarget(command, snapshotId: id, bundleId: bundleId)
        if target.fingerprint.isSecure { return ["redacted": true] }
        return AXActions.textPage(of: target.element, offset: offset, length: length)
    }

    func perform(id: String, _ command: JSON) throws -> JSON {
        guard let snapshotId = command["snapshot"] as? String, command["ref"] is String || command["elementId"] is String,
              let action = command["action"] as? String, let bundleId = command["bundleId"] as? String else {
            throw HelperError.usage("act.perform requires snapshot, ref, action and bundleId")
        }
        guard AXActions.allActions.contains(action) else {
            throw HelperError.usage("action must be one of \(AXActions.allActions.sorted().joined(separator: ", "))")
        }
        let value = command["value"] as? String
        if AXActions.valueActions.contains(action) {
            guard let value else { throw HelperError.usage("\(action) requires value") }
            guard value.utf8.count <= Self.maxValueBytes else { throw HelperError.usage("value exceeds \(Self.maxValueBytes) bytes") }
        }
        let (snapshot, target, app) = try currentTarget(command, snapshotId: snapshotId, bundleId: bundleId)
        var result = try performOn(id: id, command, snapshot: snapshot, target: target, app: app, action: action, value: value,
                                   secure: target.fingerprint.isSecure)
        result["snapshot"] = snapshotId
        if let ref = command["ref"] as? String { result["ref"] = ref }
        if let elementId = command["elementId"] as? String { result["elementId"] = elementId }
        return result
    }

    /// One Accessibility action on a resolved element (`act.perform`, `act.do`). `least` is the shortest wait for a first
    /// notification: a step inside a batch passes 0, and the batch settles once at its end.
    func performOn(id: String, _ command: JSON, snapshot: Snapshot, target: Target, app: NSRunningApplication, action: String, value: String?,
                   least: TimeInterval = Settle.leastFirst, knownOffered: [String]? = nil, secure knownSecure: Bool? = nil) throws -> JSON {
        let secure = knownSecure ?? AX.isSecure(target.element)
        if AXActions.valueActions.contains(action) && secure && command["credential"] as? Bool != true {
            throw Self.credentialRefused
        }
        // Any control in a scroll area can be scrolled to: by its own action, else by the area's bars.
        if action != "scrollToVisible" {
            let offered = knownOffered ?? AXActions.offered(target.element, role: target.fingerprint.role, subrole: target.fingerprint.subrole)
            guard offered.contains(action) else {
                let name = command["ref"] as? String ?? command["elementId"] as? String ?? "That control"
                var error = HelperError(code: "unsupported-action", message: "\(name) doesn't support \(action) through Accessibility. Hand this step to the user.")
                error.reason = offered.isEmpty ? "no-actions" : "offers: " + offered.joined(separator: ", ")
                throw error
            }
        }
        // A menu item is in the menu bar, not on the window, so the cursor stays where it is. The cursor glides there
        // beside the action, never in front of it.
        let animated = command["cursor"] as? Bool == true, quick = backToBack(snapshot.windowId)
        if snapshot.scope == "window", !snapshot.detachedEditor, let at = AXActions.frame(of: target.element) {
            showCursor(window: snapshot.windowId, scope: snapshot.session, at: CGPoint(x: at.midX, y: at.midY), animated: animated, quick: quick)
        }
        try checkInputAllowed(id)
        try requireDetachedEditor(snapshot)
        showWorkingStatus(app: app.localizedName ?? snapshot.bundleId, requestId: id, scope: snapshot.session, command: command)
        try beginDispatch(id)
        forgetAbilities(pid: snapshot.pid)
        var result = AXActions.perform(action, on: target.element, value: value, app: app, settle: Settle.leastFirst, watch: snapshot.pid, least: least, secure: secure)
        if let ref = command["ref"] as? String,
           let prior = snapshot.entries.first(where: { $0["ref"] as? String == ref }) {
            let state = Self.compactState(prior)
            if !state.isEmpty { result["before"] = state }
        }
        result.merge(Self.evidence(result)) { old, _ in old }
        if result["axError"] as? Int == Int(AXError.cannotComplete.rawValue) { ended(snapshot.windowId); throw Self.unresponsive(app, sent: true) }
        ended(snapshot.windowId)
        return result
    }

    /// The window snapshot a pointer or key command names, with its app, checked as for an action.
    func inputTarget(_ command: JSON, _ name: String) throws -> (snapshot: Snapshot, app: NSRunningApplication, frame: CGRect) {
        guard let snapshotId = command["snapshot"] as? String, let bundleId = command["bundleId"] as? String else {
            throw HelperError.usage("\(name) requires snapshot and bundleId")
        }
        guard let snapshot = namedSnapshot(snapshotId, command) else {
            throw HelperError(code: "stale-snapshot", message: "Snapshot \(snapshotId) was replaced or released. Take a new snapshot.")
        }
        // A menu, a menu bar extra or the Dock takes pointer input on the screen (`screen`, protocol 6), and keys sent to the
        // whole session (`global`, or desktop-wide macOS symbolic hotkeys unless `global: false` is explicit) need no window of their own.
        let globalSymbolicKeys = (command["keys"] as? [String]).map { list in
            !list.isEmpty && list.allSatisfy { PointerInput.resolveChord($0)?.globalSymbolic == true }
        } == true
        let explicitGlobal = command["global"] as? Bool
        let onScreen = ActuatorAppDelegate.protocolVersion >= 6 &&
            (command["screen"] as? Bool == true || (explicitGlobal ?? (globalSymbolicKeys && command["foreground"] as? Bool != false)))
        if !onScreen && snapshotId != snapshot.id && command["elementId"] == nil && command["target"] == nil {
            // This packet still carries the previous window points or keyboard recipient. Ask the caller to re-aim.
            throw HelperError(code: "stale-snapshot", message: "The window changed before input was sent.")
        }
        guard snapshot.scope == "window" || onScreen else { throw HelperError.usage("\(name) needs a window snapshot, not the menus'") }
        guard snapshot.bundleId == bundleId else { throw HelperError(code: "app-scope", message: "Snapshot \(snapshotId) is of \(snapshot.bundleId), not \(bundleId).") }
        let app = try Self.scopedApp(pid: snapshot.pid, bundleId: bundleId)
        try requireDetachedEditor(snapshot)
        if snapshot.scope != "window" {
            guard AX.string(snapshot.window, kAXRoleAttribute) != nil else { throw HelperError(code: "stale-target", message: "What was read is gone. Read it again.") }
            return (snapshot, app, Self.desktopBounds(for: snapshot.window))
        }
        guard let frame = AXActions.windowBounds(snapshot.windowId, pid: snapshot.pid), AX.string(snapshot.window, kAXRoleAttribute) != nil else {
            throw HelperError(code: "stale-target", message: "The window was closed. Take a new snapshot.")
        }
        return (snapshot, app, frame)
    }

    /// Resolves the active display union (or the display holding `element`) dynamically instead of hardcoding `CGMainDisplayID()`.
    static func desktopBounds(for element: AXUIElement? = nil) -> CGRect {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        if CGGetActiveDisplayList(32, &ids, &count) == .success, count > 0 {
            let frames = ids.prefix(Int(count)).map { CGDisplayBounds($0) }
            if let element, let rect = AXActions.frame(of: element), !rect.isEmpty,
               let match = frames.first(where: { $0.intersects(rect) }) {
                return frames.reduce(match) { $0.union($1) }
            }
            if let first = frames.first { return frames.dropFirst().reduce(first) { $0.union($1) } }
        }
        return CGDisplayBounds(CGMainDisplayID())
    }

    /// Brings a window that is minimised, hidden with its app, or off screen (another Space) to where it can take pointer
    /// input, as a person would before clicking in it: until protocol 6 such a step was handed to the user. → its bounds.
    func bringOnScreen(_ windowId: CGWindowID, element window: AXUIElement, app: NSRunningApplication) throws -> CGRect {
        if app.isHidden { app.unhide() }
        if AXActions.attribute(window, kAXMinimizedAttribute) as Bool? == true {
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        PointerInput.Sky.focus(window: windowId)
        _ = Settle.until({ GhostCursor.info(windowId) != nil }, limit: Self.onScreenWait, step: 0.01,
                         now: { ProcessInfo.processInfo.systemUptime }, sleep: { Thread.sleep(forTimeInterval: $0) })
        guard GhostCursor.info(windowId) != nil, let bounds = AXActions.windowBounds(windowId, pid: app.processIdentifier) else {
            throw HelperError(code: "window-unavailable", message: "The window could not be brought on screen (it may be in another app's full-screen Space). Hand this step to the user.")
        }
        return bounds
    }
    /// How long a window being brought on screen (un-minimised, its Space switched to) is given to arrive.
    static let onScreenWait: TimeInterval = 3

    /// The middle of what an element shows, in screen points.
    static func centre(of element: AXUIElement) -> CGPoint? {
        guard let frame = AXActions.frame(of: element), frame.width > 0 || frame.height > 0 else { return nil }
        return CGPoint(x: frame.midX, y: frame.midY)
    }

    func pointer(id: String, _ command: JSON, least: TimeInterval = Settle.leastFirst, focused: Bool = false) throws -> JSON {
        var (snapshot, app, frame) = try inputTarget(command, "act.pointer")
        let v6 = ActuatorAppDelegate.protocolVersion >= 6
        guard let kind = command["kind"] as? String, PointerInput.kinds.contains(kind), v6 || PointerInput.protocol5Kinds.contains(kind) else {
            throw HelperError.usage("kind must be one of \((v6 ? PointerInput.kinds : PointerInput.protocol5Kinds).sorted().joined(separator: ", "))")
        }
        let global = v6 && command["screen"] as? Bool == true
        let frontBefore = NSWorkspace.shared.frontmostApplication?.bundleIdentifier, activeBefore = app.isActive
        let background = command["foreground"] as? Bool == false
        if !global && !background && !snapshot.detachedEditor && GhostCursor.info(snapshot.windowId) == nil {
            frame = try bringOnScreen(snapshot.windowId, element: snapshot.window, app: app)
        }
        var local: [CGPoint]
        if let raw = command["points"] {
            guard let raw = raw as? [[NSNumber]], !raw.isEmpty, raw.count <= PointerInput.maxPoints, raw.allSatisfy({ $0.count == 2 }) else {
                throw HelperError.usage("points must be 1 to \(PointerInput.maxPoints) [x, y] pairs")
            }
            local = raw.map { CGPoint(x: $0[0].doubleValue, y: $0[1].doubleValue) }
            if let frameId = command["frameId"] as? String, !global {
                let key = WindowScope(session: snapshot.session, window: snapshot.windowId)
                guard let captured = locked({ frames[key] }), captured.pid == snapshot.pid, captured.bundleId == snapshot.bundleId, captured.capture.id == frameId else { throw CapturedFrame.stale }
                local = try captured.capture.windowPoints(local, in: frame)
            } else if !global, let windowSize = snapshot.windowSize, windowSize != frame.size {
                throw HelperError(code: "stale-frame", message: "The window was resized. Use mac_observe with frames or mac_look again before pointing.")
            }
        } else if v6 {
            // Aimed at a control or a recognised text by name: its middle, wherever it is now.
            let screen: CGPoint
            if let target = command["target"] as? String {
                let resolved = try resolveTextTarget(target, session: snapshot.session, windowId: snapshot.windowId, pid: snapshot.pid, frame: frame, requestId: id)
                screen = CGPoint(x: frame.minX + resolved.box.midX, y: frame.minY + resolved.box.midY)
            } else if command["ref"] != nil || command["elementId"] != nil {
                guard let at = Self.centre(of: try element(command, in: snapshot).element) else {
                    throw HelperError(code: "not-found", message: "That control has no place on screen to point at.")
                }
                screen = at
            } else {
                screen = CGPoint(x: frame.midX, y: frame.midY)
            }
            local = [global ? screen : CGPoint(x: screen.x - frame.minX, y: screen.y - frame.minY)]
        } else {
            throw HelperError.usage("points must be 1 to \(PointerInput.maxPoints) [x, y] pairs")
        }
        // A window's own gesture stays in its window; one across windows and apps (a drag from Finder into another
        // app, the Dock) goes to the screen (`screen`).
        guard global || local.allSatisfy({ $0.x >= 0 && $0.y >= 0 && $0.x <= frame.width && $0.y <= frame.height }) else {
            throw HelperError.usage("every point must be inside the window (\(Int(frame.width)) × \(Int(frame.height))); send screen: true for a gesture across windows")
        }
        let serialNow = ChangeWatch.shared.serial(pid: snapshot.pid)
        var alreadyFocused = focused
        if !alreadyFocused && !global {
            if app.isActive, let keyWin: AXUIElement = AXActions.attribute(AXUIElementCreateApplication(snapshot.pid), kAXFocusedWindowAttribute),
               CFEqual(keyWin, snapshot.window) {
                alreadyFocused = true
            } else if let prev = locked({ lastSkyFocus[snapshot.pid] }), prev.windowId == snapshot.windowId,
                      let s = serialNow, prev.serial == s {
                alreadyFocused = true
            }
        }
        var options = try Self.pointerOptions(command, focused: alreadyFocused, global: global)
        let verdictBefore = v6 && command["verdict"] as? Bool == true ? try? Verdict.sample(snapshot.windowId, pid: snapshot.pid, reuseStream: true) : nil
        // `cursor: false` (Animate clicks off) puts Aux's cursor at the start at once instead of gliding there.
        let animated = command["cursor"] as? Bool != false
        if !global {
            showCursor(window: snapshot.windowId, scope: snapshot.session, at: PointerInput.screenPoint(local[0], in: frame), animated: animated, quick: backToBack(snapshot.windowId))
        }
        try checkInputAllowed(id)
        showWorkingStatus(app: app.localizedName ?? snapshot.bundleId, requestId: id, scope: snapshot.session, command: command)
        try beginDispatch(id)
        forgetAbilities(pid: snapshot.pid)
        // Another app's window over where the gesture lands: many apps (a Metal canvas, PhotoCraft's) neither take nor
        // show pointer input there. The helper says so, and the daemon decides.
        let path = local.map { PointerInput.screenPoint($0, in: frame) }
        let covered = !global && Self.covered(snapshot.windowId, pid: snapshot.pid, at: path)
        // Some drawing surfaces sample the system's held button once per rendered frame.
        // A per-process gesture there only paints the down event. Never raise a window for this route.
        if v6, kind == "drag", !global, !background, options.flags.isEmpty, options.hold == nil,
           options.button == nil || options.button == .left {
            let area = path.reduce(CGRect(origin: path[0], size: .zero)) { $0.union(CGRect(origin: $1, size: .zero)) }.insetBy(dx: -1, dy: -1)
            let receives: (CGPoint) -> Bool = { point in
                guard let element = AX.element(at: point) else { return false }
                return AX.belongsToWindow(element, window: snapshot.window, pid: snapshot.pid, windowID: snapshot.windowId)
            }
            let visible = {
                NSWorkspace.shared.frontmostApplication?.processIdentifier == snapshot.pid &&
                    Self.frontmost(window: snapshot.windowId, pid: snapshot.pid, frame: frame, area: area, receives: receives)
            }
            let canvas = Self.canvas(at: local[0], entries: snapshot.entries)
            let idle = PointerInput.HumanInputQuiet.idleForStroke()
            if activeBefore, !covered, canvas, idle, visible() { options.foregroundStroke = visible }
            #if AUX_RIG_START
            // No titles, content or other app identities in probe diagnostics.
            if command["foreground"] as? Bool == true && options.foregroundStroke == nil {
                let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == snapshot.pid
                let clear = visible()
                let hits = [path[0], CGPoint(x: area.midX, y: area.midY), path[path.count - 1]].map(receives)
                let info = GhostCursor.info(snapshot.windowId)
                typealias Quiet = PointerInput.HumanInputQuiet
                let ages = [Quiet.pointerEvents, Quiet.clickEvents, Quiet.keyboardEvents].map { Quiet.liveSecondsSinceLastEvent($0) }
                let held = [CGMouseButton.left, .right, .center].map { CGEventSource.buttonState(.hidSystemState, button: $0) }
                let reason = "active=\(activeBefore) front=\(front) canvas=\(canvas) idle=\(idle) covered=\(covered) clear=\(clear) hits=\(hits) " +
                    "owner=\(info?.pid == Int(snapshot.pid)) frame=\(info?.bounds == frame) inside=\(frame.contains(area)) ages=\(ages) buttons=\(held)"
                throw HelperError(code: "window-unavailable", message: "Foreground stroke check failed: " + reason)
            }
            #endif
        }
        // Aux's cursor goes along the stroke as it is drawn, not only to its ends. The user may drag the
        // window meanwhile: the gesture follows it (`MoveWait`).
        let bounds = { AXActions.windowBounds(snapshot.windowId, pid: snapshot.pid) }
        let mark = ChangeWatch.shared.mark(pid: snapshot.pid)
        var lastProgress: TimeInterval = 0
        let windowId = snapshot.windowId
        let (posted, moved) = try PointerInput.perform(kind, points: local, options: options, window: windowId, pid: snapshot.pid, frame: frame, bounds: bounds,
                                                       check: { try self.checkInputAllowed(id) }, progress: { count, point in
            let now = ProcessInfo.processInfo.systemUptime
            guard now - lastProgress >= 1 else { return }
            Output.send("progress", ["id": id, "events": count, "point": [Double(point.x), Double(point.y)]])
            lastProgress = now
        }) { point in
            guard !global else { return }
            DispatchQueue.main.async { GhostCursor.shared.follow(point, in: windowId) }
        }
        let heard = Self.settle(mark, first: Settle.leastFirst, least: least)
        let frontAfter = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        var result: JSON = ["performed": posted > 0, "kind": kind, "events": posted, "snapshot": snapshot.id, "frontmostAfter": frontAfter as Any,
                            "targetActivated": !activeBefore && app.isActive, "frontmostChanged": frontBefore != frontAfter]
        if moved { result["moved"] = true }
        if covered { result["covered"] = true }
        if options.foregroundStroke != nil { result["foreground"] = true }
        if v6 && command["points"] == nil { result["point"] = [Double(local[0].x), Double(local[0].y)] }
        if let heard { result["activity"] = heard.activity; result["settled"] = heard.settled }
        if let verdictBefore { result["verdict"] = Verdict.compare(verdictBefore, try? Verdict.sample(snapshot.windowId, pid: snapshot.pid)) }
        if !global {
            let afterSerial = ChangeWatch.shared.serial(pid: snapshot.pid)
            locked { lastSkyFocus[snapshot.pid] = (snapshot.windowId, afterSerial) }
        }
        ended(snapshot.windowId)
        return result
    }

    /// A pointer command's modifiers, button, hold, trackpad phases and gesture amount.
    static func pointerOptions(_ command: JSON, focused: Bool, global: Bool) throws -> PointerInput.Options {
        var options = PointerInput.Options()
        options.scroll = CGPoint(x: (command["dx"] as? NSNumber)?.doubleValue ?? 0, y: (command["dy"] as? NSNumber)?.doubleValue ?? 0)
        if let names = command["modifiers"] as? [String] {
            guard let flags = PointerInput.flags(names) else { throw HelperError.usage("modifiers are cmd, shift, option, ctrl and fn") }
            options.flags = flags
        }
        switch command["button"] as? String {
        case "right": options.button = .right
        case "middle": options.button = .center
        case "left": options.button = .left
        default: break
        }
        options.hold = (command["holdMs"] as? NSNumber).map { $0.doubleValue / 1000 }
        options.phased = command["phase"] as? Bool == true
        options.amount = (command["amount"] as? NSNumber)?.doubleValue ?? 0
        options.direction = command["direction"] as? String
        options.focused = focused
        options.global = global
        return options
    }

    // A named control at the start (a slider, a row, a draggable file) keeps its window-scoped behavior.
    static func canvas(at point: CGPoint, entries: [JSON]) -> Bool {
        let surfaces: Set<String> = ["AXUnknown", "AXCanvas", "AXImage", "AXGroup", "AXScrollArea", "AXLayoutArea", "AXSplitGroup", "AXWindow"]
        return !entries.contains { entry in
            guard let role = entry["role"] as? String, !surfaces.contains(role),
                  let box = (entry["shown"] ?? entry["frame"]) as? [Int], box.count == 4 else { return false }
            return CGRect(x: box[0], y: box[1], width: box[2], height: box[3]).contains(point)
        }
    }

    /// The first visible window intersecting any part of the stroke must be this exact unmoved window.
    static func frontmost(window: CGWindowID, pid: pid_t, frame: CGRect, area: CGRect, receives: (CGPoint) -> Bool = { _ in false },
                          windows: () -> [JSON] = { CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON] ?? [] }) -> Bool {
        guard frame.contains(area) else { return false }
        for entry in windows() {
            guard let owner = entry[kCGWindowOwnerPID as String] as? Int32, owner != getpid(),
                  (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let raw = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.intersects(area) else { continue }
            if entry[kCGWindowNumber as String] as? UInt32 == window { return owner == pid && frame == bounds }
            // A normal app window must never receive even the first mouse-down.
            guard (entry[kCGWindowLayer as String] as? Int ?? 0) != 0 else { return false }
            // The compositor also lists transparent, mouse-ignoring panels. Check the
            // actual recipient across each overlap before treating it as unobstructed.
            let overlap = area.intersection(bounds)
            let dx = min(1, overlap.width / 2), dy = min(1, overlap.height / 2)
            let points = [CGPoint(x: overlap.minX + dx, y: overlap.minY + dy),
                          CGPoint(x: overlap.midX, y: overlap.midY),
                          CGPoint(x: overlap.maxX - dx, y: overlap.maxY - dy)]
            guard points.allSatisfy(receives) else { return false }
        }
        return false
    }

    /// Whether an on-screen window of another app lies over any of `points` (screen points), above `window`.
    static func covered(_ window: CGWindowID, pid: pid_t, at points: [CGPoint]) -> Bool {
        guard let first = points.first else { return false }
        let area = points.reduce(CGRect(origin: first, size: .zero)) { $0.union(CGRect(origin: $1, size: .zero)) }.insetBy(dx: -1, dy: -1)
        let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], window) as? [[String: Any]] ?? []
        return above.contains { entry in
            guard (entry[kCGWindowLayer as String] as? Int) == 0, let owner = entry[kCGWindowOwnerPID as String] as? Int32,
                  owner != pid, owner != getpid(), (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let raw = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary) else { return false }
            return bounds.intersects(area)
        }
    }

    /// After pointer or keyboard input: waits until the app has settled, where it is listened to (`mark`),
    /// else for the fixed time such input has always been given.
    static func settle(_ mark: ChangeWatch.Mark?, first: TimeInterval, least: TimeInterval = Settle.leastFirst) -> Settle.Outcome? {
        guard let mark else {
            if least > 0 { Thread.sleep(forTimeInterval: 0.15) }
            return nil
        }
        return ChangeWatch.shared.settle(mark, first: first, fixed: 0.15, least: least)
    }

    /// Whether an action starting now in `window` comes right after the last one there (a batch's next step).
    func backToBack(_ window: CGWindowID) -> Bool {
        let last = locked { lastAction }
        return CursorMotion.isBackToBack(lastEnd: last?.end, lastWindow: last?.window, window: window, now: ProcessInfo.processInfo.systemUptime)
    }

    func ended(_ window: CGWindowID) { locked { lastAction = (window, ProcessInfo.processInfo.systemUptime) } }

    static func checkTextTarget(observed: AXUIElement?, current: AXUIElement?) throws {
        guard let observed, let current, CFEqual(observed, current) else {
            throw HelperError(code: "field-focus-changed", message: "The focused control changed or cannot be identified. Observe the window and use the intended control's ref to enter text.")
        }
    }

    /// Verifies an explicitly targeted control's keyboard focus for `act.keys` (both chords and text chunks).
    /// Fails closed only when AX positively proves focus is on a *different* unrelated control; keeps keyboard
    /// fallback working in Electron/webview/custom apps where focus is unreadable (`current == nil`) or an
    /// ancestor/descendant field editor.
    static func checkIntendedTarget(intended: AXUIElement, current: AXUIElement?,
                                    isRelated: (AXUIElement, AXUIElement) -> Bool = { AX.relatedElements($0, $1) }) throws {
        guard let current else { return }
        if CFEqual(intended, current) || isRelated(intended, current) { return }
        throw HelperError(code: "field-focus-changed", message: "Keyboard focus is on a different control than the intended target. Observe the window and focus the intended control before sending keys.")
    }

    /// Resolves `global` vs `foreground` keyboard routing for `act.keys`.
    /// Desktop-wide symbolic hotkeys (`spotlight`, `mission_control`, …) default to `global` unless
    /// `global: false` is explicit; window-scoped symbolic hotkeys (`focus_toolbar`, `look_up_word`, …)
    /// default to `foreground` so the target window is active when `.cghidEventTap` fires.
    static func resolveKeyRouting(
        v6: Bool,
        chords: [PointerInput.ResolvedChord],
        explicitGlobal: Bool?,
        explicitForeground: Bool?,
        detachedEditor: Bool,
        bundleId: String
    ) -> (global: Bool, foreground: Bool) {
        guard v6 else { return (false, false) }
        let allGlobalSymbolic = !chords.isEmpty && chords.allSatisfy(\.globalSymbolic)
        let hasWindowSymbolic = chords.contains { $0.symbolic && !$0.globalSymbolic }
        let global = explicitGlobal ?? (allGlobalSymbolic && explicitForeground != false)
        let foreground = !global && (explicitForeground ?? (explicitGlobal != false && (detachedEditor || bundleId == "com.apple.finder" || hasWindowSymbolic)))
        return (global, foreground)
    }

    func keys(id: String, _ command: JSON, least: TimeInterval = Settle.leastFirst) throws -> JSON {
        let (snapshot, app, _) = try inputTarget(command, "act.keys")
        let v6 = ActuatorAppDelegate.protocolVersion >= 6
        let text = command["text"] as? String, names = command["keys"] as? [String]
        guard (text == nil) != (names == nil) else { throw HelperError.usage("act.keys takes text or keys") }
        if let text {
            guard !text.isEmpty, text.utf16.count <= PointerInput.maxText else { throw HelperError.usage("text must be 1 to \(PointerInput.maxText) characters") }
        }
        let hold = v6 ? (command["holdMs"] as? NSNumber)?.doubleValue : nil
        if let hold, text != nil || !hold.isFinite || hold < 0 { throw HelperError.usage("holdMs is a nonnegative duration for keys") }
        var chords: [PointerInput.ResolvedChord] = []
        if let names {
            guard !names.isEmpty, names.count <= PointerInput.maxKeys else { throw HelperError.usage("keys must be 1 to \(PointerInput.maxKeys) chords") }
            for name in names {
                guard let chord = PointerInput.resolveChord(name) else { throw HelperError.usage("\(name) is not a key Aux knows; use names like return, tab, escape, up, cmd+s, f13, kp5, playpause, spotlight, mission_control") }
                chords.append(chord)
            }
        }
        // Finder handles rename and related editor commands through WindowServer's keyboard routing.
        let (global, foreground) = Self.resolveKeyRouting(
            v6: v6,
            chords: chords,
            explicitGlobal: command["global"] as? Bool,
            explicitForeground: command["foreground"] as? Bool,
            detachedEditor: snapshot.detachedEditor,
            bundleId: snapshot.bundleId
        )
        let systemKeyboard = global || foreground
        let processOnly = v6 && (command["global"] as? Bool == false || command["foreground"] as? Bool == false)
        let anySystem = chords.contains { PointerInput.usesSystemKeyboard($0, global: false, processOnly: processOnly) }
        if systemKeyboard || anySystem { systemKeyboardLock.lock() }
        defer { if systemKeyboard || anySystem { systemKeyboardLock.unlock() } }
        let secureBefore = SecureInput.current()
        do {
            try checkInputAllowed(id)
            let frontBefore = NSWorkspace.shared.frontmostApplication, activeBefore = app.isActive
            let application = AXUIElementCreateApplication(snapshot.pid)
            func appIsFrontmost() -> Bool { NSWorkspace.shared.frontmostApplication?.processIdentifier == snapshot.pid }
            func appFocusedControl() -> AXUIElement? { AXActions.attribute(application, kAXFocusedUIElementAttribute) }
            func windowOwns(_ element: AXUIElement) -> Bool {
                AX.belongsToWindow(element, window: snapshot.window, pid: snapshot.pid, windowID: snapshot.windowId)
            }
            var reportedWindow: AXUIElement?
            func windowHasKeyboardFocus(wait: Bool = false) -> Bool {
                if snapshot.detachedEditor { return AX.detachedEditor(pid: snapshot.pid, matching: (snapshot.window, snapshot.windowId)) != nil }
                var matches = false
                let sample = {
                    reportedWindow = AXActions.attribute(application, kAXFocusedWindowAttribute)
                    matches = AX.keyboardFocusMatches(reportedWindow, window: snapshot.window, allowRelated: v6,
                                                      focused: appFocusedControl, owns: windowOwns)
                    return matches || reportedWindow != nil
                }
                if wait {
                    // A switching app can report no window or control for a moment.
                    _ = Settle.until(sample, limit: Self.focusWait, step: 0.01, now: { ProcessInfo.processInfo.systemUptime },
                                     sleep: { Thread.sleep(forTimeInterval: $0) })
                } else { _ = sample() }
                return matches
            }
            // Keys for a window that isn't its app's focused one: it is made so first, as a person clicks into a window
            // before typing (until protocol 6 they were refused).
            // After a fallback click and selection, never raise the old window or refocus its
            // control over the user's new choice. The checks below still run before every event.
            let preserveFocus = v6 && command["preserveFocus"] as? Bool == true
            if !global && !snapshot.detachedEditor && !preserveFocus {
                // Check without spin-waiting first: background apps routinely report AXFocusedWindow == nil,
                // so waiting 500ms before attempting to focus them burned half a second on every call.
                let needsWindow = !windowHasKeyboardFocus(wait: false)
                let needsApp = foreground && !appIsFrontmost()
                if needsWindow {
                    // Select the main window inside the target app. Raising it also
                    // moves it above the person's app, even without activation.
                    let selected = AXUIElementSetAttributeValue(snapshot.window, kAXMainAttribute as CFString, kCFBooleanTrue)
                    if foreground {
                        AXUIElementPerformAction(snapshot.window, kAXRaiseAction as CFString)
                    } else if selected != .success {
                        PointerInput.Sky.focus(window: snapshot.windowId)
                    }
                }
                if needsApp {
                    if app.isHidden { app.unhide() }
                    // The helper is an accessory app. Launch Services handles cooperative activation for a running app
                    // even when the helper does not own focus itself.
                    if let url = app.bundleURL {
                        let configuration = NSWorkspace.OpenConfiguration()
                        configuration.addsToRecentItems = false
                        NSWorkspace.shared.openApplication(at: url, configuration: configuration)
                    } else {
                        app.activate()
                    }
                    if foreground {
                        _ = AXUIElementSetAttributeValue(snapshot.window, kAXMainAttribute as CFString, kCFBooleanTrue)
                        _ = AXUIElementPerformAction(snapshot.window, kAXRaiseAction as CFString)
                    }
                }
                if needsWindow || needsApp {
                    _ = Settle.until({
                        (!foreground || appIsFrontmost()) && windowHasKeyboardFocus()
                    }, limit: Self.focusWait, step: 0.01,
                    now: { ProcessInfo.processInfo.systemUptime }, sleep: { Thread.sleep(forTimeInterval: $0) })
                }
            }
            // A control named by the command (protocol 6) is focused first, and is where chords and text must go.
            var observed = snapshot.focused
            var intended: AXUIElement?
            if v6, command["ref"] != nil || command["elementId"] != nil {
                let target = try element(command, in: snapshot)
                if !snapshot.detachedEditor && !preserveFocus {
                    AXUIElementSetAttributeValue(target.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    _ = AXActions.readBack(within: Self.focusWait) { (AXActions.attribute(target.element, kAXFocusedAttribute) as Bool?) == true }
                }
                observed = target.element
                intended = target.element
            }
            // A read that found no focused control (its window wasn't focused then) is read again now, not refused.
            if observed == nil, !global { observed = appFocusedControl() }
            let check = {
                try self.checkInputAllowed(id)
                if global { try self.requireDetachedEditor(snapshot) }
                guard !global else { return }
                guard windowHasKeyboardFocus(wait: true), !foreground || appIsFrontmost() else {
                    #if AUX_RIG_START
                    var diagnostics: JSON = ["expectedWindowId": Int(snapshot.windowId), "frontmost": appIsFrontmost()]
                    diagnostics["focusedWindow"] = AX.focusDiagnostic(reportedWindow, pid: snapshot.pid).map { $0 as Any } ?? NSNull()
                    diagnostics["focusedControl"] = AX.focusDiagnostic(appFocusedControl(), pid: snapshot.pid).map { $0 as Any } ?? NSNull()
                    let reason = Output.encode(diagnostics).map { String(decoding: $0, as: UTF8.self) }
                    #else
                    let reason: String? = nil
                    #endif
                    throw HelperError(code: "window-focus-changed", message: "The intended window no longer has keyboard focus. Observe it again before sending keys.", reason: reason)
                }
                let focused = appFocusedControl()
                // Secure fields accept navigation and submit keys. Character
                // input and paste require credential authorization.
                if command["credential"] as? Bool != true, text != nil || !chords.allSatisfy({ PointerInput.typesNoCharacter.contains($0.key) }) {
                    if focused.map(AX.isSecure) == true { throw Self.credentialRefused }
                    if v6, foreground, reportedWindow.map({ CFEqual($0, snapshot.window) }) != true,
                       let editor = AX.distinctTextFocus(AX.focusedElement(), from: focused, inWindow: windowOwns), AX.isSecure(editor) {
                        throw Self.credentialRefused
                    }
                }
                if !snapshot.detachedEditor {
                    if let intended {
                        try Self.checkIntendedTarget(intended: intended, current: focused)
                    } else if text != nil {
                        try Self.checkTextTarget(observed: observed, current: focused)
                    } else if let observed {
                        // Compare against the last observation, including while waiting for a quiet keyboard.
                        try Self.checkIntendedTarget(intended: observed, current: focused)
                    }
                }
            }
            try check()
            if systemKeyboard {
                try PointerInput.HumanInputQuiet.wait(for: .keyboard, check: { try self.checkInputAllowed(id) })
            }
            let verdictBefore = v6 && command["verdict"] as? Bool == true ? try? Verdict.sample(snapshot.windowId, pid: snapshot.pid, reuseStream: true) : nil
            showWorkingStatus(app: app.localizedName ?? snapshot.bundleId, requestId: id, scope: snapshot.session, command: command)
            try beginDispatch(id)
            forgetAbilities(pid: snapshot.pid)
            let mark = ChangeWatch.shared.mark(pid: snapshot.pid)
            // Throttle mid-typing AX focus checks using ChangeWatch serial + a 250ms backstop so long text
            // never runs 3+ sync AX IPCs every 16 chars while still reacting immediately if focus shifts.
            var lastCheckSerial = ChangeWatch.shared.serial(pid: snapshot.pid)
            var lastCheckTime = ProcessInfo.processInfo.systemUptime
            let midCheck: () throws -> Void = {
                try self.checkInputAllowed(id)
                let now = ProcessInfo.processInfo.systemUptime
                let serial = ChangeWatch.shared.serial(pid: snapshot.pid)
                if serial == nil || serial != lastCheckSerial || now - lastCheckTime >= 0.25 {
                    try check()
                    lastCheckSerial = ChangeWatch.shared.serial(pid: snapshot.pid)
                    lastCheckTime = now
                }
            }
            func dispatchAndSettle() throws -> (sent: Int, heard: Settle.Outcome?) {
                let sent: Int
                if let text {
                    if v6, text.utf16.count > Self.pasteThreshold, command["credential"] as? Bool != true,
                       !global, !snapshot.detachedEditor,
                       let pasted = try pasteLongText(text, pid: snapshot.pid, global: systemKeyboard, focused: appFocusedControl(), check: midCheck) {
                        sent = pasted
                    } else {
                        sent = try PointerInput.type(text, pid: snapshot.pid, global: systemKeyboard, check: midCheck)
                    }
                } else {
                    sent = try PointerInput.pressResolved(chords, pid: snapshot.pid, global: systemKeyboard,
                        hold: hold.map { $0 / 1000 } ?? 0.012, processOnly: processOnly, afterChord: { chord in
                            // A focus-changing shortcut or Tab intentionally hands the next key to a new control.
                            if !global && intended == nil && chord.canMoveFocus { observed = appFocusedControl() }
                        }, check: check) {
                        Output.send("progress", ["id": id, "holdingKeys": true])
                    }
                }
                // A key that changes something is heard at once; one that changes nothing is given 50 ms to say so, and the
                // daemon looks once more after a moment when nothing was heard and nothing changed.
                return (sent, Self.settle(mark, first: 0.05, least: least))
            }
            let (sent, heard): (Int, Settle.Outcome?)
            if let text, text.contains(" ") {
                (sent, heard) = try PointerInput.PeriodSubstitutionGuard.shared.withDisabled(dispatchAndSettle)
            } else {
                (sent, heard) = try dispatchAndSettle()
            }
            let frontAfter = NSWorkspace.shared.frontmostApplication
            var result: JSON = ["performed": sent > 0, "sent": sent, "snapshot": snapshot.id, "frontmostAfter": frontAfter?.bundleIdentifier as Any,
                                "targetActivated": !activeBefore && app.isActive, "frontmostChanged": frontBefore?.processIdentifier != frontAfter?.processIdentifier]
            if let heard { result["activity"] = heard.activity; result["settled"] = heard.settled }
            if let verdictBefore { result["verdict"] = Verdict.compare(verdictBefore, try? Verdict.sample(snapshot.windowId, pid: snapshot.pid)) }
            let secureAfter = SecureInput.current()
            let secureDiag = secureAfter.active ? secureAfter : secureBefore
            if secureDiag.active { result.merge(secureDiag.jsonFields) { _, new in new } }
            ended(snapshot.windowId)
            return result
        } catch var error as HelperError {
            let secureNow = SecureInput.current()
            let diag = secureNow.active ? secureNow : secureBefore
            if diag.active { error.secureInput = diag }
            throw error
        }
    }
    /// Minimum UTF-16 length where save/paste/restore clipboard fast path beats chunked typing.
    static let pasteThreshold = 40

    /// Fast save/paste/restore clipboard entry for long non-secure text: saves all pasteboard items,
    /// writes `text`, posts ⌘V, verifies the focused field changed, and restores the original pasteboard
    /// (unless the user concurrently modified it). Returns nil if paste isn't applicable or didn't apply,
    /// so the caller falls back cleanly to chunked typing without ever double-entering text.
    private func pasteLongText(_ text: String, pid: pid_t, global: Bool, focused: AXUIElement?, check: () throws -> Void) throws -> Int? {
        guard let focused, !AX.isSecure(focused), let cmdV = PointerInput.chord("cmd+v") else { return nil }
        let role = AX.string(focused, kAXRoleAttribute)
        let subrole = AX.string(focused, kAXSubroleAttribute)
        let beforeLen = (AXActions.attribute(focused, kAXNumberOfCharactersAttribute) as NSNumber?)?.intValue
            ?? (AXActions.attribute(focused, kAXValueAttribute) as String?)?.utf16.count
        let beforeValue = AXActions.attribute(focused, kAXValueAttribute) as String?
        let readableText = AX.isTextControl(role, subrole: subrole) || beforeValue != nil || beforeLen != nil
        // Require at least one observable AX attribute so we can prove whether ⌘V applied (and never double-type).
        guard readableText, beforeLen != nil || beforeValue != nil else { return nil }
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let beforeSelected = AXActions.attribute(focused, kAXSelectedTextAttribute) as String?
        // If replacing a selection of identical length with no readable AXValue, fall back so length comparison isn't ambiguous.
        if beforeSelected == normalized || (beforeSelected?.isEmpty == false && beforeValue == nil) { return nil }
        return try Self.pasteboardLock.withLock {
            let board = NSPasteboard.general
            let savedItems: [[NSPasteboard.PasteboardType: Data]] = (board.pasteboardItems ?? []).map { item in
                var copy: [NSPasteboard.PasteboardType: Data] = [:]
                for type in item.types {
                    if let data = item.data(forType: type) { copy[type] = data }
                }
                return copy
            }
            var writtenCount: Int?
            defer {
                if writtenCount == nil || board.changeCount == writtenCount {
                    board.clearContents()
                    if !savedItems.isEmpty {
                        let restored: [NSPasteboardItem] = savedItems.map { dict in
                            let item = NSPasteboardItem()
                            for (type, data) in dict { item.setData(data, forType: type) }
                            return item
                        }
                        board.writeObjects(restored)
                    }
                }
            }
            board.clearContents()
            let tempItem = NSPasteboardItem()
            tempItem.setString(normalized, forType: .string)
            // Tag as transient & auto-generated so clipboard managers and Universal Clipboard ignore the temporary entry.
            tempItem.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
            tempItem.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType"))
            guard board.writeObjects([tempItem]) else { return nil }
            writtenCount = board.changeCount
            _ = try PointerInput.press([cmdV], pid: pid, global: global, hold: 0.01, gap: 0.01, check: check)
            let applied = Settle.until({
                if let beforeLen, let nowLen = (AXActions.attribute(focused, kAXNumberOfCharactersAttribute) as NSNumber?)?.intValue,
                   nowLen != beforeLen { return true }
                if let beforeValue, let nowValue = AXActions.attribute(focused, kAXValueAttribute) as String?,
                   nowValue != beforeValue { return true }
                return false
            }, limit: 0.35, step: 0.005, now: { ProcessInfo.processInfo.systemUptime }, sleep: { Thread.sleep(forTimeInterval: $0) })
            return applied ? normalized.utf16.count : nil
        }
    }
    /// Interactive control roles whose nameless instances inherit visible child AXStaticText / AXImage labels or AXHelp.
    static let foldTextRoles: Set<String> = ["AXButton", "AXLink", "AXTab", "AXRadioButton", "AXCheckBox", "AXSwitch", "AXMenuItem", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle"]
    /// How long a window or control being focused is given to say it is.
    static let focusWait: TimeInterval = 0.5

    func capture(_ command: JSON) throws -> JSON {
        guard let windowId = (command["windowId"] as? NSNumber)?.uint32Value, windowId > 0,
              let pid = (command["pid"] as? NSNumber)?.int32Value, pid > 0,
              let bundleId = command["bundleId"] as? String else { throw HelperError.usage("act.capture requires windowId, pid and bundleId") }
        _ = try Self.scopedApp(pid: pid, bundleId: bundleId)
        let closed = HelperError(code: "stale-target", message: "The window was closed. Take a new snapshot.")
        guard var bounds = AXActions.windowBounds(CGWindowID(windowId), pid: pid) else { throw closed }
        let edge = (command["maxEdge"] as? NSNumber)?.intValue ?? WindowCapture.defaultEdge
        let fresh = command["fresh"] as? Bool == true
        let knownFrame = command["knownFrame"] as? String
        let marks = try CaptureMarks.parse(command["marks"]) ?? []
        let grid = (command["grid"] as? NSNumber)?.doubleValue
        // Marks and a grid are for the agent's own look; the live view is the user's and shows the window as it is.
        guard (marks.isEmpty && grid == nil) || fresh else { throw HelperError.usage("marks and grid need fresh: true") }
        var region = try CapturedFrame.region(command["region"] as? [Double], in: bounds)
        let take = { (region: CGRect, bounds: CGRect) -> JSON in
            let cursor = GhostCursor.shared.pointer(on: CGWindowID(windowId))
            return try WindowCapture.picture(windowId: windowId, pid: pid, edge: edge, cursor: cursor, fresh: fresh, knownFrame: knownFrame, region: command["region"] == nil ? nil : region,
                                             marks: marks, grid: grid, shown: region, windowBounds: bounds)
        }
        var result = try take(region, bounds)
        guard fresh, ActuatorAppDelegate.protocolVersion >= 3 else { return result }
        // The picture's frame ties its pixels to the window's size, not its place: the user may drag the
        // window while it is taken. One that changed size meanwhile is taken once more at its new size.
        guard var after = AXActions.windowBounds(windowId, pid: pid) else { throw CapturedFrame.stale }
        if after.size != bounds.size {
            bounds = after
            // A region that no longer fits the window is a picture of something that is gone.
            guard let fitted = try? CapturedFrame.region(command["region"] as? [Double], in: bounds) else { throw CapturedFrame.stale }
            region = fitted
            result = try take(region, bounds)
            guard let again = AXActions.windowBounds(windowId, pid: pid), again.size == bounds.size else { throw CapturedFrame.stale }
            after = again
        }
        if let width = result["width"] as? Int, let height = result["height"] as? Int {
            let frame = CapturedFrame(id: UUID().uuidString, windowBounds: after, region: region, pixels: CGSize(width: width, height: height))
            let key = WindowScope(session: command["sessionScope"] as? String ?? "", window: windowId)
            locked { frames[key] = (pid, bundleId, frame) }
            result["frameId"] = frame.id
            result["region"] = [region.minX, region.minY, region.width, region.height]
            if ActuatorAppDelegate.protocolVersion >= 6 {
                result["windowSize"] = [after.width, after.height]
            }
        }
        return result
    }

    func showWorkingStatus(app: String, requestId: String, scope: String, command: JSON) {
        guard command["showWorkingStatus"] as? Bool != false else { return }
        DispatchQueue.main.async { WorkingStatus.shared.show(app: app, requestId: requestId, scope: scope) }
    }

    /// The visual glide and press, only while the window is on screen. It plays beside the action, never in front of
    /// it: the action is sent at once (until protocol 6 the actuation queue slept through the glide and the press, up
    /// to half a second an action). GhostCursor lives on the main thread; this runs on an actuation queue.
    /// `quick`: the pace of an action that comes right after another (a third of the glide, a shorter press).
    func showCursor(window: CGWindowID, scope: String, at point: CGPoint, animated: Bool = true, quick: Bool = false) {
        guard GhostCursor.info(window) != nil else { return }
        DispatchQueue.main.async {
            try? WorkingStatus.shared.showCursor(window: window, scope: scope)
            if animated { try? GhostCursor.shared.press(at: point, quick: quick) } else { GhostCursor.shared.jump(to: point) }
        }
    }
}

/// The actuation role's macOS permissions: Accessibility to read and control apps, Screen Recording
/// to show and look at their windows. Nothing else adds the helper to those lists (the user can't
/// find a helper nested in Aux.app from a list's + button), so the helper's own "Enable Computer
/// Use" sheet leads there: at the first approved action that needs one, and when Settings asks for
/// it (`act.permissions`). Main thread only.
enum ComputerUseAccess {
    private static let sheet = PermissionSheet(.computerUse)
    private static var askedAt: Date?

    /// The guide alone, for a page that lists the permissions itself; its back button puts it away,
    /// and so does dropping the helper into the list.
    private static let guide = SettingsGuide(onBack: { dismissGuide() }, onAdded: { Permission.addedThisRun.insert($0); dismissGuide() })
    private static var watch: Timer?

    /// `{accessibility, screenRecording, sheetVisible, names, added}`: `added` lists what was dropped into
    /// its Settings list this run and macOS has yet to show as allowed. Never prompts.
    static func status() -> JSON {
        ["accessibility": Permission.accessibility.granted, "screenRecording": Permission.screenRecording.granted, "sheetVisible": sheet.isVisible,
         "names": ["accessibility": Permission.accessibility.title, "screenRecording": Permission.screenRecording.title],
         "added": Permission.allCases.filter { !$0.granted && $0.settled }.map(\.rawValue)]
    }

    /// Straight to `permission`'s list in System Settings, with the guide docked to that window until
    /// it is allowed. Nothing when it already is.
    static func request(_ permission: Permission) {
        guard !permission.granted else { return }
        sheet.close()
        permission.request()
        NSWorkspace.shared.open(permission.settingsURL)
        guide.show(for: permission)
        watch?.invalidate()
        // Turned on in the list is all the person can do there, whether or not this run sees it yet.
        // Where this run does see it, the guide says so before it goes.
        watch = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
            if guide.permission?.granted == true { guide.succeed { dismissGuide() } } else if guide.permission?.settled != false { dismissGuide() }
        }
    }

    private static func dismissGuide() {
        watch?.invalidate()
        watch = nil
        guide.close()
    }

    /// The user asked to allow them: the sheet, unless there is nothing left to allow.
    static func show() { sheet.show() }

    /// An approved action needed `permission`. At most once a minute, so a refusal is not asked again
    /// on every action but a closed sheet can come back without restarting Aux.
    static func ask(for permission: Permission) {
        DispatchQueue.main.async {
            if let askedAt, Date().timeIntervalSince(askedAt) < 60 { return }
            askedAt = Date()
            sheet.show(needed: [permission])
        }
    }

    static func close() { sheet.close(); dismissGuide() }
}

/// The windows Aux could act in: ordinary app windows, on screen or not (minimized, hidden, other Space).
enum Windows {
    static let editorTitle = "Focused editor"

    /// Every app's, or only one process's (`only`), which asks no other app anything.
    /// Queries per-PID Accessibility window lists concurrently so one busy app never stalls listing the rest,
    /// and includes floating app panels/popovers that expose a real Accessibility window.
    static func list(pid only: pid_t? = nil, bundleId wanted: String? = nil) -> [JSON] {
        let entries = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        struct Candidate {
            let entry: [String: Any]
            let layer: Int
            let pid: pid_t
            let id: Int
            let bounds: CGRect
            let app: NSRunningApplication
            let bundleId: String
            let onScreen: Bool
        }
        var candidates: [Candidate] = []
        var uniquePids: [pid_t] = []
        var seenPids = Set<pid_t>()
        var runningApps: [pid_t: NSRunningApplication] = [:]
        let selfPid = getpid()
        for entry in entries {
            guard let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0, layer <= 101,
                  let pid = entry[kCGWindowOwnerPID as String] as? Int32, pid != selfPid,
                  only == nil || only == pid,
                  let id = entry[kCGWindowNumber as String] as? Int, let raw = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.width >= 60, bounds.height >= 40 else { continue }
            let app: NSRunningApplication
            if let cached = runningApps[pid] {
                app = cached
            } else {
                guard let resolved = NSRunningApplication(processIdentifier: pid) else { continue }
                runningApps[pid] = resolved
                app = resolved
            }
            guard app.activationPolicy != .prohibited,
                  let bundleId = app.bundleIdentifier, wanted == nil || wanted == bundleId, !AXActions.refusedBundles.contains(bundleId) else { continue }
            let onScreen = entry[kCGWindowIsOnscreen as String] as? Bool == true
            // Non-zero floating layers (panels, popovers, HUDs) are only kept if on screen and backed by an AX window.
            if layer > 0 && !onScreen { continue }
            candidates.append(Candidate(entry: entry, layer: layer, pid: pid, id: id, bounds: bounds, app: app, bundleId: bundleId, onScreen: onScreen))
            if seenPids.insert(pid).inserted { uniquePids.append(pid) }
        }
        typealias Inventory = (byId: [CGWindowID: AXUIElement], frames: [CGRect], elements: [AXUIElement])
        let trusted = AXIsProcessTrusted()
        var inventories = Array<Inventory>(repeating: ([:], [], []), count: uniquePids.count)
        let inventoriesLock = NSLock()
        if trusted && !uniquePids.isEmpty {
            let fetch: (Int) -> Void = { index in
                let pid = uniquePids[index]
                let application = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(application, Actuator.answerWait)
                let windows: [AXUIElement] = AXActions.attribute(application, kAXWindowsAttribute) ?? []
                var found: Inventory = ([:], [], [])
                for window in windows {
                    if let wid = AXActions.windowId(of: window) { found.byId[wid] = window }
                    if let frame = AXActions.frame(of: window) {
                        found.frames.append(frame)
                        found.elements.append(window)
                    }
                }
                inventoriesLock.withLock { inventories[index] = found }
            }
            if uniquePids.count == 1 {
                fetch(0)
            } else {
                DispatchQueue.concurrentPerform(iterations: uniquePids.count, execute: fetch)
            }
        }
        var axWindows: [pid_t: Inventory] = Dictionary(minimumCapacity: uniquePids.count)
        for (index, pid) in uniquePids.enumerated() { axWindows[pid] = inventories[index] }
        var result: [JSON] = []
        for item in candidates {
            let inv = axWindows[item.pid] ?? ([:], [], [])
            let match = inv.byId[CGWindowID(item.id)] ?? AXActions.pick(inv.frames, bounds: item.bounds).map { inv.elements[$0] }
            // Off-screen windows and floating-layer panels without an Accessibility window are internal surfaces.
            guard (item.layer == 0 && item.onScreen) || match != nil else { continue }
            if item.layer > 0, let match, AX.string(match, kAXSubroleAttribute) == "AXSystemFloatingWindow" { continue }
            var window: JSON = ["windowId": item.id, "pid": Int(item.pid), "bundleId": item.bundleId, "app": item.app.localizedName ?? item.bundleId,
                                "onScreen": item.onScreen, "appHidden": item.app.isHidden,
                                "bounds": ["x": Int(item.bounds.minX), "y": Int(item.bounds.minY), "width": Int(item.bounds.width), "height": Int(item.bounds.height)]]
            window["title"] = (item.entry[kCGWindowName as String] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? match.flatMap { AX.string($0, kAXTitleAttribute) }
            if let match, AXActions.attribute(match, kAXMinimizedAttribute) as Bool? == true { window["minimized"] = true }
            if item.layer > 0 { window["floating"] = true }
            result.append(window)
        }
        if ActuatorAppDelegate.protocolVersion >= 6, AXIsProcessTrusted(), let app = NSWorkspace.shared.frontmostApplication,
           app.processIdentifier != getpid(), app.activationPolicy != .prohibited,
           only == nil || only == app.processIdentifier, let bundleId = app.bundleIdentifier, wanted == nil || wanted == bundleId,
           !AXActions.refusedBundles.contains(bundleId), let editor = AX.detachedEditor(pid: app.processIdentifier) {
            let id = Int(editor.windowID), pid = Int(app.processIdentifier), bounds = editor.bounds
            result.removeAll { $0["windowId"] as? Int == id && $0["pid"] as? Int == pid }
            var entry: JSON = ["windowId": id, "pid": pid, "bundleId": bundleId, "app": app.localizedName ?? bundleId,
                               "title": editorTitle, "detachedEditor": true, "onScreen": true, "appHidden": false,
                               "bounds": ["x": Int(bounds.minX), "y": Int(bounds.minY), "width": Int(bounds.width), "height": Int(bounds.height)]]
            if let parentWindowID = editor.parentWindowID { entry["parentWindowId"] = Int(parentWindowID) }
            result.insert(entry, at: 0)
        }
        return result
    }
}
