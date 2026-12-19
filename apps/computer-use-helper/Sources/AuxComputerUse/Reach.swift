import AppKit
import ApplicationServices
import ScreenCaptureKit

/// What protocol 6 reaches beyond one window's controls: a field's text by range, a window's own place and state, a whole
/// table, the clipboard, opening and quitting apps, the screens, and the Mac's own Dock, menu bar extras, Control Center,
/// Notification Center, Spotlight and Apple menu.
extension Actuator {
    // MARK: act.text

    /// A field's text by range (`act.text`): `insert` at the cursor (or at `location`), `append` at the end, `replace` the
    /// range `location`/`length`, `select` it, or read the `selection`. Typing into a secure field keeps the credential rule;
    /// its text is never read.
    func text(id: String, _ command: JSON) throws -> JSON {
        guard let snapshotId = command["snapshot"] as? String, let bundleId = command["bundleId"] as? String, let op = command["op"] as? String else {
            throw HelperError.usage("act.text requires snapshot, bundleId, op and ref or elementId")
        }
        let (snapshot, target, app) = try currentTarget(command, snapshotId: snapshotId, bundleId: bundleId)
        let element = target.element, secure = target.fingerprint.isSecure
        let text = command["text"] as? String
        let location = (command["location"] as? NSNumber)?.intValue, length = (command["length"] as? NSNumber)?.intValue ?? 0
        if ["insert", "append", "replace"].contains(op) {
            guard let text else { throw HelperError.usage("\(op) needs text") }
            guard text.utf8.count <= Self.maxValueBytes else { throw HelperError.usage("text exceeds \(Self.maxValueBytes) bytes") }
            if secure && command["credential"] as? Bool != true { throw Self.credentialRefused }
        }
        func range() -> CFRange? {
            guard let value: AXValue = AXActions.attribute(element, kAXSelectedTextRangeAttribute) else { return nil }
            var range = CFRange()
            return AXValueGetValue(value, .cfRange, &range) ? range : nil
        }
        func select(_ location: Int, _ length: Int) -> AXError {
            var range = CFRange(location: location, length: length)
            guard let value = AXValueCreate(.cfRange, &range) else { return .illegalArgument }
            return AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value)
        }
        // A readable empty field and an unreadable value have different lengths.
        func fieldValue() -> String? { AXActions.attribute(element, kAXValueAttribute) }
        if op == "selection" {
            let count = (AXActions.attribute(element, kAXNumberOfCharactersAttribute) as NSNumber?)?.intValue
                ?? (secure ? nil : fieldValue()?.utf16.count)
            var result: JSON = ["op": op]
            if let count { result["length"] = count }
            if let range = range() { result["range"] = [range.location, range.length] }
            if secure { result["redacted"] = true } else { result["text"] = AXActions.attribute(element, kAXSelectedTextAttribute) as String? ?? "" }
            return result
        }
        guard ["select", "insert", "append", "replace"].contains(op) else {
            throw HelperError.usage("op is insert, append, select, selection or replace")
        }
        showWorkingStatus(app: app.localizedName ?? bundleId, requestId: id, scope: snapshot.session, command: command)
        try requireDetachedEditor(snapshot)
        try beginDispatch(id)
        forgetAbilities(pid: snapshot.pid)
        let mark = ChangeWatch.shared.mark(pid: snapshot.pid)
        // A text control keeps a selection only while it has focus (AppKit's field editor), as for a person clicking in.
        if !snapshot.detachedEditor, AXActions.attribute(element, kAXFocusedAttribute) as Bool? != true {
            _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            _ = AXActions.readBack(within: Self.focusWait) { (AXActions.attribute(element, kAXFocusedAttribute) as Bool?) == true }
        }
        let io = TextEdit.IO(
            numberOfCharacters: { (AXActions.attribute(element, kAXNumberOfCharactersAttribute) as NSNumber?)?.intValue },
            value: fieldValue,
            selectedRange: range,
            setSelectedRange: select,
            setSelectedText: { AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, $0 as CFString) },
            setValue: { AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, $0 as CFString) },
            waitForValueChange: { before in
                AXActions.readBack(within: AXActions.valueWindow) { fieldValue() != before }
            }
        )
        let outcome = TextEdit.run(op: op, text: text, location: location, length: length, secure: secure, io: io)
        let heard = Self.settle(mark, first: Settle.leastFirst)
        var result: JSON = ["op": op, "performed": outcome.status == .success, "axError": Int(outcome.status.rawValue)]
        if let finalRange = range() ?? outcome.range { result["range"] = [finalRange.location, finalRange.length] }
        if let length = outcome.length { result["length"] = length }
        if let matched = outcome.valueMatches { result["valueMatches"] = matched }
        if let matched = outcome.selectionMatches { result["stateMatches"] = matched }
        result.merge(Self.evidence(result)) { old, _ in old }
        if let heard { result["activity"] = heard.activity; result["settled"] = heard.settled }
        return result
    }

    // MARK: act.window

    struct WindowProbe {
        var role: String?
        var bounds: CGRect?
        var minimized: Bool?
        var fullscreen: Bool?
        var exists: Bool
    }

    /// Reads a window's post-op AX state resiliently: if the batch multi-attribute read returns empty
    /// (e.g. transiently during a macOS minimize/deminiaturize transition or when one attribute like AXFullScreen
    /// is unsupported), re-resolves the live window handle and falls back to individual attribute queries.
    /// Pure via closures so restore/minimize transitions are unit-tested.
    static func probeWindowState(
        initial: AXUIElement,
        resolve: () -> AXUIElement?,
        batchRead: (AXUIElement, [String]) -> [String: Any],
        singleAttr: (AXUIElement, String) -> Any?,
        hasWindowBounds: () -> Bool
    ) -> WindowProbe {
        let attrs = [kAXPositionAttribute, kAXSizeAttribute, kAXMinimizedAttribute, "AXFullScreen", kAXRoleAttribute]
        func readFrom(_ target: AXUIElement) -> [String: Any] {
            let batch = batchRead(target, attrs)
            if !batch.isEmpty { return batch }
            var fallback: [String: Any] = [:]
            for name in attrs {
                if let value = singleAttr(target, name) { fallback[name] = value }
            }
            return fallback
        }
        var after = readFrom(initial)
        var resolved: AXUIElement?
        if AXActions.text(after[kAXRoleAttribute]) == nil {
            resolved = resolve()
            if let live = resolved {
                let fresh = readFrom(live)
                if !fresh.isEmpty { after = fresh }
            }
        }
        let role = AXActions.text(after[kAXRoleAttribute])
        let bounds = AXActions.rect(position: after[kAXPositionAttribute], size: after[kAXSizeAttribute])
        let minimized = after[kAXMinimizedAttribute] as? Bool
        let fullscreen = after["AXFullScreen"] as? Bool
        let exists = role != nil || resolved != nil || hasWindowBounds()
        return WindowProbe(role: role, bounds: bounds, minimized: minimized, fullscreen: fullscreen, exists: exists)
    }

    /// Decides whether to poll `waitWindowTransition` after an AX window state setter returned `.success`.
    /// AppKit silently returns `.success` on `AXMinimized = true` for windows without `.miniaturizable`
    /// (panels, dialogs, utility windows), where `AXMinimizeButton` is absent or disabled and zero AX
    /// activity fires. Skip waiting in that case so non-miniaturizable windows never burn the timeout,
    /// while always waiting for `restore` (Live Bug #55) and for windows whose button is enabled or
    /// that posted AX activity. Pure, so it is unit-tested.
    static func shouldWaitWindowTransition(op: String, buttonEnabled: Bool?, current: WindowProbe, activity: Int) -> Bool {
        switch op {
        case "restore":
            return !(current.role != nil && current.minimized == false)
        case "minimize":
            if current.role != nil && current.minimized == true { return false }
            return buttonEnabled == true || activity > 0
        case "fullscreen":
            if current.role != nil && current.fullscreen == true { return false }
            return buttonEnabled == true || activity > 0
        case "exitFullscreen":
            if current.role != nil && current.fullscreen == false { return false }
            return buttonEnabled == true || activity > 0
        default:
            return false
        }
    }

    /// Waits for an animated window state transition (`minimize`, `restore`, `fullscreen`, `exitFullscreen`)
    /// to complete and reflect in AX, re-issuing the setter once if macOS swallowed it mid-animation (e.g.
    /// `restore` sent immediately after `minimize` while the Dock genie/scale animation is still running).
    static func waitWindowTransition(
        op: String,
        limit: TimeInterval = 1.5,
        retryAfter: TimeInterval = 0.15,
        step: TimeInterval = 0.015,
        now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        probe: () -> WindowProbe,
        retry: () -> Void
    ) -> WindowProbe {
        func reached(_ state: WindowProbe) -> Bool {
            switch op {
            case "restore": return state.role != nil && state.minimized == false
            case "minimize": return state.role != nil && state.minimized == true
            case "fullscreen": return state.role != nil && state.fullscreen == true
            case "exitFullscreen": return state.role != nil && state.fullscreen == false
            default: return true
            }
        }
        var current = probe()
        guard ["restore", "minimize", "fullscreen", "exitFullscreen"].contains(op), !reached(current) else {
            return current
        }
        let start = now()
        var retried = false
        while true {
            let elapsed = now() - start
            if elapsed >= limit { return current }
            if !retried && elapsed >= retryAfter && (op == "restore" || op == "minimize") {
                retried = true
                retry()
            }
            sleep(min(step, max(0.001, limit - elapsed)))
            current = probe()
            if reached(current) { return current }
        }
    }

    /// A window's own place and state (`act.window`): `raise` it among its app's windows, `focus` it (its app comes to the
    /// front), `move` it to `x`/`y` or `resize` it to `width`/`height` (screen points), `minimize`, `restore`, `zoom`, go
    /// `fullscreen` or `exitFullscreen`, or `close` it, by its own buttons as a person would.
    func window(id: String, _ command: JSON) throws -> JSON {
        guard let windowId = (command["windowId"] as? NSNumber)?.uint32Value, let pid = (command["pid"] as? NSNumber)?.int32Value,
              let bundleId = command["bundleId"] as? String, let op = command["op"] as? String else { throw HelperError.usage("act.window requires windowId, pid, bundleId and op") }
        let app = try Self.scopedApp(pid: pid, bundleId: bundleId)
        guard let window = AXActions.window(windowId, pid: pid) else {
            throw HelperError(code: "window-unavailable", message: "Window \(windowId) has no matching Accessibility window.")
        }
        try beginDispatch(id)
        forgetAbilities(pid: pid)
        let mark = ChangeWatch.shared.mark(pid: pid)
        func set(_ name: String, _ value: CFTypeRef, on target: AXUIElement = window) -> AXError {
            AXUIElementSetAttributeValue(target, name as CFString, value)
        }
        func press(_ button: String) -> AXError {
            guard let element: AXUIElement = AXActions.attribute(window, button) else { return .actionUnsupported }
            return AXUIElementPerformAction(element, kAXPressAction as CFString)
        }
        var status: AXError
        switch op {
        case "raise": status = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        case "focus":
            if app.isHidden { app.unhide() }
            _ = set(kAXMainAttribute, kCFBooleanTrue)
            status = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            app.activate()
        case "move", "resize":
            let first = (command[op == "move" ? "x" : "width"] as? NSNumber)?.doubleValue, second = (command[op == "move" ? "y" : "height"] as? NSNumber)?.doubleValue
            guard let first, let second else { throw HelperError.usage(op == "move" ? "move needs x and y" : "resize needs width and height") }
            var point = CGPoint(x: first, y: second), size = CGSize(width: first, height: second)
            let value = op == "move" ? AXValueCreate(.cgPoint, &point) : AXValueCreate(.cgSize, &size)
            status = value.map { set(op == "move" ? kAXPositionAttribute : kAXSizeAttribute, $0) } ?? .illegalArgument
        case "minimize": status = set(kAXMinimizedAttribute, kCFBooleanTrue)
        case "restore":
            if app.isHidden { app.unhide() }
            status = set(kAXMinimizedAttribute, kCFBooleanFalse)
            if (AXActions.attribute(window, "AXFullScreen") as Bool?) == true { _ = set("AXFullScreen", kCFBooleanFalse) }
        case "zoom": status = press(kAXZoomButtonAttribute)
        case "fullscreen", "exitFullscreen":
            status = set("AXFullScreen", op == "fullscreen" ? kCFBooleanTrue : kCFBooleanFalse)
            if status != .success { status = press(kAXFullScreenButtonAttribute) }
        case "close": status = press(kAXCloseButtonAttribute)
        default: throw HelperError.usage("op is raise, focus, move, resize, minimize, restore, zoom, fullscreen, exitFullscreen or close")
        }
        let heard = Self.settle(mark, first: Settle.leastFirst)
        let probeNow: () -> WindowProbe = {
            Self.probeWindowState(
                initial: window,
                resolve: { AXActions.window(windowId, pid: pid) },
                batchRead: AXActions.read,
                singleAttr: { AXActions.attribute($0, $1) as Any? },
                hasWindowBounds: { AXActions.windowBounds(windowId, pid: pid) != nil }
            )
        }
        let initialProbe = probeNow()
        let state: WindowProbe
        let buttonAttr: String? = op == "minimize" ? kAXMinimizeButtonAttribute
            : (op == "fullscreen" || op == "exitFullscreen") ? kAXFullScreenButtonAttribute : nil
        let buttonEnabled: Bool? = buttonAttr.flatMap { attr in
            guard let btn: AXUIElement = AXActions.attribute(window, attr) else { return false }
            return (AXActions.attribute(btn, kAXEnabledAttribute) as Bool?) ?? true
        }
        if status == .success,
           Self.shouldWaitWindowTransition(op: op, buttonEnabled: buttonEnabled, current: initialProbe, activity: heard?.activity ?? 0) {
            let transitionLimit: TimeInterval = op == "minimize" ? 0.4 : 1.5
            state = Self.waitWindowTransition(op: op, limit: transitionLimit, probe: probeNow) {
                let target = AXActions.window(windowId, pid: pid) ?? window
                if op == "restore" {
                    if app.isHidden { app.unhide() }
                    _ = set(kAXMinimizedAttribute, kCFBooleanFalse, on: target)
                    _ = AXUIElementPerformAction(target, kAXRaiseAction as CFString)
                } else if op == "minimize" {
                    _ = set(kAXMinimizedAttribute, kCFBooleanTrue, on: target)
                }
            }
        } else {
            state = initialProbe
        }
        var result: JSON = ["op": op, "performed": status == .success, "axError": Int(status.rawValue), "windowId": Int(windowId)]
        if let frame = state.bounds {
            result["bounds"] = ["x": Int(frame.minX), "y": Int(frame.minY), "width": Int(frame.width), "height": Int(frame.height)]
        }
        result["minimized"] = state.minimized
        result["fullscreen"] = state.fullscreen
        result["closed"] = !state.exists
        let transitionReached: Bool
        switch op {
        case "restore": transitionReached = state.role != nil && state.minimized == false
        case "minimize": transitionReached = state.role != nil && state.minimized == true
        case "fullscreen": transitionReached = state.role != nil && state.fullscreen == true
        case "exitFullscreen": transitionReached = state.role != nil && state.fullscreen == false
        default: transitionReached = false
        }
        if let heard {
            result["activity"] = heard.activity
            result["settled"] = heard.settled || transitionReached
        } else if transitionReached {
            result["settled"] = true
        }
        return result
    }

    // MARK: act.table

    /// Every row of a table, outline or grid, by every column, with the column headers, in one read (`act.table`): from
    /// `offset`, `limit` rows when given, else all of them. A cell reads as its value, title or description, or its own
    /// text's when it holds a text control.
    func table(id: String, _ command: JSON) throws -> JSON {
        guard let snapshotId = command["snapshot"] as? String, let bundleId = command["bundleId"] as? String else {
            throw HelperError.usage("act.table requires snapshot, bundleId and ref or elementId")
        }
        let (snapshot, target, _) = try currentTarget(command, snapshotId: snapshotId, bundleId: bundleId)
        let table = target.element, pid = snapshot.pid, key = AXKey(element: table)
        let contentSerial = ChangeWatch.shared.contentSerial(pid: pid), mutation = locked { mutations[pid] ?? 0 }
        let nativeRows: [AXUIElement]? = AXActions.attribute(table, kAXRowsAttribute)
        let rows = nativeRows ?? AXActions.attribute(table, kAXChildrenAttribute) ?? []
        let declared: Int? = AXActions.attribute(table, "AXRowCount")
        // Bind pages to the helper process, control, row order and notifications.
        // A changed sort can invalidate an old cached answer even in a quiet app.
        var order = Hasher()
        order.combine(key)
        order.combine(contentSerial)
        order.combine(mutation)
        for row in rows { order.combine(AXKey(element: row)) }
        let revision = String(order.finalize(), radix: 16)
        func page(headers: [String?], values: [[Any]], offset: Int, columns: Int) -> JSON {
            let stable = contentSerial == ChangeWatch.shared.contentSerial(pid: pid) && mutation == locked { mutations[pid] ?? 0 }
            var answer: JSON = ["headers": headers.map { $0 as Any }, "rows": values, "offset": offset,
                                "total": declared ?? rows.count, "columns": columns, "available": rows.count,
                                "complete": stable && (declared == rows.count || (declared == nil && nativeRows != nil))]
            if stable, contentSerial != nil { answer["revision"] = revision }
            return answer
        }
        let cached: TableCacheEntry? = contentSerial.flatMap { currentSerial in
            locked {
                guard let entry = tableCache[key], entry.revision == revision, entry.pid == pid, entry.contentSerial == currentSerial, entry.mutation == mutation else { return nil }
                return entry
            }
        }
        let headers: [String?], headerWidth: Int
        if let cached {
            headers = cached.headers
            headerWidth = cached.columns
        } else {
            let columns: [AXUIElement] = AXActions.attribute(table, kAXColumnsAttribute) ?? []
            var found: [String?] = columns.map { column in
                AX.string(column, kAXTitleAttribute) ?? AX.string(column, kAXDescriptionAttribute)
                    ?? (AXActions.attribute(column, kAXHeaderAttribute) as AXUIElement?).flatMap { Self.cellText($0) }
            }
            if found.allSatisfy({ $0 == nil }), let header: AXUIElement = AXActions.attribute(table, kAXHeaderAttribute) {
                found = ((AXActions.attribute(header, kAXChildrenAttribute) as [AXUIElement]?) ?? []).map { Self.cellText($0) }
            }
            headers = found
            headerWidth = max(columns.count, found.count)
        }
        let projection = TableProjection(command)
        let offset = min(rows.count, max(0, (command["offset"] as? NSNumber)?.intValue ?? 0))
        let available = rows.count - offset
        let count = min(available, max(0, (command["limit"] as? NSNumber)?.intValue ?? available))
        var saved = cached?.rows ?? [:]
        var changed = false
        var read: [[Any]] = []
        read.reserveCapacity(count)
        var lastProgress = ProcessInfo.processInfo.systemUptime
        for index in offset..<(offset + count) {
            try checkCancelled(id)
            let row = rows[index]
            func cells() -> [AXUIElement] {
                let children: [AXUIElement] = AXActions.attribute(row, kAXChildrenAttribute) ?? []
                return children.isEmpty ? [row] : children
            }
            // Offscreen NSTableView cells can cost several milliseconds apiece to materialize.
            // Resolve only missing cells, and never combine rows from different revisions.
            var targets: [AXUIElement]?
            var values: [TableCell?]
            if let previous = saved[index] {
                values = previous
            } else {
                let rowCells = cells()
                targets = rowCells
                values = Array(repeating: nil, count: rowCells.count)
            }
            projection.read(into: &values) { column in
                if targets == nil { targets = cells() }
                guard let targets, targets.indices.contains(column) else { return nil }
                return Self.cellInfo(targets[column])
            }
            if let targets {
                if targets.count != values.count {
                    // A row changed shape without a notification. Never return a mix of two layouts.
                    values = Array(repeating: nil, count: targets.count)
                    projection.read(into: &values) { Self.cellInfo(targets[$0]) }
                }
                saved[index] = values
                changed = true
            }
            read.append(values.map { $0?.display as Any })
            let now = ProcessInfo.processInfo.systemUptime
            if now - lastProgress >= 1 {
                lastProgress = now
                Output.send("progress", ["id": id, "rows": read.count])
            }
        }
        let cols = max(headerWidth, read.map(\.count).max() ?? 0)
        if changed, let contentSerial, contentSerial == ChangeWatch.shared.contentSerial(pid: pid), mutation == locked({ mutations[pid] ?? 0 }) {
            // The find index can rule out a row only after every cell has been inspected.
            var indexed: [AXKey: String] = [:]
            if saved.count == rows.count, saved.values.allSatisfy({ $0.allSatisfy { $0 != nil } }) {
                for (index, cells) in saved {
                    indexed[AXKey(element: rows[index])] = cells.compactMap { $0?.search }.joined(separator: " ")
                }
            }
            locked {
                if tableCache[key] == nil && tableCache.count >= 8 { tableCache.removeAll() }
                tableCache[key] = TableCacheEntry(revision: revision, pid: pid, contentSerial: contentSerial, mutation: mutation, headers: headers, rows: saved, columns: cols)
                if !indexed.isEmpty {
                    if tableRowIndex[key] == nil && tableRowIndex.count >= 8 { tableRowIndex.removeAll() }
                    tableRowIndex[key] = TableRowIndexEntry(pid: pid, contentSerial: contentSerial, mutation: mutation, rows: indexed)
                }
            }
        }
        return page(headers: headers, values: read, offset: offset, columns: cols)
    }

    /// Preserve row positions and column numbers. The daemon rechecks filters, so an older helper that sends
    /// every cell still gives the same answer. An empty projection asks only for matching rows to count.
    struct TableProjection {
        let columns: Set<Int>?
        let filters: [(column: Int, equals: String)]

        init(_ command: JSON) {
            columns = (command["columns"] as? [Int]).map { Set($0) }
            filters = (command["where"] as? [JSON] ?? []).compactMap { filter in
                guard let column = filter["column"] as? Int, column > 0, let equals = filter["equals"] as? String else { return nil }
                return (column - 1, equals)
            }
        }

        func read(into cells: inout [TableCell?], load: (Int) -> TableCell?) {
            for (column, equals) in filters {
                guard cells.indices.contains(column) else { return }
                if cells[column] == nil { cells[column] = load(column) }
                guard cells[column]?.display?.utf8.elementsEqual(equals.utf8) == true else { return }
            }
            for column in cells.indices where cells[column] == nil && columns?.contains(column + 1) != false {
                cells[column] = load(column)
            }
        }
    }

    /// What a cell says: its value, title or description, else the first text inside it. A secure field's is never read.
    static func cellText(_ element: AXUIElement) -> String? {
        cellInfo(element).display
    }

    /// Reads both display text and lowercase search text (including role/description/placeholder/identifier on child
    /// controls such as checkboxes) in the same AX round trips. Skips AXDescription on the outer AXCell until its
    /// children fail to yield text, avoiding redundant AppKit `viewForColumn:row:` materialization on offscreen
    /// NSTableView cells. Secure field values are never read or indexed.
    private static func cellInfo(_ element: AXUIElement) -> (display: String?, search: String?) {
        let cellAttributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXValueAttribute, kAXTitleAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute, kAXChildrenAttribute]
        let childAttributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute, kAXChildrenAttribute]
        var pending: [(AXUIElement, Bool)] = [(element, true)]
        var visited = Set<AXKey>()
        var deferredDescription: AXUIElement?
        var display: String?
        var terms: [String] = []
        while let (current, isCellRoot) = pending.popLast() {
            guard visited.insert(AXKey(element: current)).inserted else { continue }
            let values = AXActions.read(current, isCellRoot ? cellAttributes : childAttributes)
            let role = AXActions.text(values[kAXRoleAttribute])
            let subrole = AXActions.text(values[kAXSubroleAttribute])
            let secure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
            let val = secure ? nil : AXActions.valueText(values[kAXValueAttribute])
            let title = AXActions.text(values[kAXTitleAttribute])
            let desc = isCellRoot ? nil : AXActions.text(values[kAXDescriptionAttribute])
            let placeholder = AXActions.text(values[kAXPlaceholderValueAttribute])
            let identifier = AXActions.text(values[kAXIdentifierAttribute])
            for piece in [role, title, desc, placeholder, identifier, val] {
                if let piece, !piece.isEmpty { terms.append(piece.lowercased()) }
            }
            if secure { continue }
            if display == nil, let text = val ?? title ?? desc {
                display = text
            }
            if let children = values[kAXChildrenAttribute] as? [AXUIElement], !children.isEmpty {
                if isCellRoot { deferredDescription = current }
                pending.append(contentsOf: children.reversed().map { ($0, false) })
            } else if display == nil, isCellRoot, let fallback = AX.string(current, kAXDescriptionAttribute) {
                display = fallback
                terms.append(fallback.lowercased())
            }
        }
        if display == nil, let fallback = deferredDescription.flatMap({ AX.string($0, kAXDescriptionAttribute) }) {
            display = fallback
            terms.append(fallback.lowercased())
        }
        return (display, terms.isEmpty ? nil : terms.joined(separator: " "))
    }

    // MARK: act.open

    /// Opens and closes apps and documents through the Mac's own launcher, never by Apple Events (`act.open`):
    /// - `open`: an app by `bundleId` (with `arguments`, `newInstance`), `documents` or a `path` (with that app when given),
    ///   or a `url`. `activate` (default true) brings it to the front.
    /// - `quit`: by the app's own Quit menu item, as a person quits it, else ⌘Q to it. `forceQuit` ends it at once.
    /// - `hide`, `unhide`, `activate`.
    func open(id: String, _ command: JSON) throws -> JSON {
        guard let op = command["op"] as? String else { throw HelperError.usage("act.open requires op") }
        let bundleId = command["bundleId"] as? String
        if let bundleId, AXActions.refusedBundles.contains(bundleId) { throw HelperError(code: "refused", message: "Aux never acts in itself.") }
        if op == "open" {
            try beginDispatch(id)
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = command["activate"] as? Bool != false
            configuration.createsNewApplicationInstance = command["newInstance"] as? Bool == true
            configuration.arguments = command["arguments"] as? [String] ?? []
            let app: URL?
            if let path = command["applicationPath"] as? String {
                let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
                guard let bundleId, Bundle(url: url)?.bundleIdentifier == bundleId, url.path == path else {
                    throw HelperError(code: "stale-target", message: "The selected application changed.")
                }
                app = url
            } else {
                app = bundleId.flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }
            }
            if bundleId != nil && app == nil { throw HelperError(code: "not-found", message: "No app with bundle id \(bundleId!) is installed.") }
            var urls = (command["documents"] as? [String] ?? []).map { URL(fileURLWithPath: ($0 as NSString).expandingTildeInPath) }
            if let path = command["path"] as? String { urls.append(URL(fileURLWithPath: (path as NSString).expandingTildeInPath)) }
            if let text = command["url"] as? String {
                guard let url = URL(string: text) else { throw HelperError.usage("url is not a URL") }
                urls.append(url)
            }
            let done = DispatchSemaphore(value: 0)
            var opened: NSRunningApplication?, failure: Error?
            let finish: (NSRunningApplication?, Error?) -> Void = { opened = $0; failure = $1; done.signal() }
            if let app, urls.isEmpty {
                NSWorkspace.shared.openApplication(at: app, configuration: configuration, completionHandler: finish)
            } else if let app {
                NSWorkspace.shared.open(urls, withApplicationAt: app, configuration: configuration, completionHandler: finish)
            } else if let url = urls.first, urls.count == 1 {
                NSWorkspace.shared.open(url, configuration: configuration, completionHandler: finish)
            } else if !urls.isEmpty {
                guard let handler = NSWorkspace.shared.urlForApplication(toOpen: urls[0]) else { throw HelperError(code: "not-found", message: "No app opens \(urls[0].lastPathComponent).") }
                NSWorkspace.shared.open(urls, withApplicationAt: handler, configuration: configuration, completionHandler: finish)
            } else {
                throw HelperError.usage("open needs bundleId, path, documents or url")
            }
            done.wait()
            if let failure { throw HelperError.failed("It could not be opened: \(failure.localizedDescription)") }
            var result: JSON = ["op": op, "opened": true]
            if let opened {
                result["pid"] = Int(opened.processIdentifier)
                result["bundleId"] = opened.bundleIdentifier
                result["app"] = opened.localizedName
                if command["verifyForeground"] as? Bool == true {
                    result["performed"] = LiveApplications.visibleInFront(opened)
                }
            }
            return result
        }
        let app: NSRunningApplication
        if let pid = (command["pid"] as? NSNumber)?.int32Value {
            guard let running = NSRunningApplication(processIdentifier: pid), bundleId == nil || running.bundleIdentifier == bundleId else {
                throw HelperError(code: "stale-target", message: "That app is no longer running.")
            }
            app = running
        } else if let bundleId, let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
            app = running
        } else {
            throw HelperError(code: "stale-target", message: "That app is not running.")
        }
        if app.processIdentifier == getpid() || AXActions.refusedBundles.contains(app.bundleIdentifier ?? "") {
            throw HelperError(code: "refused", message: "Aux never acts in itself.")
        }
        try beginDispatch(id)
        var done: Bool
        switch op {
        case "quit": done = Self.quit(app)
        case "forceQuit": done = app.forceTerminate() || kill(app.processIdentifier, SIGKILL) == 0
        case "hide": done = app.hide()
        case "unhide": done = app.unhide()
        case "activate":
            if command["verifyForeground"] as? Bool == true {
                done = LiveApplications.reveal(app)
            } else {
                done = app.activate()
            }
        default: throw HelperError.usage("op is open, quit, forceQuit, hide, unhide or activate")
        }
        if op == "quit" || op == "forceQuit" {
            done = Settle.until({ app.isTerminated }, limit: Self.quitWait, step: 0.02, now: { ProcessInfo.processInfo.systemUptime }, sleep: { Thread.sleep(forTimeInterval: $0) }) || done
        }
        return ["op": op, "performed": done, "terminated": app.isTerminated, "pid": Int(app.processIdentifier)]
    }
    /// How long a quitting app is watched for before the answer says whether it has gone (it may be asking to save).
    static let quitWait: TimeInterval = 2

    /// Quits an app as a person does: its own Quit menu item (the one with ⌘Q), else ⌘Q to it.
    static func quit(_ app: NSRunningApplication) -> Bool {
        let application = AXUIElementCreateApplication(app.processIdentifier)
        if let bar: AXUIElement = AXActions.attribute(application, kAXMenuBarAttribute),
           let menus: [AXUIElement] = AXActions.attribute(bar, kAXChildrenAttribute), menus.count > 1 {
            // The app's own menu, next to the Apple menu.
            var queue: [AXUIElement] = [menus[1]]
            while !queue.isEmpty {
                let item = queue.removeFirst()
                if AX.string(item, kAXMenuItemCmdCharAttribute)?.uppercased() == "Q",
                   ((AXActions.attribute(item, kAXMenuItemCmdModifiersAttribute) as NSNumber?)?.intValue ?? 0) == 0 {
                    return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
                }
                queue += AXActions.attribute(item, kAXChildrenAttribute) ?? []
            }
        }
        guard let chord = PointerInput.chord("cmd+q") else { return false }
        return (try? PointerInput.press([chord], pid: app.processIdentifier, check: {})) == 1
    }

    // MARK: act.screen

    /// A picture of a whole display (`act.screen`), every window on it: `display` (an id from `act.displays`, the main one
    /// by default), a `region` of it in its points, `marks` and a `grid` drawn on, at most `maxEdge` pixels on the long side.
    /// Its `origin` and `scale` tie its pixels to screen points, for a pointer gesture with `screen: true`.
    /// On multi-display Macs (when `region == nil`), also includes display geometry metadata and a separate `overview` strip.
    func screen(_ command: JSON) throws -> JSON {
        guard Permission.screenRecording.granted else { ComputerUseAccess.ask(for: .screenRecording); throw WindowCapture.required }
        let snapshot = Displays.snapshot()
        let displays = snapshot.entries
        let wanted = (command["display"] as? NSNumber)?.uint32Value
        guard let display = displays.first(where: { wanted == nil ? $0["main"] as? Bool == true : ($0["display"] as? Int) == Int(wanted!) }) ?? (wanted == nil ? displays.first : nil),
              let number = display["display"] as? Int, let frame = display["frame"] as? [Double] else {
            throw HelperError(code: "not-found", message: "No such display.")
        }
        let bounds = CGRect(x: frame[0], y: frame[1], width: frame[2], height: frame[3])
        let region = try CapturedFrame.region(command["region"] as? [Double], in: bounds)
        let marks = try CaptureMarks.parse(command["marks"]) ?? []
        let edge = (command["maxEdge"] as? NSNumber)?.intValue ?? WindowCapture.defaultEdge
        var result = try WindowCapture.screen(
            display: CGDirectDisplayID(number),
            size: bounds.size,
            region: command["region"] == nil ? nil : region,
            edge: edge,
            marks: marks,
            grid: (command["grid"] as? NSNumber)?.doubleValue,
            overviewDisplays: snapshot.infos,
            cursorDisplay: snapshot.cursorDisplay.map { CGDirectDisplayID($0) }
        )
        result["display"] = number
        result["origin"] = [bounds.minX + region.minX, bounds.minY + region.minY]
        if let width = result["width"] as? Int { result["scale"] = Double(width) / region.width }
        if let backingScale = display["scale"] as? Double { result["backingScale"] = backingScale }
        result["region"] = [region.minX, region.minY, region.width, region.height]
        result["displays"] = displays
        if let cursorDisplay = snapshot.cursorDisplay { result["cursorDisplay"] = cursorDisplay }
        if let cursorPoint = snapshot.cursorPoint { result["cursorPoint"] = [Double(cursorPoint.x), Double(cursorPoint.y)] }
        return result
    }

    // MARK: act.system

    /// The Mac's own places, read like a window so their controls can be acted on (`act.system`): the `dock`, the
    /// `menuExtras` every app puts at the right of the menu bar, `controlCenter`, `notificationCenter`, `spotlight` (opened
    /// with its shortcut when it isn't showing) and the `appleMenu`. Each answers one or more reads, each with a `snapshot`
    /// that `act.perform`, `act.do` and a pointer gesture with `screen: true` take; frames are screen points.
    func system(id: String, _ command: JSON) throws -> JSON {
        guard let target = command["target"] as? String else { throw HelperError.usage("act.system requires target") }
        guard AXIsProcessTrusted() else { ComputerUseAccess.ask(for: .accessibility); throw Self.accessibilityRequired }
        let find = command["find"] as? String
        func app(_ bundleId: String) throws -> NSRunningApplication {
            guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first else {
                throw HelperError(code: "not-found", message: "\(bundleId) is not running.")
            }
            return app
        }
        var roots: [(app: NSRunningApplication, root: AXUIElement, items: [AXUIElement])] = []
        func extras(_ app: NSRunningApplication) -> AXUIElement? { AXActions.attribute(AXUIElementCreateApplication(app.processIdentifier), "AXExtrasMenuBar") }
        switch target {
        case "dock":
            let dock = try app("com.apple.dock"), root = AXUIElementCreateApplication(dock.processIdentifier)
            roots.append((dock, root, [root]))
        case "menuExtras":
            for running in NSWorkspace.shared.runningApplications where !running.isTerminated && running.processIdentifier != getpid()
                && !AXActions.refusedBundles.contains(running.bundleIdentifier ?? "") {
                if let bar = extras(running) { roots.append((running, bar, [bar])) }
            }
        case "controlCenter":
            let center = try app("com.apple.controlcenter")
            guard let bar = extras(center) else { throw HelperError(code: "not-found", message: "Control Center has nothing to read.") }
            roots.append((center, bar, [bar]))
        case "notificationCenter":
            let center = try app("com.apple.notificationcenterui"), root = AXUIElementCreateApplication(center.processIdentifier)
            roots.append((center, root, [root]))
        case "spotlight":
            let spotlight = try app("com.apple.Spotlight"), root = AXUIElementCreateApplication(spotlight.processIdentifier)
            let showing = { ((AXActions.attribute(root, kAXWindowsAttribute) as [AXUIElement]?) ?? []).isEmpty == false }
            if !showing(), let chord = PointerInput.chord("spotlight") ?? PointerInput.chord("cmd+space") {
                try beginDispatch(id)
                _ = try PointerInput.press([chord], pid: spotlight.processIdentifier, global: true, check: { try self.checkCancelled(id) })
                _ = Settle.until(showing, limit: Self.onScreenWait, step: 0.02, now: { ProcessInfo.processInfo.systemUptime }, sleep: { Thread.sleep(forTimeInterval: $0) })
            }
            roots.append((spotlight, root, [root]))
        case "appleMenu":
            // The Apple menu is the same in every app: read from the app that owns the menu bar, or Finder's when that is Aux.
            let owner = NSWorkspace.shared.menuBarOwningApplication.flatMap { owner in
                owner.processIdentifier == getpid() || AXActions.refusedBundles.contains(owner.bundleIdentifier ?? "") ? nil : owner
            }
            let menuApp = try owner ?? app("com.apple.finder")
            guard let bar: AXUIElement = AXActions.attribute(AXUIElementCreateApplication(menuApp.processIdentifier), kAXMenuBarAttribute),
                  let first = (AXActions.attribute(bar, kAXChildrenAttribute) as [AXUIElement]?)?.first else {
                throw HelperError(code: "not-found", message: "The Apple menu could not be read.")
            }
            roots.append((menuApp, first, [first]))
        default: throw HelperError.usage("target is dock, menuExtras, controlCenter, notificationCenter, spotlight or appleMenu")
        }
        let session = command["sessionScope"] as? String ?? ""
        let reads = roots.map { entry -> JSON in
            let pid = entry.app.processIdentifier, bundleId = entry.app.bundleIdentifier ?? ""
            let menu = target == "appleMenu" || target == "menuExtras" || target == "controlCenter"
            var walk = Self.walk(entry.items, menu: false, origin: .zero, find: find, windowButtons: true)
            let snapshotId = locked { () -> String in
                generation += 1
                for index in walk.elements.indices {
                    guard let ref = walk.elements[index]["ref"] as? String, let found = walk.refs[ref] else { continue }
                    walk.elements[index]["id"] = elementIds.id(for: found.element, pid: pid, role: found.fingerprint.role, session: session)
                }
                let id = "s\(generation)"
                let key = SnapshotScope(window: WindowScope(session: session, window: 0), kind: "system:\(target):\(pid)")
                if let prior = latestSnapshots.updateValue(id, forKey: key) { snapshots[prior] = nil; retired[prior] = key }
                snapshots[id] = Snapshot(id: id, pid: pid, bundleId: bundleId, windowId: 0, window: entry.root, scope: "system", session: session, focused: nil,
                                         origin: nil, windowSize: nil, elements: walk.refs, abilities: walk.abilities, continuation: nil, find: find, entries: walk.elements)
                return id
            }
            ChangeWatch.shared.attach(pid: pid, scope: session)
            var read: JSON = ["snapshot": snapshotId, "scope": "system", "target": target, "pid": Int(pid), "bundleId": bundleId,
                              "app": entry.app.localizedName ?? bundleId, "elements": walk.elements, "menu": menu]
            if let truncated = walk.truncated { read["truncated"] = truncated }
            return read
        }
        return ["target": target, "reads": reads]
    }
}

