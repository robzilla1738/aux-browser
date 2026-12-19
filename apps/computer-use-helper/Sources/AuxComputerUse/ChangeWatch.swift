import AppKit
import ApplicationServices
import AuxComputerUseKit

typealias Settle = AuxComputerUseKit.Settle

struct ObserverScopes {
    private var scopes: [pid_t: Set<String>] = [:]

    mutating func retain(pid: pid_t, scope: String) { scopes[pid, default: []].insert(scope) }
    mutating func forget(pid: pid_t) { scopes.removeValue(forKey: pid) }

    mutating func release(scope: String) -> [pid_t] {
        let affected = scopes.compactMap { $0.value.contains(scope) ? $0.key : nil }
        return affected.filter { pid in
            scopes[pid]?.remove(scope)
            if scopes[pid]?.isEmpty == true { scopes.removeValue(forKey: pid); return true }
            return false
        }
    }
}

/// Listens to the Accessibility notifications of the apps Aux is attached to, so an action can wait until
/// its app has stopped changing (`Settle`). One observer per process, on the application element, which
/// hears every element's. An observer is made and dropped on the actuation queue, never on the main
/// thread (an app that has stopped answering must not hold up the helper's own menu and its Stop); its
/// callbacks run on the main run loop and only count, under the lock.
final class ChangeWatch {
    static let shared = ChangeWatch()

    /// What an app posts when something a snapshot shows may have changed. A window that only moves is
    /// left out: the user may drag it while Aux works, and a read places controls within their window.
    static let notifications: [String] = [
        kAXValueChangedNotification, kAXTitleChangedNotification, kAXUIElementDestroyedNotification, kAXCreatedNotification,
        kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification,
        kAXApplicationActivatedNotification, kAXApplicationDeactivatedNotification,
        kAXWindowCreatedNotification, kAXSheetCreatedNotification, kAXDrawerCreatedNotification,
        kAXWindowMiniaturizedNotification, kAXWindowDeminiaturizedNotification, kAXResizedNotification,
        kAXSelectedChildrenChangedNotification, kAXSelectedRowsChangedNotification, kAXSelectedColumnsChangedNotification,
        kAXSelectedCellsChangedNotification, kAXSelectedTextChangedNotification,
        kAXRowCountChangedNotification, kAXRowExpandedNotification, kAXRowCollapsedNotification, kAXLayoutChangedNotification,
        kAXMenuOpenedNotification, kAXMenuClosedNotification, kAXMenuItemSelectedNotification, kAXElementBusyChangedNotification,
        "AXLoadComplete", "AXLiveRegionChanged", "AXExpandedChanged",
    ]

    /// Where an action began: how many notifications its app had posted by then, whether the whole app was
    /// already flooding, individual noisy elements to ignore (blinking carets/clocks), and its menus.
    struct Mark {
        let pid: pid_t
        let count: Int
        let noisy: Bool
        let noisyElements: Set<AXKey>
        let menusOpen: Int
        let menusClosed: Int
    }

    private final class Entry {
        let observer: AXObserver
        var count = 0, contentCount = 0, last: TimeInterval = 0
        /// Per-element recent timestamps (for per-element noise isolation without false app-wide noise).
        var recentByElement: [AXKey: [TimeInterval]] = [:]
        /// Recent notifications across the process (excluding our own recent action windows).
        var recentEvents: [(time: TimeInterval, key: AXKey)] = []
        /// Last time Aux itself dispatched an action to this pid, so our own action bursts aren't misclassified as background noise.
        var lastAuxAction: TimeInterval = 0
        var menusOpen = 0, menusClosed = 0
        /// Which element each notification named, by the notification's number (`count` when it came), so a read can
        /// tell what changed since an earlier one. The oldest are let go past `ChangeLog.kept`; a question about a
        /// time before what is kept answers nil, which means "anything may have changed".
        var changes = ChangeLog()
        /// Filtered events `(serial, time, key)` kept for active `settle` calls so noisy elements can be excluded cleanly.
        var timeline: [(serial: Int, time: TimeInterval, key: AXKey)] = []
        init(_ observer: AXObserver) { self.observer = observer }
    }

    private let lock = NSCondition()
    private var entries: [pid_t: Entry] = [:] // under the lock
    // A new observer must never reuse an old row index after a detach and reattach.
    private var nextContentSerial = 0
    private var owners = ObserverScopes()

