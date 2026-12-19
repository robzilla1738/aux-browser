import AppKit
import ApplicationServices

/// A lasting id for each element a read names (`u1`, `u2`…, protocol 6): the same element keeps it from read to read
/// while Aux is attached, so a step can name a control without a new read, and a read can say only what changed.
struct ElementIds {
    struct Known { let element: AXUIElement; let pid: pid_t; let role: String? }
    private var ids: [AXKey: String] = [:]
    private var known: [String: Known] = [:]
    private var next = 0
    private var owners: [String: Set<Actuator.WindowScope>] = [:]
    private var bySession: [String: Set<String>] = [:]

    mutating func id(for element: AXUIElement, pid: pid_t, role: String?, session: String = "", window: CGWindowID = 0) -> String {
        let key = AXKey(element: element)
        let id: String
        if let existing = ids[key] {
            id = existing
        } else {
            next += 1
            id = "u\(next)"
            ids[key] = id
            known[id] = Known(element: element, pid: pid, role: role)
        }
        if owners[id, default: []].insert(.init(session: session, window: window)).inserted {
            bySession[session, default: []].insert(id)
        }
        return id
    }

    func element(_ id: String, session: String = "", window: CGWindowID = 0) -> Known? {
        guard owners[id]?.contains(.init(session: session, window: window)) == true else { return nil }
        return known[id]
    }

    mutating func release(session: String) {
        guard let released = bySession.removeValue(forKey: session) else { return }
        for id in released {
            let remaining = owners[id]?.filter { $0.session != session }
            if let remaining, !remaining.isEmpty {
                owners[id] = remaining
            } else {
                owners[id] = nil
                if let old = known.removeValue(forKey: id) { ids[AXKey(element: old.element)] = nil }
            }
        }
    }
}

extension DispatchQueue {
    /// The label of the queue the caller runs on.
    static var currentLabel: String { String(cString: __dispatch_queue_get_label(nil)) }
}