/// The clipboard (`act.clipboard`): `read` its text, URLs and files; `write` text, URLs and files (paths) to it; `clear` it.
enum Clipboard {
    static func run(_ command: JSON) throws -> JSON {
        return try Actuator.pasteboardLock.withLock {
            let board = NSPasteboard.general
            switch command["op"] as? String {
            case "read":
                var result: JSON = ["types": (board.types ?? []).map(\.rawValue), "changeCount": board.changeCount]
                result["text"] = board.string(forType: .string)
                let urls = board.readObjects(forClasses: [NSURL.self], options: nil) as? [URL] ?? []
                result["files"] = urls.filter(\.isFileURL).map(\.path)
                result["urls"] = urls.filter { !$0.isFileURL }.map(\.absoluteString)
                return result
            case "write":
                var objects: [NSPasteboardWriting] = []
                if let text = command["text"] as? String { objects.append(text as NSString) }
                for text in command["urls"] as? [String] ?? [] {
                    guard let url = URL(string: text) else { throw HelperError.usage("\(text) is not a URL") }
                    objects.append(url as NSURL)
                }
                for path in command["files"] as? [String] ?? [] { objects.append(URL(fileURLWithPath: (path as NSString).expandingTildeInPath) as NSURL) }
                guard !objects.isEmpty else { throw HelperError.usage("write needs text, urls or files") }
                board.clearContents()
                return ["written": board.writeObjects(objects), "changeCount": board.changeCount]
            case "clear":
                board.clearContents()
                return ["cleared": true, "changeCount": board.changeCount]
            default: throw HelperError.usage("op is read, write or clear")
            }
        }
    }
}