    /// Starts listening to `pid`, unless it already is, and lets go of processes that have ended. A process
    /// that can't be listened to (no Accessibility, or it doesn't answer) is left out; its actions keep
    /// their fixed wait, and the next snapshot asks again.
    func attach(pid: pid_t, scope: String) {
        let known = lock.withLock { Array(entries.keys) }
        for gone in known where NSRunningApplication(processIdentifier: gone)?.isTerminated != false { drop(gone) }
        let alreadyWatching = lock.withLock {
            guard entries[pid] != nil else { return false }
            owners.retain(pid: pid, scope: scope)
            return true
        }
        guard !alreadyWatching, AXIsProcessTrusted() else { return }
        var created: AXObserver?
        guard AXObserverCreate(pid, { _, element, notification, _ in
            var pid: pid_t = 0
            AXUIElementGetPid(element, &pid)
            ChangeWatch.shared.note(pid, notification as String, element: element)
        }, &created) == .success, let created else { return }
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, Actuator.answerWait)
        var heard = 0
        for name in Self.notifications {
            let status = AXObserverAddNotification(created, application, name as CFString, nil)
            // An app that isn't answering is not asked thirty more times.
            if status == .cannotComplete { return }
            if status == .success { heard += 1 }
        }
        guard heard > 0 else { return }
        lock.withLock {
            entries[pid] = Entry(created)
            nextContentSerial += 1
            entries[pid]?.contentCount = nextContentSerial
            owners.retain(pid: pid, scope: scope)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
    }