extension Actuator {
    /// FNV-1a, 64 bits, of a value's UTF-8: which of two reads' values differ, without carrying either.
    static func hash(_ text: String) -> String {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in text.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100_0000_01b3 }
        return String(hash, radix: 16)
    }

    /// The default length of a value carried inline when a read asks for hashes (`values: "hash"`).
    static let defaultInline = 64

    /// A read's entries as the command asked for their values: whole (the default), or (`values: "hash"`) each value longer
    /// than `inline` UTF-16 units as its prefix up to `inline` UTF-16 units (without splitting surrogate pairs or grapheme
    /// clusters), its hash and its length in UTF-16 units, the unit `act.readText` pages by.
    static func shapeValues(_ entries: [JSON], mode: String?, inline: Int?) -> [JSON] {
        guard mode == "hash" else { return entries }
        let inline = max(0, inline ?? defaultInline)
        return entries.map { entry in
            guard let value = entry["value"] as? String, value.utf16.count > inline else { return entry }
            var prefix = ""
            var units = 0
            for ch in value {
                let next = units + ch.utf16.count
                if next > inline { break }
                prefix.append(ch)
                units = next
            }
            var shaped = entry
            shaped["value"] = prefix
            shaped["valueHash"] = hash(value)
            shaped["valueLength"] = value.utf16.count
            shaped["valueCut"] = true
            return shaped
        }
    }

    /// What changed between two reads of a window, by each control's lasting id: the entries that are new or read
    /// differently, the ids no longer there, `[id, ref]` for each unchanged control whose ref is new, and how many are as
    /// they were. Pure, so it is unit-tested.
    static func delta(from old: [JSON], to new: [JSON]) -> (changed: [JSON], removed: [String], moved: [[String]], unchanged: Int) {
        func withoutRef(_ entry: JSON) -> NSDictionary { var entry = entry; entry["ref"] = nil; return entry as NSDictionary }
        var before: [String: JSON] = [:]
        for entry in old { if let id = entry["id"] as? String { before[id] = entry } }
        var changed: [JSON] = [], moved: [[String]] = [], unchanged = 0, seen = Set<String>()
        for entry in new {
            guard let id = entry["id"] as? String else { changed.append(entry); continue }
            seen.insert(id)
            guard let prior = before[id], withoutRef(prior).isEqual(withoutRef(entry)) else { changed.append(entry); continue }
            unchanged += 1
            if let ref = entry["ref"] as? String, prior["ref"] as? String != ref { moved.append([id, ref]) }
        }
        let removed = old.compactMap { $0["id"] as? String }.filter { !seen.contains($0) }
        return (changed, removed, moved, unchanged)
    }

    // MARK: act.do

    /// The extra actions `act.do` takes beside Accessibility's: a click with the pointer, and raising a window.
    static let pointerActions: Set<String> = ["click", "doubleClick", "rightClick"]

    /// Finds a control in a read's entries by what a person would call it: every word of `name` in its title, description,
    /// value, placeholder or identifier, its role when given ("button" or "AXButton"), inside the control `within` names.
    /// The best first: a name read exactly, then a control on screen, then the window's order. Pure, so it is unit-tested.
    static func locate(_ entries: [JSON], name: String?, role: String?, within: String?) -> [JSON] {
        func text(_ entry: JSON) -> String {
            ["title", "description", "value", "placeholder", "identifier", "symbol"].compactMap { entry[$0] as? String }.joined(separator: " ").lowercased()
        }
        func matches(_ entry: JSON, _ wanted: [Substring]) -> Bool { let text = text(entry); return wanted.allSatisfy { text.contains($0) } }
        let wanted = searchWords(name), around = searchWords(within)
        let roleWanted = role.map { $0.hasPrefix("AX") ? $0.lowercased() : "ax" + $0.lowercased() }
        let containers = around.isEmpty ? [] : entries.filter { matches($0, around) }.compactMap { $0["treePath"] as? String }
        // Prefer a direct control match. When the words span cells, the row itself
        // is the target. Never promote one of its unrelated buttons to a match.
        var rows: [String: String] = [:]
        if wanted.count > 1, roleWanted == nil || roleWanted == "axrow" {
            for entry in entries {
                guard let path = entry["treePath"] as? String else { continue }
                if entry["role"] as? String == "AXRow" { rows[path] = text(entry); continue }
                var parent = path[...]
                while let dot = parent.lastIndex(of: ".") {
                    parent = parent[..<dot]
                    let key = String(parent)
                    guard rows[key] != nil else { continue }
                    if roleWanted == nil && matches(entry, wanted) { rows[key] = nil }
                    else { rows[key]?.append(" " + text(entry)) }
                    break
                }
            }
        }
        let found = entries.filter { entry in
            if let roleWanted, (entry["role"] as? String)?.lowercased() != roleWanted { return false }
            if !wanted.isEmpty, !matches(entry, wanted) {
                guard let path = entry["treePath"] as? String, let row = rows[path],
                      wanted.allSatisfy({ row.contains($0) }) else { return false }
            }
            if !around.isEmpty {
                guard let path = entry["treePath"] as? String, containers.contains(where: { path.hasPrefix($0 + ".") }) else { return false }
            }
            return true
        }
        let exact = name?.lowercased()
        func rank(_ entry: JSON) -> Int {
            let named = [entry["title"], entry["description"]].contains { ($0 as? String)?.lowercased() == exact }
            return (named ? 0 : 2) + (entry["offscreen"] as? Bool == true ? 1 : 0)
        }
        return found.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }.map(\.element)
    }

    /// The window a command names: by its snapshot, else by `windowId` and `pid` with a fresh read of it (`find` narrows it
    /// to what `name` names). → the snapshot, and whether it was read for this command.
    private func windowSnapshot(id: String, _ command: JSON, find: String?) throws -> (Snapshot, NSRunningApplication, fresh: Bool) {
        guard let bundleId = command["bundleId"] as? String else { throw HelperError.usage("name the app by bundleId") }
        if let snapshotId = command["snapshot"] as? String {
            let (snapshot, app) = try liveSnapshot(command, snapshotId, bundleId: bundleId)
            return (snapshot, app, false)
        }
        guard command["windowId"] != nil, command["pid"] != nil else { throw HelperError.usage("name the window by snapshot, or by windowId and pid") }
        var read: JSON = ["windowId": command["windowId"] as Any, "pid": command["pid"] as Any, "bundleId": bundleId]
        for field in ["sessionScope", "showWorkingStatus"] { read[field] = command[field] }
        read["find"] = find
        read[Self.ownRead] = true
        let made = try snapshot(read, requestId: id)
        guard let snapshotId = made["snapshot"] as? String else { throw HelperError.failed("The window could not be read.") }
        let (snapshot, app) = try liveSnapshot(command, snapshotId, bundleId: bundleId)
        return (snapshot, app, true)
    }

    /// Finds a control, acts on it and reads it back, in one command (`act.do`, protocol 6): what took a read, an action
    /// and another read. A control named by `name` that the given read doesn't hold is looked for in a fresh one.
    func doAction(id: String, _ command: JSON, least: TimeInterval = Settle.leastFirst) throws -> JSON {
        guard let action = command["action"] as? String,
              AXActions.allActions.contains(action) || Self.pointerActions.contains(action) || action == "raise" else {
            throw HelperError.usage("action must be an Accessibility action, click, doubleClick, rightClick or raise")
        }
        let value = command["value"] as? String
        if AXActions.valueActions.contains(action), value == nil { throw HelperError.usage("\(action) requires value") }
        let byName = command["ref"] == nil && command["elementId"] == nil
        let name = command["name"] as? String, role = command["role"] as? String, within = command["within"] as? String
        // A read for a name alone finds it among every control, scrolled away or not; one with `within` needs the container too.
        var (snapshot, app, fresh) = try windowSnapshot(id: id, command, find: byName && within == nil ? name : nil)
        var target: Target
        var located: JSON?
        if byName {
            var found = Self.locate(snapshot.entries, name: name, role: role, within: within)
            if found.isEmpty && !fresh {
                var again = command
                again["snapshot"] = nil
                again["windowId"] = Int(snapshot.windowId)
                again["pid"] = Int(snapshot.pid)
                (snapshot, app, fresh) = try windowSnapshot(id: id, again, find: within == nil ? name : nil)
                found = Self.locate(snapshot.entries, name: name, role: role, within: within)
            }
            let nth = (command["nth"] as? NSNumber)?.intValue ?? 1
            guard found.count >= nth, let ref = found[nth - 1]["ref"] as? String, let element = snapshot.elements[ref] else {
                var error = HelperError(code: "not-found", message: "No control\(name.map { " named \"\($0)\"" } ?? "")\(role.map { " with role \($0)" } ?? "") in the window\(found.isEmpty ? "" : " (found \(found.count))").")
                error.reason = "matches: \(found.count)"
                throw error
            }
            target = element
            located = found[nth - 1]
            located?["matches"] = found.count
        } else {
            target = try element(command, in: snapshot)
        }
        var step = command
        step["snapshot"] = snapshot.id
        if let ref = located?["ref"] as? String { step["ref"] = ref }
        var result: JSON
        let isAXAction = AXActions.allActions.contains(action)
        let offered = isAXAction && action != "scrollToVisible" ? AXActions.offered(target.element, role: target.fingerprint.role, subrole: target.fingerprint.subrole) : []
        let knownSecure: Bool? = (!byName || fresh || target.fingerprint.isSecure) ? target.fingerprint.isSecure : nil
        if isAXAction, offered.contains(action) || action == "scrollToVisible" {
            result = try performOn(id: id, step, snapshot: snapshot, target: target, app: app, action: action, value: value, least: least,
                                   knownOffered: action == "scrollToVisible" ? nil : offered, secure: knownSecure)
            // A disappearing editor may have remounted after accepting the edit. Reconcile it from a fresh snapshot.
            if AXActions.valueActions.contains(action), let textValue = value, command["fallback"] as? String != "none",
               result["axError"] as? Int != Int(AXError.invalidUIElement.rawValue),
               (result["performed"] as? Bool == false || result["valueMatches"] as? Bool == false) {
                if let fallbackResult = try byHandTextEdit(id: id, command: step, snapshot: snapshot, target: target, action: action, value: textValue, least: least) {
                    result = fallbackResult
                } else if result["secureInput"] == nil {
                    let diag = SecureInput.current()
                    if diag.active { result.merge(diag.jsonFields) { _, new in new } }
                }
            }
        } else if AXActions.valueActions.contains(action), let textValue = value, command["fallback"] as? String != "none",
                  let fallbackResult = try byHandTextEdit(id: id, command: step, snapshot: snapshot, target: target, action: action, value: textValue, least: least) {
            result = fallbackResult
        } else if Self.pointerActions.contains(action) || (action == "press" && command["fallback"] as? String != "none") {
            // A control that offers no press (a custom view, a canvas item) is clicked where it shows.
            step["kind"] = action == "press" ? "click" : action
            step["points"] = nil
            if step["ref"] == nil && step["elementId"] == nil { step["elementId"] = locked { elementIds.id(for: target.element, pid: snapshot.pid, role: target.fingerprint.role, session: snapshot.session, window: snapshot.windowId) } }
            result = try pointer(id: id, step, least: least)
            result["via"] = "pointer"
        } else if action == "raise" {
            try beginDispatch(id)
            let status = AXUIElementPerformAction(target.element, kAXRaiseAction as CFString)
            result = ["performed": status == .success, "axError": Int(status.rawValue), "action": action]
        } else {
            var error = HelperError(code: "unsupported-action", message: "That control doesn't support \(action) through Accessibility.")
            error.reason = offered.isEmpty ? "no-actions" : "offers: " + offered.joined(separator: ", ")
            throw error
        }
        result["snapshot"] = snapshot.id
        result["action"] = action
        if let ref = step["ref"] as? String { result["ref"] = ref }
        result["elementId"] = command["elementId"] as? String ?? locked { elementIds.id(for: target.element, pid: snapshot.pid, role: target.fingerprint.role, session: snapshot.session, window: snapshot.windowId) }
        if let located { result["located"] = located }
        if fresh { result["read"] = true }
        if command["readBack"] as? Bool != false {
            let element = Self.readBack(target.element, secure: target.fingerprint.isSecure)
            result["element"] = element
            let state = Self.compactState(element)
            if !state.isEmpty { result["after"] = state }
        }
        result.merge(Self.evidence(result)) { old, _ in old }
        if snapshot.scope == "window",
           let afterSnapshot = inlineAfterDelta(id: id, command: command, windowId: snapshot.windowId, pid: snapshot.pid, bundleId: snapshot.bundleId) {
            result["afterSnapshot"] = afterSnapshot
        }
        return result
    }

    /// In-process pointer + select-all + type/paste fallback when a text field does not accept direct AXValue writes,
    /// saving 4-5 Node/Swift IPC round-trips and redundant AX tree walks.
    private func byHandTextEdit(id: String, command: JSON, snapshot: Snapshot, target: Target, action: String, value: String, least: TimeInterval) throws -> JSON? {
        guard AXActions.isTextRole(target.fingerprint.role, subrole: target.fingerprint.subrole) else { return nil }
        if target.fingerprint.isSecure && command["credential"] as? Bool != true { return nil }
        guard let frame = AXActions.frame(of: target.element), !frame.isEmpty,
              let winFrame = AXActions.frame(of: snapshot.window) ?? snapshot.origin,
              winFrame.intersects(frame) else { return nil }
        let targetId = command["elementId"] as? String ?? locked {
            elementIds.id(for: target.element, pid: snapshot.pid, role: target.fingerprint.role, session: snapshot.session, window: snapshot.windowId)
        }
        var base: JSON = ["snapshot": snapshot.id, "bundleId": snapshot.bundleId, "elementId": targetId]
        for field in ["sessionScope", "showWorkingStatus"] where command[field] != nil { base[field] = command[field] }
        let typedResult: JSON
        let before = dispatchCount(id)
        var activated = false
        do {
            var clickCmd = base
            clickCmd["kind"] = "click"
            clickCmd["cursor"] = command["cursor"] ?? true
            let click = try pointer(id: id, clickCmd, least: 0)
            activated = click["targetActivated"] as? Bool == true

            var selectCmd = base
            selectCmd["keys"] = ["cmd+a"]
            let selection = try keys(id: id, selectCmd, least: 0)
            activated = activated || selection["targetActivated"] as? Bool == true

            var editCmd = base
            editCmd["preserveFocus"] = true
            if let credential = command["credential"] { editCmd["credential"] = credential }
            if value.isEmpty { editCmd["keys"] = ["delete"] } else { editCmd["text"] = value }
            typedResult = try keys(id: id, editCmd, least: least)
        } catch var error as HelperError {
            // The app may already hold the selection or part of the edit. A nil result invites a second fallback.
            if dispatchCount(id) != before {
                error.reason = "sent"
                throw error
            }
            if error.code == "cancelled" || error.reason == "sent" || (error.events ?? 0) > 0 { throw error }
            return nil
        }
        var out: JSON = ["performed": true, "action": action, "via": "pointer", "byHand": "keys",
                         "targetActivated": activated || typedResult["targetActivated"] as? Bool == true]
        for key in ["secureInput", "secureInputPid", "secureInputApp", "secureInputBundleId"] where typedResult[key] != nil {
            out[key] = typedResult[key]
        }
        if target.fingerprint.isSecure {
            out["readBack"] = ["unavailable": true, "redacted": true]
        } else if let readValue = AXActions.valueText(AX.attribute(target.element, kAXValueAttribute)) {
            out["readBack"] = ["value": readValue]
            out["valueMatches"] = readValue == value
        } else {
            out["readBack"] = ["unavailable": true]
            out["uncertainty"] = "The field value could not be read back."
        }
        return out
    }

    /// Optional inline post-action snapshot delta (`afterDelta: true`), eliminating the extra `act.snapshot` round-trip.
    private func inlineAfterDelta(id: String, command: JSON, windowId: CGWindowID, pid: pid_t, bundleId: String) -> JSON? {
        guard command["afterDelta"] as? Bool == true, windowId != 0 else { return nil }
        var snap: JSON = ["windowId": Int(windowId), "pid": Int(pid), "bundleId": bundleId, Self.ownRead: true]
        for field in ["sessionScope", "showWorkingStatus", "since", "values", "valueInline"] where command[field] != nil {
            snap[field] = command[field]
        }
        return try? snapshot(snap, requestId: id)
    }

    static func compactState(_ data: JSON) -> JSON {
        data.filter { ["enabled", "focused", "selected", "expanded"].contains($0.key) && $0.value is Bool }
    }

    static func evidence(_ data: JSON) -> JSON {
        if data["evidenceStatus"] != nil {
            return data.filter { ["evidenceStatus", "evidenceSource", "uncertainty"].contains($0.key) }
        }
        if data["performed"] as? Bool == false {
            return ["evidenceStatus": "not-dispatched", "evidenceSource": "none"]
        }
        let matches = ["valueMatches", "stateMatches", "met"].compactMap { data[$0] as? Bool }
        if !matches.isEmpty {
            return ["evidenceStatus": matches.contains(false) ? "contradicted" : "verified",
                    "evidenceSource": data["valueMatches"] != nil ? "value" : "ax"]
        }
        return ["evidenceStatus": "dispatched-unverified", "evidenceSource": "none",
                "uncertainty": "No expected change was read back."]
    }

    /// A control as it reads now: role, title, value (never a secure field's), enabled, focused, selected, expanded and
    /// its place on screen.
    static func readBack(_ element: AXUIElement, secure knownSecure: Bool = false,
                         read: (AXUIElement, [String]) -> [String: Any] = AXActions.read) -> JSON {
        var names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXEnabledAttribute,
                     kAXFocusedAttribute, kAXSelectedAttribute, kAXDisclosingAttribute, kAXPositionAttribute, kAXSizeAttribute]
        if !knownSecure { names.append(kAXValueAttribute) }
        let values = read(element, names)
        var entry: JSON = [:]
        let role = AXActions.text(values[kAXRoleAttribute])
        let subrole = AXActions.text(values[kAXSubroleAttribute])
        entry["role"] = role
        entry["subrole"] = subrole
        entry["title"] = AXActions.text(values[kAXTitleAttribute])
        entry["description"] = AXActions.text(values[kAXDescriptionAttribute])
        let secure = knownSecure || AX.isSecure(role: role, subrole: subrole)
        if secure { entry["redacted"] = true } else { entry["value"] = AXActions.valueText(values[kAXValueAttribute] as CFTypeRef?) }
        entry["enabled"] = values[kAXEnabledAttribute] as? Bool
        entry["focused"] = values[kAXFocusedAttribute] as? Bool
        entry["selected"] = values[kAXSelectedAttribute] as? Bool
        entry["expanded"] = values[kAXDisclosingAttribute] as? Bool
        if let frame = AXActions.rect(position: values[kAXPositionAttribute], size: values[kAXSizeAttribute]) {
            entry["screenFrame"] = [Int(frame.minX), Int(frame.minY), Int(frame.width), Int(frame.height)]
        }
        if role == nil { entry["gone"] = true }
        return entry
    }

    // MARK: act.batch

    /// The commands a batch may hold.
    static let batchSteps: Set<String> = ["act.do", "act.perform", "act.pointer", "act.keys", "act.wait", "act.text", "act.window", "act.capture", "act.recognize"]

    /// A command can receive a valid AX reply without applying its effect. A batch must stop at that result too.
    static func batchStepSucceeded(_ data: JSON) -> Bool {
        !["performed", "stateMatches", "valueMatches", "met"].contains { data[$0] as? Bool == false }
    }

    /// Steps in one app, one after another, in one command (`act.batch`, protocol 6): the window is focused, the cursor
    /// shown and the app's settling waited for once for the whole batch, not once a step. A step without a snapshot uses
    /// the newest one an earlier step read. Each step's own result or error comes back in order; the batch stops at the
    /// first error unless `stopOnError` is false.
    func batch(id: String, _ command: JSON) throws -> JSON {
        guard let steps = command["steps"] as? [JSON], !steps.isEmpty else { throw HelperError.usage("act.batch takes one or more steps") }
        let stopOnError = command["stopOnError"] as? Bool != false
        var results: [JSON] = [], latest: String?, pointed = Set<String>()
        var lastWindow: (windowId: CGWindowID, pid: pid_t, bundleId: String)?
        var completed = 0, failed = false
        for (index, raw) in steps.enumerated() {
            try checkCancelled(id)
            guard let name = raw["command"] as? String, Self.batchSteps.contains(name) else { throw HelperError.usage("step \(index + 1) is not a command a batch holds") }
            var step = raw
            for field in ["bundleId", "sessionScope", "showWorkingStatus"] where command[field] != nil { step[field] = command[field] }
            if step["snapshot"] == nil, step["windowId"] == nil, let latest { step["snapshot"] = latest }
            if let wid = (step["windowId"] as? NSNumber)?.uint32Value, let pid = (step["pid"] as? NSNumber)?.int32Value,
               let bundleId = step["bundleId"] as? String {
                lastWindow = (CGWindowID(wid), pid, bundleId)
            } else if let snapId = step["snapshot"] as? String,
                      let snap = locked({ snapshots[snapId] }), snap.scope == "window" {
                lastWindow = (snap.windowId, snap.pid, snap.bundleId)
            }
            // Every step but the last goes straight on: the next one reads what it needs itself.
            let least: TimeInterval = index == steps.count - 1 ? Settle.leastFirst : 0
            let before = dispatchCount(id)
            var reply: JSON = ["command": name]
            do {
                let data: JSON
                switch name {
                case "act.do": data = try doAction(id: id, step, least: least)
                case "act.pointer":
                    let window = step["snapshot"] as? String ?? ""
                    data = try pointer(id: id, step, least: least, focused: pointed.contains(window))
                    pointed.insert(window)
                case "act.keys": data = try keys(id: id, step, least: least)
                case "act.perform":
                    guard let snapshotId = step["snapshot"] as? String, let bundleId = step["bundleId"] as? String, let action = step["action"] as? String else {
                        throw HelperError.usage("act.perform requires snapshot, ref, action and bundleId")
                    }
                    let (snapshot, target, app) = try currentTarget(step, snapshotId: snapshotId, bundleId: bundleId)
                    data = try performOn(id: id, step, snapshot: snapshot, target: target, app: app, action: action, value: step["value"] as? String, least: least,
                                         secure: target.fingerprint.isSecure)
                default: data = try run(name, id: id, step)
                }
                if let snapshotId = data["snapshot"] as? String {
                    latest = snapshotId
                    if let snap = locked({ snapshots[snapshotId] }), snap.scope == "window" {
                        lastWindow = (snap.windowId, snap.pid, snap.bundleId)
                    }
                }
                reply["ok"] = true
                reply["data"] = data
                reply.merge(Self.evidence(data)) { old, _ in old }
                if Self.batchStepSucceeded(data) { completed += 1 } else { failed = true }
            } catch let error as HelperError {
                if error.code == "cancelled" { throw error }
                reply["ok"] = false
                reply["error"] = error.json
                let sent = dispatchCount(id) != before
                reply["evidenceStatus"] = sent ? "dispatched-unverified" : "not-dispatched"
                if sent { reply["uncertainty"] = "The app did not confirm the result." }
                reply["evidenceSource"] = "none"
                failed = true
            }
            results.append(reply)
            if failed && stopOnError { break }
        }
        var result: JSON = ["steps": results, "completed": completed]
        if let latest { result["snapshot"] = latest }
        if failed { result["failed"] = true }
        if completed > 0, let target = lastWindow,
           let afterSnapshot = inlineAfterDelta(id: id, command: command, windowId: target.windowId, pid: target.pid, bundleId: target.bundleId) {
            result["afterSnapshot"] = afterSnapshot
        }
        return result
    }

    // MARK: act.wait

    /// Waits for what an app shows, woken by the app's own notifications rather than polling on a timer, with no ceiling
    /// unless the command sets one (`timeoutMs`); Stop and `act.cancel` end it (`act.wait`, protocol 6).
    /// - `present` / `gone`: a control named by `ref`, `elementId`, or `name` (and `role`).
    /// - `value`: that control's value equals `value`.
    /// - `window` / `windowGone`: a window of the app titled with `title` (or the `windowId`) appears or goes.
    /// - `stable`: the window's picture stops changing for `quietMs` (default 300).
    /// - `settled`: the app posts no notification for `quietMs` (default 200).
    /// → `{met, until, waitedMs}`; a wait that reached `timeoutMs` answers `met: false`.
    func wait(id: String, _ command: JSON) throws -> JSON {
        guard let until = command["until"] as? String, let bundleId = command["bundleId"] as? String else { throw HelperError.usage("act.wait requires until and bundleId") }
        let start = ProcessInfo.processInfo.systemUptime
        let deadline = (command["timeoutMs"] as? NSNumber).map { start + $0.doubleValue / 1000 }
        let quiet = ((command["quietMs"] as? NSNumber)?.doubleValue).map { $0 / 1000 }
        var snapshot: Snapshot?
        let pid: pid_t, windowId: CGWindowID?
        if let snapshotId = command["snapshot"] as? String {
            let (found, _) = try liveSnapshot(command, snapshotId, bundleId: bundleId)
            snapshot = found
            pid = found.pid
            windowId = found.windowId
        } else {
            guard let number = (command["pid"] as? NSNumber)?.int32Value else { throw HelperError.usage("act.wait names its window by snapshot, or by pid (and windowId)") }
            pid = number
            windowId = (command["windowId"] as? NSNumber)?.uint32Value
        }
        _ = try Self.scopedApp(pid: pid, bundleId: bundleId)
        ChangeWatch.shared.attach(pid: pid, scope: command["sessionScope"] as? String ?? "")
        let window = snapshot?.window ?? windowId.flatMap { AXActions.window($0, pid: pid) }
        var lastProgress = start
        let progress: (Int) -> Void = { count in
            let now = ProcessInfo.processInfo.systemUptime
            if now - lastProgress >= 1 {
                lastProgress = now
                Output.send("progress", ["id": id, "elements": count])
            }
        }
        var complete = true, match: JSON?, firstLook = true, preferOffscreen = (until == "gone" && command["within"] == nil)
        func control() -> AXUIElement? {
            complete = true
            match = nil
            if let snapshot, command["ref"] != nil || command["elementId"] != nil {
                return (try? element(command, in: snapshot))?.element
            }
            guard let window, command["name"] != nil || command["role"] != nil else { return nil }
            let name = command["name"] as? String, role = command["role"] as? String, within = command["within"] as? String
            let origin = AXActions.frame(of: window)?.origin
            let end = deadline.map { Date().addingTimeInterval($0 - ProcessInfo.processInfo.systemUptime) }
            // Avoid double-walking `[true, false]` on every wake: once a visible pass finds offscreen items
            // without a match (or for absence checks with no `within`), go straight to the single two-phase pass.
            let passes = preferOffscreen ? [false] : [true, false]
            for visible in passes {
                let lookingForRow = !visible && until == "present" && within == nil && name != nil
                let acceptRow: ([JSON]) -> Bool = { !Self.locate($0, name: name, role: role, within: nil).isEmpty }
                // Only a positive match can use the index. Polls after a miss must see silent
                // changes, and a gone check must never infer absence from cached text.
                let walk = indexedWalk(pid: pid, reuse: lookingForRow && firstLook) { lookup in
                    Self.walk([window], menu: false, origin: origin, find: visible || within != nil ? nil : name,
                              visibleOnly: visible, rowsShown: visible, windowButtons: true, tables: true,
                              cachedRowIndex: lookup, firstRowMatching: lookingForRow ? acceptRow : nil,
                              deadline: end, stopped: { (try? self.checkCancelled(id)) == nil }, progress: progress)
                }
                if !visible { firstLook = false }
                complete = walk.truncated == nil && (!visible || walk.outside == 0)
                let hits = Self.locate(walk.elements, name: name, role: role, within: within)
                if let first = hits.first, let ref = first["ref"] as? String, let found = walk.refs[ref] {
                    match = first.filter { ["role", "title", "identifier", "treePath"].contains($0.key) }
                    if complete { match?["matches"] = hits.count }
                    return found.element
                }
                if visible && walk.outside > 0 && within == nil { preferOffscreen = true }
                if complete { break }
            }
            return nil
        }
        func windowTitled() -> Bool {
            let windows = listedWindows(pid: pid)
            if let title = (command["title"] as? String)?.lowercased() {
                return windows.contains { ($0["title"] as? String)?.lowercased().contains(title) == true }
            }
            if let windowId { return windows.contains { ($0["windowId"] as? Int) == Int(windowId) } }
            return !windows.isEmpty
        }
        var lastPicture: Verdict.Sample?, stableSince: TimeInterval?
        func met() -> Bool {
            switch until {
            case "present": return control().map { AX.string($0, kAXRoleAttribute) != nil } == true
            case "gone": return control().map { AX.string($0, kAXRoleAttribute) == nil } ?? complete
            case "value":
                guard let control = control(), !AX.isSecure(control) else { return false }
                return AXActions.valueText(AX.attribute(control, kAXValueAttribute)) == command["value"] as? String
            case "window": return windowTitled()
            case "windowGone": return !windowTitled()
            case "stable":
                guard let windowId, let now = try? Verdict.sample(windowId, pid: pid) else { return false }
                defer { lastPicture = now }
                let time = ProcessInfo.processInfo.systemUptime
                guard let lastPicture, lastPicture.pixels == now.pixels else { stableSince = time; return false }
                return time - (stableSince ?? time) >= (quiet ?? 0.3)
            default: return false
            }
        }
        guard ["present", "gone", "value", "window", "windowGone", "stable", "settled"].contains(until) else {
            throw HelperError.usage("until is present, gone, value, window, windowGone, stable or settled")
        }
        // A settling picture is watched through Screen Recording, so this wait asks for it as a look does.
        if until == "stable", !Permission.screenRecording.granted { ComputerUseAccess.ask(for: .screenRecording); throw WindowCapture.required }
        func waited() -> Int { Int(((ProcessInfo.processInfo.systemUptime - start) * 1000).rounded()) }
        func answer(_ met: Bool) -> JSON {
            var result: JSON = ["met": met, "until": until, "waitedMs": waited(),
                                "evidenceStatus": met ? "verified" : "dispatched-unverified",
                                "evidenceSource": ["window", "windowGone", "stable"].contains(until) ? "window" : "ax"]
            if met { result["match"] = match }
            else { result["uncertainty"] = "The wait expired before the condition was observed." }
            return result
        }
        while true {
            try checkCancelled(id)
            let now = ProcessInfo.processInfo.systemUptime
            if now - lastProgress >= 1 { Output.send("progress", ["id": id, "waitedMs": waited()]); lastProgress = now }
            if let deadline, now >= deadline { return answer(false) }
            let left = deadline.map { $0 - now } ?? .infinity
            if until == "settled" {
                // Quiet for the whole of `quietMs`: the app has settled. Quiet only until the deadline is not enough.
                let window = quiet ?? 0.2, serial = ChangeWatch.shared.serial(pid: pid) ?? 0
                if !ChangeWatch.shared.waitForActivity(pid: pid, after: serial, timeout: min(window, left)) {
                    return answer(left >= window)
                }
                continue
            }
            let serial = ChangeWatch.shared.serial(pid: pid) ?? 0
            let satisfied = met()
            try checkCancelled(id)
            if satisfied { return answer(true) }
            let remaining = deadline.map { max(0, $0 - ProcessInfo.processInfo.systemUptime) } ?? .infinity
            // Woken by the app's next notification; a look every `Self.waitLook` besides, for what an app says nothing
            // about (a window of another process, a picture).
            _ = ChangeWatch.shared.waitForActivity(pid: pid, after: serial, timeout: min(until == "stable" ? 0.1 : Self.waitLook, remaining))
        }
    }
    /// The longest a wait goes without looking when the app says nothing.
    static let waitLook: TimeInterval = 0.25
}