/// The Mac's displays (`act.displays`): each one's id, frame and visible frame in screen points (top-left origin, as
/// window bounds are), pixels per point, which is the main one, and which holds the cursor.
enum Displays {
    struct Snapshot {
        let entries: [JSON]
        let infos: [WindowCapture.DisplayInfo]
        let cursorDisplay: Int?
        let cursorPoint: CGPoint?
    }

    /// Resolves which display holds `point` (top-left global screen coordinates), falling back to the
    /// nearest display when `point` sits on a display's right/bottom edge. Pure, so it is unit-tested.
    static func displayContaining(point: CGPoint, in frames: [(id: Int, frame: CGRect)]) -> Int? {
        if let exact = frames.first(where: { $0.frame.contains(point) }) { return exact.id }
        guard !frames.isEmpty else { return nil }
        func distanceSquared(to rect: CGRect) -> CGFloat {
            let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
            let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
            return dx * dx + dy * dy
        }
        return frames.min { distanceSquared(to: $0.frame) < distanceSquared(to: $1.frame) }?.id
    }

    static func snapshot(cursorPoint: CGPoint? = CGEvent(source: nil)?.location) -> Snapshot {
        let primary = NSScreen.screens.first?.frame.height ?? 0
        func flippedRect(_ rect: CGRect) -> CGRect {
            CGRect(x: rect.minX, y: primary - rect.maxY, width: rect.width, height: rect.height)
        }
        func array(_ rect: CGRect) -> [Double] { [rect.minX, rect.minY, rect.width, rect.height].map(Double.init) }
        var raw: [(id: Int, name: String, frame: CGRect, visible: CGRect, scale: Double, main: Bool)] = []
        for screen in NSScreen.screens {
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { continue }
            raw.append((number.intValue, screen.localizedName, flippedRect(screen.frame), flippedRect(screen.visibleFrame),
                        Double(screen.backingScaleFactor), CGDisplayIsMain(number.uint32Value) != 0))
        }
        let cursorDisplay = cursorPoint.flatMap { displayContaining(point: $0, in: raw.map { ($0.id, $0.frame) }) }
        let entries: [JSON] = raw.map { item in
            var entry: JSON = [
                "display": item.id, "name": item.name, "frame": array(item.frame), "visibleFrame": array(item.visible),
                "scale": item.scale, "main": item.main,
            ]
            if cursorDisplay == item.id { entry["cursor"] = true }
            return entry
        }
        let infos = raw.map {
            WindowCapture.DisplayInfo(display: CGDirectDisplayID($0.id), name: $0.name, frame: $0.frame, scale: $0.scale, main: $0.main)
        }
        return Snapshot(entries: entries, infos: infos, cursorDisplay: cursorDisplay, cursorPoint: cursorPoint)
    }