    private func drop(_ pid: pid_t) {
        let entry = lock.withLock {
            owners.forget(pid: pid)
            return entries.removeValue(forKey: pid)
        }
        guard let entry else { return }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(entry.observer), .defaultMode)
    }

    func detach(scope: String) {
        for pid in lock.withLock({ owners.release(scope: scope) }) { drop(pid) }
    }

    /// Stops listening to every process (`act.release`).
    func detachAll() {
        for pid in lock.withLock({ Array(entries.keys) }) { drop(pid) }
    }

    /// Records that Aux is dispatching an action to `pid` so the resulting app notifications aren't miscounted as background noise.
    func noteAction(pid: pid_t) {
        let now = ProcessInfo.processInfo.systemUptime
        lock.withLock {
            entries[pid]?.lastAuxAction = now
        }
    }

    private func note(_ pid: pid_t, _ notification: String, element: AXUIElement) {
        lock.withLock {
            defer { lock.broadcast() }
            guard let entry = entries[pid] else { return }
            let key = AXKey(element: element)
            let now = ProcessInfo.processInfo.systemUptime
            entry.changes.record(key, at: entry.count + 1)
            if notification == kAXMenuOpenedNotification { entry.menusOpen += 1 }
            // A menu already open when listening began closes without having been counted open.
            if notification == kAXMenuClosedNotification { entry.menusOpen = max(0, entry.menusOpen - 1); entry.menusClosed += 1 }
            entry.count += 1
            if notification != kAXCreatedNotification && notification != kAXUIElementDestroyedNotification {
                nextContentSerial += 1
                entry.contentCount = nextContentSerial
            }
            entry.last = now
            entry.timeline.append((entry.count, now, key))
            if entry.timeline.count > 256 { entry.timeline.removeFirst(entry.timeline.count - 128) }
            // Only count notifications arriving outside Aux's own immediate action response window (~0.25s)
            // toward background noise, so back-to-back Aux actions never falsely mark an app noisy.
            if now - entry.lastAuxAction > 0.25 {
                var list = entry.recentByElement[key] ?? []
                list.append(now)
                if list.count > Settle.noisyCount { list.removeFirst() }
                entry.recentByElement[key] = list
                if entry.recentByElement.count > 64 {
                    let cutoff = now - Settle.noisyWindow
                    entry.recentByElement = entry.recentByElement.filter { ($0.value.last ?? 0) >= cutoff }
                }
                entry.recentEvents.append((now, key))
                let cutoff = now - Settle.noisyWindow
                if entry.recentEvents.count > Settle.noisyAppCount * 2 {
                    entry.recentEvents.removeAll { $0.time < cutoff }
                }
            }
        }
    }

    /// Whether `pid` is listened to.
    func watching(pid: pid_t) -> Bool { lock.withLock { entries[pid] != nil } }

    /// How many notifications `pid` has posted so far; nil when it isn't listened to.
    func serial(pid: pid_t) -> Int? { lock.withLock { entries[pid]?.count } }

    /// Notifications excluding transient view creation/destruction (e.g. AppKit recycling offscreen table cells during a read).
    func contentSerial(pid: pid_t) -> Int? { lock.withLock { entries[pid]?.contentCount } }

    /// The elements `pid` named in a notification since `serial`; nil when it isn't listened to or the log no longer
    /// reaches back that far (then anything may have changed).
    func changed(pid: pid_t, since serial: Int) -> Set<AXKey>? {
        lock.withLock { entries[pid]?.changes.since(serial) }
    }

    /// Blocks until `pid` posts a notification after `serial`, or `timeout` passes; → whether one came. For a wait on
    /// what an app shows (`act.wait`): it wakes on the app's own word instead of polling. An app not listened to waits
    /// out the timeout, and the caller looks again.
    func waitForActivity(pid: pid_t, after serial: Int, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        lock.lock()
        defer { lock.unlock() }
        while (entries[pid]?.count ?? serial) <= serial {
            if !lock.wait(until: deadline) { return false }
        }
        return true
    }

    /// nil when `pid` isn't listened to.
    func mark(pid: pid_t) -> Mark? {
        let now = ProcessInfo.processInfo.systemUptime
        return lock.withLock {
            guard let entry = entries[pid] else { return nil }
            let cutoff = now - Settle.noisyWindow
            let noisySet = Settle.noisyElements(history: entry.recentByElement, now: now)
            let recentWindow = entry.recentEvents.filter { $0.time >= cutoff && !noisySet.contains($0.key) }
            let distinctNoisy = Set(recentWindow.map(\.key)).count
            let appNoisy = recentWindow.count >= Settle.noisyAppCount && distinctNoisy >= Settle.noisyAppElements
            entry.lastAuxAction = now
            return Mark(pid: pid, count: entry.count, noisy: appNoisy, noisyElements: noisySet, menusOpen: entry.menusOpen, menusClosed: entry.menusClosed)
        }
    }

    /// Blocks the calling (actuation) thread until the app has settled after the action that began at `mark`,
    /// waking immediately on `NSCondition.broadcast()` instead of busy-polling.
    /// Individual noisy elements (clocks, blinking carets) are filtered out per-element so they never stall
    /// unrelated controls; only a genuinely flooding app falls back to the fixed wait.
    func settle(_ mark: Mark, first: TimeInterval, fixed: TimeInterval? = nil, least: TimeInterval = Settle.leastFirst) -> Settle.Outcome {
        func filteredActivityLocked(_ entry: Entry?) -> (count: Int, last: TimeInterval) {
            guard let entry else { return (0, 0) }
            let total = entry.count - mark.count
            guard total > 0 else { return (0, 0) }
            if mark.noisyElements.isEmpty { return (total, entry.last) }
            if let oldest = entry.timeline.first?.serial, oldest > mark.count + 1 { return (total, entry.last) }
            var matched = 0
            var lastTime: TimeInterval = 0
            for item in entry.timeline where item.serial > mark.count {
                if !mark.noisyElements.contains(item.key) {
                    matched += 1
                    lastTime = item.time
                }
            }
            return (matched, lastTime)
        }
        // An action in an open menu (an item chosen from a pop-up, a click that dismisses it) is not applied until the
        // menu has closed: read before that, the pop-up still shows its old choice and a Save after it saves that.
        var first = first
        if mark.menusOpen > 0 {
            let menuDeadline = Date().addingTimeInterval(Settle.menuLimit)
            lock.lock()
            while (entries[mark.pid]?.menusClosed ?? .max) <= mark.menusClosed {
                if !lock.wait(until: menuDeadline) { break }
            }
            lock.unlock()
            first = max(first, Settle.afterMenu)
        }
        // A batch's step before its last (`least` 0) goes straight on: the next step reads what it needs, and the batch
        // waits for the app once, after its last step.
        if least == 0 {
            let count = lock.withLock { filteredActivityLocked(entries[mark.pid]).count }
            return Settle.Outcome(activity: count, settled: false)
        }
        if mark.noisy {
            Thread.sleep(forTimeInterval: fixed ?? first)
            let count = lock.withLock { filteredActivityLocked(entries[mark.pid]).count }
            return Settle.Outcome(activity: count, settled: false)
        }
        let firstWait = max(first, least)
        let start = ProcessInfo.processInfo.systemUptime
        lock.lock()
        defer { lock.unlock() }
        while true {
            let now = ProcessInfo.processInfo.systemUptime
            let elapsed = now - start
            let (count, last) = filteredActivityLocked(entries[mark.pid])
            if count == 0 {
                let remaining = firstWait - elapsed
                if remaining <= 0 { return Settle.Outcome(activity: 0, settled: true) }
                _ = lock.wait(until: Date().addingTimeInterval(remaining))
                continue
            }
            let silence = now - last
            if silence >= Settle.quiet { return Settle.Outcome(activity: count, settled: true) }
            if elapsed >= Settle.limit { return Settle.Outcome(activity: count, settled: false) }
            let remaining = min(Settle.quiet - silence, Settle.limit - elapsed)
            if remaining <= 0 { return Settle.Outcome(activity: count, settled: elapsed < Settle.limit) }
            _ = lock.wait(until: Date().addingTimeInterval(remaining))
        }
    }
}

/// The elements an app named in its notifications, by the notification's number, newest last. Pure, so it is unit-tested.
struct ChangeLog {
    /// Notifications kept to answer "what changed since": a busy app's few seconds, or many quiet minutes.
    static let kept = 20_000
    private var entries: [(serial: Int, key: AXKey)] = []
    private var dropped = 0 // the newest serial no longer kept

    mutating func record(_ key: AXKey, at serial: Int) {
        entries.append((serial, key))
        if entries.count > Self.kept + Self.kept / 4 {
            let cut = entries.count - Self.kept
            dropped = entries[cut - 1].serial
            entries.removeFirst(cut)
        }
    }

    /// The elements named after `serial`; nil when some of them may have been let go.
    func since(_ serial: Int) -> Set<AXKey>? {
        guard serial >= dropped else { return nil }
        var keys = Set<AXKey>()
        for entry in entries.reversed() {
            if entry.serial <= serial { break }
            keys.insert(entry.key)
        }
        return keys
    }
}