    static func list() -> [JSON] {
        snapshot().entries
    }
}

/// Verified range-based text editing for `act.text` that snaps UTF-16 surrogate pair boundaries, verifies that
/// `AXSelectedTextRange` actually moved before writing `AXSelectedText`, waits for delayed AX updates before
/// falling back to whole-value replacement, refuses to coerce unknown length to `0`, and never reads or replaces
/// whole values on secure fields.
enum TextEdit {
    struct IO {
        let numberOfCharacters: () -> Int?
        let value: () -> String?
        let selectedRange: () -> CFRange?
        let setSelectedRange: (Int, Int) -> AXError
        let setSelectedText: (String) -> AXError
        let setValue: (String) -> AXError
        let waitForValueChange: (_ before: String?) -> Bool
    }

    struct Outcome {
        let status: AXError
        let usedFallback: Bool
        let range: CFRange?
        let length: Int?
        var valueMatches: Bool?
        var selectionMatches: Bool?
    }

    static func snapRange(location: Int, length: Int, in text: NSString) -> NSRange {
        var start = max(0, min(text.length, location))
        let rawLength = max(0, length)
        var end = max(start, min(text.length, start + rawLength))
        if start > 0 && start < text.length && CFStringIsSurrogateLowCharacter(text.character(at: start)) {
            start -= 1
            if rawLength == 0 { end = start }
        }
        if end > start && end < text.length && CFStringIsSurrogateLowCharacter(text.character(at: end)) {
            end += 1
        }
        return NSRange(location: start, length: max(0, end - start))
    }

    static func run(op: String, text: String?, location: Int?, length: Int, secure: Bool, io: IO) -> Outcome {
        let beforeValue: String? = secure ? nil : io.value()
        let knownLength: Int? = io.numberOfCharacters() ?? (beforeValue as NSString?)?.length

        func clamped(_ loc: Int, _ len: Int) -> (Int, Int) {
            if let beforeNS = beforeValue as NSString? {
                let snapped = snapRange(location: loc, length: len, in: beforeNS)
                return (snapped.location, snapped.length)
            }
            if let knownLength {
                let s = max(0, min(knownLength, loc))
                let e = max(s, min(knownLength, s + max(0, len)))
                return (s, e - s)
            }
            return (max(0, loc), max(0, len))
        }

        if op == "select" {
            let (loc, len) = clamped(location ?? 0, length)
            let status = io.setSelectedRange(loc, len)
            let range = io.selectedRange()
            return Outcome(status: status, usedFallback: false, range: range, length: knownLength,
                           selectionMatches: range.map { $0.location == loc && $0.length == len })
        }

        guard let text else {
            return Outcome(status: .illegalArgument, usedFallback: false, range: io.selectedRange(), length: knownLength)
        }

        var targetSelection: (Int, Int)?
        switch op {
        case "append":
            guard let knownLength else {
                return Outcome(status: .cannotComplete, usedFallback: false, range: io.selectedRange(), length: nil)
            }
            targetSelection = (knownLength, 0)
        case "replace":
            targetSelection = clamped(location ?? 0, length)
        case "insert":
            if let location {
                targetSelection = clamped(location, 0)
            }
        default:
            return Outcome(status: .illegalArgument, usedFallback: false, range: io.selectedRange(), length: knownLength)
        }

        // A write can move the caret even when AX reports a timeout. Derive the edit once,
        // before dispatch, and never infer an unknown insertion point from the field length.
        let editRange: NSRange? = {
            guard let before = beforeValue as NSString? else { return nil }
            if let (loc, len) = targetSelection { return snapRange(location: loc, length: len, in: before) }
            guard let range = io.selectedRange(), range.location >= 0, range.length >= 0,
                  range.location <= before.length, range.length <= before.length - range.location else { return nil }
            return snapRange(location: range.location, length: range.length, in: before)
        }()
        let expected = editRange.flatMap { (beforeValue as NSString?)?.replacingCharacters(in: $0, with: text) }
        var status: AXError = .success
        if let (loc, len) = targetSelection {
            status = io.setSelectedRange(loc, len)
            if status == .success {
                let actual = io.selectedRange()
                if actual?.location != loc || actual?.length != len { status = .cannotComplete }
            }
        }

        var usedFallback = false
        if status == .success {
            status = io.setSelectedText(text)
            if let beforeValue, expected != beforeValue, status == .success || status == .cannotComplete {
                _ = io.waitForValueChange(beforeValue)
            }
        }
        var current = secure ? nil : io.value()
        if let expected, let editRange, let beforeValue {
            if current == expected {
                status = .success
            } else if current == beforeValue {
                // An unrelated edit while waiting must never be overwritten by a stale whole value.
                status = io.setValue(expected)
                usedFallback = true
                if status == .success || status == .cannotComplete {
                    _ = io.waitForValueChange(beforeValue)
                    current = io.value()
                    if current == expected {
                        status = .success
                        _ = io.setSelectedRange(editRange.location + text.utf16.count, 0)
                    }
                }
            }
        }
        let matches = expected.flatMap { wanted in current.map { $0 == wanted } }
        return Outcome(status: status, usedFallback: usedFallback, range: io.selectedRange(),
                       length: current?.utf16.count ?? io.numberOfCharacters(), valueMatches: matches)
    }
}
