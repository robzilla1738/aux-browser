import ApplicationServices
import CoreGraphics
import Foundation
import Testing
@testable import AuxComputerUse

/// In-memory AX tree harness using real `AXUIElementCreateApplication` handles and real `AXValue`
/// geometry so `Actuator.walk` exercises its exact production parsing, clipping, redaction, and ref logic.
private final class MockAXTree {
    struct Node {
        let element: AXUIElement
        var attributes: [String: Any]
        var offered: [String]
        var labelText: String?
    }

    private var nextPid: pid_t = 100_000
    private var nodes: [AXKey: Node] = [:]
    private(set) var readsByElement: [AXKey: [[String]]] = [:]
    private(set) var labelTextCalls = 0
    private(set) var offeredCalls = 0

    static func axPoint(_ point: CGPoint) -> AXValue {
        var value = point
        return AXValueCreate(.cgPoint, &value)!
    }

    static func axSize(_ size: CGSize) -> AXValue {
        var value = size
        return AXValueCreate(.cgSize, &value)!
    }

    @discardableResult
    func add(role: String,
             subrole: String? = nil,
             identifier: String? = nil,
             title: String? = nil,
             description: String? = nil,
             value: Any? = nil,
             placeholder: String? = nil,
             frame: CGRect? = nil,
             enabled: Bool? = nil,
             focused: Bool? = nil,
             selected: Bool? = nil,
             disclosing: Bool? = nil,
             titleUIElement: AXUIElement? = nil,
             labelText: String? = nil,
             cmdChar: String? = nil,
             cmdModifiers: Int? = nil,
             markChar: String? = nil,
             children: [AXUIElement] = [],
             offered: [String] = []) -> AXUIElement {
        nextPid += 1
        let element = AXUIElementCreateApplication(nextPid)
        var attrs: [String: Any] = [kAXRoleAttribute: role]
        if let subrole { attrs[kAXSubroleAttribute] = subrole }
        if let identifier { attrs[kAXIdentifierAttribute] = identifier }
        if let title { attrs[kAXTitleAttribute] = title }
        if let description { attrs[kAXDescriptionAttribute] = description }
        if let value { attrs[kAXValueAttribute] = value }
        if let placeholder { attrs[kAXPlaceholderValueAttribute] = placeholder }
        if let frame {
            attrs[kAXPositionAttribute] = Self.axPoint(frame.origin)
            attrs[kAXSizeAttribute] = Self.axSize(frame.size)
        }
        if let enabled { attrs[kAXEnabledAttribute] = enabled }
        if let focused { attrs[kAXFocusedAttribute] = focused }
        if let selected { attrs[kAXSelectedAttribute] = selected }
        if let disclosing { attrs[kAXDisclosingAttribute] = disclosing }
        if let titleUIElement { attrs[kAXTitleUIElementAttribute] = titleUIElement }
        if let cmdChar { attrs[kAXMenuItemCmdCharAttribute] = cmdChar }
        if let cmdModifiers { attrs[kAXMenuItemCmdModifiersAttribute] = NSNumber(value: cmdModifiers) }
        if let markChar { attrs[kAXMenuItemMarkCharAttribute] = markChar }
        if !children.isEmpty { attrs[kAXChildrenAttribute] = children }
        nodes[AXKey(element: element)] = Node(element: element, attributes: attrs, offered: offered, labelText: labelText)
        return element
    }

    func setChildren(_ parent: AXUIElement, _ children: [AXUIElement]) {
        nodes[AXKey(element: parent)]?.attributes[kAXChildrenAttribute] = children
    }

    func setAttribute(_ element: AXUIElement, _ name: String, _ value: Any) {
        nodes[AXKey(element: element)]?.attributes[name] = value
    }

    func resetCounters() {
        readsByElement.removeAll()
        labelTextCalls = 0
        offeredCalls = 0
    }

    func makeIO() -> Actuator.WalkIO {
        Actuator.WalkIO(
            read: { [self] element, names in
                let key = AXKey(element: element)
                readsByElement[key, default: []].append(names)
                guard let node = nodes[key] else { return [:] }
                var out: [String: Any] = [:]
                for name in names {
                    if let val = node.attributes[name] { out[name] = val }
                }
                return out
            },
            labelText: { [self] raw in
                labelTextCalls += 1
                guard let raw, CFGetTypeID(raw as AnyObject) == AXUIElementGetTypeID() else { return nil }
                let element = raw as! AXUIElement
                return nodes[AXKey(element: element)]?.labelText
            },
            offered: { [self] element, _ in
                offeredCalls += 1
                return nodes[AXKey(element: element)]?.offered ?? []
            },
            childrenAttribute: { [self] element, name in
                nodes[AXKey(element: element)]?.attributes[name] as? [AXUIElement]
            }
        )
    }

    func attributesRead(for element: AXUIElement) -> Set<String> {
        Set((readsByElement[AXKey(element: element)] ?? []).flatMap { $0 })
    }
}

private func canonicalJSON(_ elements: [JSON]) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: elements, options: [.sortedKeys])
    return String(decoding: data, as: UTF8.self)
}

@Test func detachedKeyboardFocusIsAddressableWithoutReadingChildrenOrExposingSecureValues() throws {
    let tree = MockAXTree()
    let child = tree.add(role: "AXStaticText", value: "Detached child")
    let editor = tree.add(role: "AXTextField", subrole: "AXSecureTextField", title: "Rename field", value: "hidden draft",
                          frame: CGRect(x: 30, y: 50, width: 200, height: 20), children: [child], offered: ["replaceText"])
    let window = tree.add(role: "AXWindow", title: "Focused window")
    let direct: Actuator.KeyboardFocus = (editor, { _ in true }, { nil })
    let confirmed = Actuator.walk([window], menu: false, origin: CGPoint(x: 20, y: 40), find: nil, io: tree.makeIO(), keyboardFocus: direct)
    let entry = try #require(confirmed.elements.first { $0["focused"] as? Bool == true })
    let ref = try #require(entry["ref"] as? String)
    let actionable = try #require(confirmed.refs[ref])
    #expect(CFEqual(actionable.element, editor))
    #expect(entry["frame"] as? [Int] == [10, 10, 200, 20])
    #expect(entry["redacted"] as? Bool == true && entry["value"] == nil)
    #expect(!tree.attributesRead(for: editor).contains(kAXChildrenAttribute))
    #expect(tree.attributesRead(for: child).isEmpty)
    let explicit = Actuator.walk([editor], menu: false, origin: CGPoint(x: 20, y: 40), find: nil, io: tree.makeIO(), editorRoot: true)
    #expect(explicit.elements.count == 1)
    #expect(explicit.elements.first?["focused"] as? Bool == true)
    #expect(explicit.elements.first?["redacted"] as? Bool == true)
    #expect(tree.attributesRead(for: child).isEmpty)
    let hidden = Actuator.walk([window], menu: false, origin: .zero, find: "hidden draft", io: tree.makeIO(), keyboardFocus: direct)
    #expect(hidden.elements.isEmpty)
    let otherWindow = Actuator.walk([window], menu: false, origin: .zero, find: nil, io: tree.makeIO(), keyboardFocus: (editor, { _ in false }, { nil }))
    #expect(otherWindow.elements.allSatisfy { $0["title"] as? String != "Rename field" })
    let outline = tree.add(role: "AXOutline", title: "File list", offered: ["showMenu"])
    tree.setChildren(window, [outline])
    let alternate = Actuator.walk([window], menu: false, origin: .zero, find: nil, io: tree.makeIO(), keyboardFocus: (outline, { _ in true }, { editor }))
    #expect(alternate.refs.values.contains { CFEqual($0.element, editor) })
    #expect(alternate.elements.first { $0["focused"] as? Bool == true }?["redacted"] as? Bool == true)
    tree.setChildren(window, [editor])
    let attached = Actuator.walk([window], menu: false, origin: .zero, find: nil, io: tree.makeIO(), keyboardFocus: direct)
    #expect(attached.refs.values.filter { CFEqual($0.element, editor) }.count == 1)
}

@Test func detachedEditorRequiresRepeatedAppFocusToIdentifyTheSameTextControl() {
    let tree = MockAXTree()
    let editor = tree.add(role: "AXTextField")
    let other = tree.add(role: "AXTextField")
    func verify(_ reported: AXUIElement?, _ confirmed: AXUIElement?, pid: pid_t = 42, role: String = "AXTextField") -> Bool {
        AX.verifiedTextFocus(reported, confirmed: confirmed, pid: 42, elementPID: { _ in pid }, role: { _ in role }) != nil
    }
    #expect(verify(editor, editor))
    #expect(verify(editor, editor, role: "AXSecureTextField"))
    #expect(!verify(editor, nil))
    #expect(!verify(editor, other))
    #expect(!verify(editor, editor, pid: 43))
    #expect(!verify(editor, editor, role: "AXOutline"))
}

@Test func focusWindowMembershipChecksOwningWindowAndProcess() {
    let tree = MockAXTree()
    let editor = tree.add(role: "AXTextField")
    let parent = tree.add(role: "AXGroup")
    let window = tree.add(role: "AXWindow")
    let other = tree.add(role: "AXWindow")
    let pid: pid_t = 42
    var claimedWindow = window
    var claimedPID = pid
    func linked(_ element: AXUIElement, _ name: String) -> AXUIElement? {
        if CFEqual(element, editor), name == kAXParentAttribute { return parent }
        if CFEqual(element, parent), name == kAXWindowAttribute { return claimedWindow }
        return nil
    }
    func belongs() -> Bool {
        AX.belongsToWindow(editor, window: window, pid: pid, elementPID: { CFEqual($0, editor) ? claimedPID : pid }, link: linked)
    }
    func alternate() -> AXUIElement? {
        AX.distinctTextFocus(editor, from: parent, inWindow: { _ in belongs() }, role: { _ in "AXTextField" })
    }
    #expect(belongs())
    #expect(alternate().map { CFEqual($0, editor) } == true)
    #expect(AX.distinctTextFocus(editor, from: editor, inWindow: { _ in true }, role: { _ in "AXTextField" }) == nil)
    #expect(AX.distinctTextFocus(editor, from: parent, inWindow: { _ in true }, role: { _ in "AXOutline" }) == nil)
    claimedWindow = other
    #expect(!belongs())
    #expect(alternate() == nil)
    claimedWindow = window
    claimedPID = pid + 1
    #expect(!belongs())
    #expect(alternate() == nil)
    #expect(!AX.belongsToWindow(editor, window: window, pid: pid, elementPID: { _ in pid }, link: { element, name in
        name == kAXParentAttribute ? (CFEqual(element, editor) ? parent : editor) : nil
    }))
}

@Test func keyboardFocusAcceptsOnlyVerifiedAttachedWindowsOrTheirControls() {
    let tree = MockAXTree()
    let window = tree.add(role: "AXWindow")
    let alternateWindowHandle = tree.add(role: "AXWindow")
    let child = tree.add(role: "AXWindow")
    let editor = tree.add(role: "AXTextField")
    let sibling = tree.add(role: "AXWindow")
    let unrelated = tree.add(role: "AXWindow")
    let pid: pid_t = 42, windowID: CGWindowID = 1269
    func owns(_ element: AXUIElement) -> Bool {
        AX.belongsToWindow(element, window: window, pid: pid, windowID: windowID,
                           elementPID: { CFEqual($0, unrelated) ? pid + 1 : pid },
                           serverWindow: { CFEqual($0, alternateWindowHandle) || CFEqual($0, unrelated) ? windowID : nil }, link: { element, attribute in
            if CFEqual(element, editor), attribute == kAXWindowAttribute { return child }
            if (CFEqual(element, child) || CFEqual(element, unrelated)), attribute == kAXParentAttribute { return window }
            return nil
        })
    }
    var controlReads = 0
    func matches(_ reported: AXUIElement?, related: Bool = true) -> Bool {
        AX.keyboardFocusMatches(reported, window: window, allowRelated: related, focused: { controlReads += 1; return editor }, owns: owns)
    }
    #expect(matches(window))
    #expect(matches(alternateWindowHandle))
    #expect(matches(child))
    #expect(!matches(child, related: false))
    #expect(!matches(sibling))
    #expect(!matches(unrelated))
    #expect(controlReads == 0, "A different reported window never borrows the last focused control")
    #expect(matches(nil))
    #expect(controlReads == 1)
    #expect(!AX.keyboardFocusMatches(nil, window: window, allowRelated: true, focused: { nil }, owns: owns))
}

@Test func twoPhaseFindMatchesSinglePhaseOutputAcrossClipsRedactionLabelsStatesAndMenus() throws {
    let tree = MockAXTree()
    let origin = CGPoint(x: 100, y: 100)

    // External label referenced via AXTitleUIElement
    let emailLabel = tree.add(role: "AXStaticText", value: "Work Email:", frame: CGRect(x: 110, y: 110, width: 80, height: 18), labelText: "Work Email:")
    let emailField = tree.add(role: "AXTextField", identifier: "email-input", value: "ada@example.com", placeholder: "Enter email",
                              frame: CGRect(x: 200, y: 110, width: 180, height: 24), focused: true, titleUIElement: emailLabel,
                              offered: ["setValue", "replaceText", "focus"])
    let passwordField = tree.add(role: "AXTextField", subrole: "AXSecureTextField", title: "Account Password",
                                 value: "super-secret-token", frame: CGRect(x: 200, y: 140, width: 180, height: 24),
                                 offered: ["setValue", "replaceText"])
    let skippedScrollbar = tree.add(role: "AXScrollBar", title: "Needle inside scrollbar", frame: CGRect(x: 500, y: 100, width: 12, height: 200))
    let skippedClose = tree.add(role: "AXButton", subrole: "AXCloseButton", title: "Close Needle", frame: CGRect(x: 105, y: 105, width: 14, height: 14), offered: ["press"])

    // Inside scroll area (clip 120..520, 180..480)
    let visibleBtn = tree.add(role: "AXButton", title: "Needle Visible", frame: CGRect(x: 140, y: 200, width: 100, height: 28), enabled: false, offered: ["press"])
    let partialBtn = tree.add(role: "AXButton", title: "Needle Partial", frame: CGRect(x: 140, y: 465, width: 100, height: 30), offered: ["press"])
    let offscreenRow = tree.add(role: "AXRow", title: "Needle Row", frame: CGRect(x: 140, y: 900, width: 360, height: 22),
                                selected: true, disclosing: true, offered: ["select", "expand", "collapse"])
    let longValueCombo = tree.add(role: "AXComboBox", value: "Needle " + String(repeating: "x", count: Actuator.maxShortValue),
                                  frame: CGRect(x: 140, y: 250, width: 200, height: 20), offered: ["setValue"])
    // Nested web area narrowing clip horizontally to 200..420
    let webBtn = tree.add(role: "AXButton", title: "Needle Web", frame: CGRect(x: 180, y: 300, width: 60, height: 24), offered: ["press"])
    let webArea = tree.add(role: "AXWebArea", title: "Needle Web Container", frame: CGRect(x: 200, y: 260, width: 220, height: 180), children: [webBtn])
    // Floating sheet inside scroll area breaks out of scroll clip
    let sheetBtn = tree.add(role: "AXButton", title: "Needle Sheet Action", frame: CGRect(x: 140, y: 950, width: 120, height: 28), offered: ["press"])
    let sheet = tree.add(role: "AXSheet", title: "Confirm Needle", frame: CGRect(x: 120, y: 920, width: 300, height: 80), children: [sheetBtn])

    let scrollArea = tree.add(role: "AXScrollArea", frame: CGRect(x: 120, y: 180, width: 400, height: 300),
                              children: [visibleBtn, partialBtn, offscreenRow, longValueCombo, webArea, sheet])
    let window = tree.add(role: "AXWindow", title: "Test Window", frame: CGRect(x: 100, y: 100, width: 520, height: 460),
                          children: [emailLabel, emailField, passwordField, skippedScrollbar, skippedClose, scrollArea])

    // Full single-phase walk (find: nil, visibleOnly: false) gives the exact reference for every element's properties.
    let full = Actuator.walk([window], menu: false, origin: origin, find: nil, visibleOnly: false, rowsShown: false, io: tree.makeIO())

    // 1. Multi-kind "needle" query: visible, partial (shown), offscreen, selected+expanded row, long valueCut, nested webArea+btn, floating sheet+btn, skipping scrollbar & close button
    tree.resetCounters()
    let found = Actuator.walk([window], menu: false, origin: origin, find: "needle", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(found.truncated == nil)
    #expect(found.elements.count == 8)

    // Re-key expected elements from `full` matching the same treePaths
    let matchedPaths = Set(found.elements.compactMap { $0["treePath"] as? String })
    var expected = full.elements.filter { ($0["treePath"] as? String).map(matchedPaths.contains) == true }
    for idx in expected.indices { expected[idx]["ref"] = "e\(idx + 1)" }
    #expect(try canonicalJSON(found.elements) == canonicalJSON(expected))

    // Verify specific hydrated fields
    let byTitle = Dictionary(uniqueKeysWithValues: found.elements.compactMap { e in (e["title"] as? String).map { ($0, e) } })
    #expect(byTitle["Needle Visible"]?["enabled"] as? Bool == false)
    #expect(byTitle["Needle Partial"]?["shown"] as? [Int] == [40, 365, 100, 15])
    #expect(byTitle["Needle Row"]?["offscreen"] as? Bool == true)
    #expect(byTitle["Needle Row"]?["selected"] as? Bool == true)
    #expect(byTitle["Needle Row"]?["expanded"] as? Bool == true)
    #expect(byTitle["Needle Web"]?["shown"] as? [Int] == [100, 200, 40, 24])
    #expect(byTitle["Needle Sheet Action"]?["offscreen"] == nil, "floating sheet is never offscreen")
    #expect(found.elements.first { ($0["value"] as? String)?.hasPrefix("Needle ") == true }?["valueCut"] as? Bool == true)

    // Non-matching non-clip nodes (emailField, passwordField, emailLabel, window) never fetched Position/Size/state
    let phase2Attrs: Set<String> = [kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXDisclosingAttribute]
    for untouched in [emailLabel, emailField, passwordField, window] {
        #expect(tree.attributesRead(for: untouched).isDisjoint(with: phase2Attrs))
    }
    // Clip containers (scrollArea, webArea) fetched Position/Size for child clip; non-matching scrollArea never fetched state
    #expect(tree.attributesRead(for: scrollArea).isSuperset(of: [kAXPositionAttribute, kAXSizeAttribute]))
    #expect(tree.attributesRead(for: scrollArea).isDisjoint(with: [kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXDisclosingAttribute]))

    // 2. Secure field: secret value is NEVER matched by find; title IS matched and value stays redacted
    let bySecret = Actuator.walk([window], menu: false, origin: origin, find: "super-secret-token", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(bySecret.elements.isEmpty)

    let byTitleSecret = Actuator.walk([window], menu: false, origin: origin, find: "account password", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(byTitleSecret.elements.count == 1)
    #expect(byTitleSecret.elements[0]["redacted"] as? Bool == true)
    #expect(byTitleSecret.elements[0]["secure"] as? Bool == true)
    #expect(byTitleSecret.elements[0]["value"] == nil)

    // 3. AXTitleUIElement label matching: finds emailField by its external label and preserves focused: true
    tree.resetCounters()
    let byLabel = Actuator.walk([window], menu: false, origin: origin, find: "work email", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(byLabel.elements.map { $0["role"] as? String } == ["AXStaticText", "AXTextField"])
    #expect(byLabel.elements[1]["title"] as? String == "Work Email:")
    #expect(byLabel.elements[1]["focused"] as? Bool == true)
    #expect(tree.labelTextCalls == 1, "labelText is called ONLY for the one element that carries AXTitleUIElement without title/description")

    // 4. Matching a clip container itself (AXScrollArea) reads Position/Size once and hydrates only state attributes in Phase 2
    tree.resetCounters()
    let clipMatch = Actuator.walk([window], menu: false, origin: origin, find: "axscrollarea", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(clipMatch.elements.isEmpty || clipMatch.elements[0]["role"] as? String == "AXScrollArea")
    let scrollReads = tree.readsByElement[AXKey(element: scrollArea)] ?? []
    #expect(scrollReads.count == 3, "Phase 1 filter, clip frame read, and Phase 2 state-only read (no duplicate Position/Size)")
    #expect(!scrollReads[2].contains(kAXPositionAttribute) && !scrollReads[2].contains(kAXSizeAttribute))

    // 5. Menu walk with find preserves shortcut, checked, and skips untitled separators/containers
    let sep = tree.add(role: "AXMenuItem")
    let exportItem = tree.add(role: "AXMenuItem", title: "Export PNG", cmdChar: "e", cmdModifiers: 1, markChar: "✓", offered: ["press"])
    let otherItem = tree.add(role: "AXMenuItem", title: "Duplicate", cmdChar: "d", cmdModifiers: 0, offered: ["press"])
    let fileMenu = tree.add(role: "AXMenu", children: [sep, exportItem, otherItem])
    let fileBarItem = tree.add(role: "AXMenuBarItem", title: "File", children: [fileMenu])

    tree.resetCounters()
    let menuFind = Actuator.walk([fileBarItem], menu: true, origin: nil, find: "export", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(menuFind.elements.count == 1)
    #expect(menuFind.elements[0]["title"] as? String == "Export PNG")
    #expect(menuFind.elements[0]["shortcut"] as? String == "⇧⌘E")
    #expect(menuFind.elements[0]["checked"] as? Bool == true)
    #expect(tree.attributesRead(for: otherItem).isDisjoint(with: phase2Attrs))
}

@Test func fourHundredRowTableFindSkipsPhase2IPCOnAllNonMatchingRowsAndMatchesExactOffscreenRow() throws {
    let tree = MockAXTree()
    let origin = CGPoint(x: 80, y: 140)
    let customers = ["Northwind", "Southwind", "Eastwind", "Westwind", "Contoso", "Fabrikam"]
    let months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
    let statuses = ["Shipped", "Pending", "Cancelled"]

    var rowElements: [AXUIElement] = []
    var nonMatchingNodes: [AXUIElement] = []
    var targetRow: AXUIElement!
    var targetCheckbox: AXUIElement!
    var targetOrderText: AXUIElement!
    var targetTotalText: AXUIElement!

    for i in 0..<400 {
        let id = String(format: "ORD-%04d", i + 1)
        let rowY = CGFloat(180 + i * 24)
        let box = tree.add(role: "AXCheckBox", description: "Tick \(id)", value: NSNumber(value: 0),
                           frame: CGRect(x: 104, y: rowY, width: 24, height: 20), offered: ["press"])
        let c0 = tree.add(role: "AXCell", frame: CGRect(x: 100, y: rowY, width: 40, height: 22), children: [box])
        let orderText = tree.add(role: "AXStaticText", value: id, frame: CGRect(x: 142, y: rowY, width: 86, height: 20))
        let c1 = tree.add(role: "AXCell", frame: CGRect(x: 140, y: rowY, width: 90, height: 22), children: [orderText])
        let custText = tree.add(role: "AXStaticText", value: customers[i % 6], frame: CGRect(x: 232, y: rowY, width: 96, height: 20))
        let c2 = tree.add(role: "AXCell", frame: CGRect(x: 230, y: rowY, width: 100, height: 22), children: [custText])
        let monthText = tree.add(role: "AXStaticText", value: months[(i / 6) % 12], frame: CGRect(x: 332, y: rowY, width: 86, height: 20))
        let c3 = tree.add(role: "AXCell", frame: CGRect(x: 330, y: rowY, width: 90, height: 22), children: [monthText])
        let statusText = tree.add(role: "AXStaticText", value: statuses[(i + i / 7) % 3], frame: CGRect(x: 422, y: rowY, width: 76, height: 20))
        let c4 = tree.add(role: "AXCell", frame: CGRect(x: 420, y: rowY, width: 80, height: 22), children: [statusText])
        let totalText = tree.add(role: "AXStaticText", value: "$\(20 + (i * 37) % 480)", frame: CGRect(x: 502, y: rowY, width: 56, height: 20))
        let c5 = tree.add(role: "AXCell", frame: CGRect(x: 500, y: rowY, width: 60, height: 22), children: [totalText])
        let row = tree.add(role: "AXRow", frame: CGRect(x: 100, y: rowY, width: 460, height: 22), children: [c0, c1, c2, c3, c4, c5], offered: ["select"])
        rowElements.append(row)
        if i == 349 {
            targetRow = row
            targetCheckbox = box
            targetOrderText = orderText
            targetTotalText = totalText
        } else {
            nonMatchingNodes += [row, c0, c1, c2, c3, c4, c5, box, orderText, custText, monthText, statusText, totalText]
        }
    }

    let table = tree.add(role: "AXTable", frame: CGRect(x: 100, y: 180, width: 460, height: 9600), children: rowElements)
    let scroll = tree.add(role: "AXScrollArea", frame: CGRect(x: 100, y: 180, width: 480, height: 388), children: [table], offered: ["scrollUp", "scrollDown"])
    let search = tree.add(role: "AXTextField", subrole: "AXSearchField", placeholder: "Filter orders", frame: CGRect(x: 100, y: 150, width: 250, height: 26), offered: ["setValue", "replaceText"])
    let window = tree.add(role: "AXWindow", title: "Aux Bench", frame: CGRect(x: 80, y: 140, width: 520, height: 460), children: [search, scroll])

    tree.resetCounters()
    let walk = Actuator.walk([window], menu: false, origin: origin, find: "ORD-0350", visibleOnly: false, rowsShown: false, io: tree.makeIO())

    #expect(walk.truncated == nil)
    // Matching multi-column row emits the AXRow plus its checkbox and all 5 sibling column texts so totals/statuses are visible.
    #expect(walk.elements.count == 7)
    #expect(walk.elements[0]["role"] as? String == "AXRow")
    #expect(walk.elements[1]["role"] as? String == "AXCheckBox")
    #expect(walk.elements[1]["description"] as? String == "Tick ORD-0350")
    #expect(walk.elements[1]["offscreen"] as? Bool == true)
    #expect(walk.elements[1]["frame"] as? [Int] == [24, 180 + 349 * 24 - 140, 24, 20])
    #expect(walk.elements[1]["actions"] as? [String] == ["press"])
    #expect(walk.elements[2]["role"] as? String == "AXStaticText")
    #expect(walk.elements[2]["value"] as? String == "ORD-0350")
    #expect(walk.elements[2]["offscreen"] as? Bool == true)
    #expect(walk.elements[2]["frame"] as? [Int] == [62, 180 + 349 * 24 - 140, 86, 20])
    #expect(walk.elements[6]["value"] as? String == "$\(20 + (349 * 37) % 480)")

    // Zero geometry, state, or action IPC on ALL ~5,187 non-matching non-clip nodes!
    let phase2Attrs: Set<String> = [kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXDisclosingAttribute]
    for node in nonMatchingNodes + [table, search, window] {
        #expect(tree.attributesRead(for: node).isDisjoint(with: phase2Attrs))
    }
    // Only the 1 scroll area (for clip) + the single matched row read Position/Size!
    #expect(tree.attributesRead(for: scroll).isSuperset(of: [kAXPositionAttribute, kAXSizeAttribute]))
    #expect(tree.attributesRead(for: targetRow).isSuperset(of: phase2Attrs))
    #expect(tree.attributesRead(for: targetCheckbox).isSuperset(of: phase2Attrs))
    #expect(tree.attributesRead(for: targetOrderText).isSuperset(of: phase2Attrs))
    #expect(tree.attributesRead(for: targetTotalText).isSuperset(of: phase2Attrs))
    #expect(tree.offeredCalls == 13, "AXActions.offered runs ONLY for the 13 nodes in the single matched row")
    #expect(tree.labelTextCalls == 0, "labelText never runs when AXTitleUIElement is absent")

    // Cross-column find matches rows whose columns together satisfy all words (with or without pipe separators).
    let cross = Actuator.walk([window], menu: false, origin: origin, find: "\(customers[349 % 6]) \(months[(349 / 6) % 12]) ORD-0350", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(cross.elements.contains { $0["value"] as? String == "ORD-0350" })
    #expect(cross.elements.contains { $0["value"] as? String == "$\(20 + (349 * 37) % 480)" })
    let piped = Actuator.walk([window], menu: false, origin: origin, find: "\(customers[349 % 6]) | \(months[(349 / 6) % 12]) | ORD-0350", visibleOnly: false, rowsShown: false, io: tree.makeIO())
    #expect(piped.elements.count == cross.elements.count)
    let query = "\(customers[349 % 6]) | \(months[(349 / 6) % 12]) ORD-0350"
    let rows = Actuator.locate(piped.elements, name: query, role: nil, within: nil)
    #expect(rows.count == 1)
    #expect(rows.first?["role"] as? String == "AXRow")
    #expect(Actuator.locate(piped.elements, name: query, role: "button", within: nil).isEmpty)

    // Exact parity check against single-phase full walk (filtered to same paths)
    let full = Actuator.walk([window], menu: false, origin: origin, find: nil, visibleOnly: false, rowsShown: false, io: tree.makeIO())
    let paths = Set(walk.elements.compactMap { $0["treePath"] as? String })
    var expected = full.elements.filter { ($0["treePath"] as? String).map(paths.contains) == true }
    for idx in expected.indices { expected[idx]["ref"] = "e\(idx + 1)" }
    #expect(try canonicalJSON(walk.elements) == canonicalJSON(expected))
}

@Test func aWindowsOwnButtonsAreReadFromProtocolSixAndTheWalkSaysItIsStillGoing() {
    let tree = MockAXTree()
    let close = tree.add(role: "AXButton", subrole: "AXCloseButton", frame: CGRect(x: 5, y: 5, width: 14, height: 14), offered: ["press"])
    let zoom = tree.add(role: "AXButton", subrole: "AXFullScreenButton", frame: CGRect(x: 45, y: 5, width: 14, height: 14), offered: ["press"])
    let buttons = (0..<600).map { tree.add(role: "AXButton", title: "Item \($0)", frame: CGRect(x: 10, y: 30 + $0, width: 40, height: 1), offered: ["press"]) }
    let window = tree.add(role: "AXWindow", title: "W", frame: CGRect(x: 0, y: 0, width: 400, height: 700), children: [close, zoom] + buttons)
    let before = Actuator.walk([window], menu: false, origin: .zero, find: nil, io: tree.makeIO())
    #expect(!before.elements.contains { $0["subrole"] as? String == "AXCloseButton" }, "protocol 5 leaves them out")
    var counts: [Int] = []
    let after = Actuator.walk([window], menu: false, origin: .zero, find: nil, windowButtons: true, io: tree.makeIO(), progress: { counts.append($0) })
    #expect(after.elements.filter { ["AXCloseButton", "AXFullScreenButton"].contains($0["subrole"] as? String ?? "") }.count == 2)
    #expect(!counts.isEmpty && counts == counts.sorted(), "progress counts as the walk goes")
}

@Test func narrowFindVisitsSharedAXCellsOnceInAPopulatedTable() {
    let tree = MockAXTree()
    let cells = (1...10).map { tree.add(role: "AXCell", value: "Item \($0)") }
    let rows = cells.map { tree.add(role: "AXRow", children: [$0]) }
    let column = tree.add(role: "AXColumn", children: cells)
    let table = tree.add(role: "AXTable", children: rows + [column])
    let reading = Actuator.walk([table], menu: false, origin: nil, find: "Item 10", tables: true, io: tree.makeIO())
    #expect(reading.elements.count == 1)
    #expect(reading.elements.first?["value"] as? String == "Item 10")
    #expect(reading.candidates >= 10, "the tree is populated even if only one element matches")
    #expect(tree.readsByElement[AXKey(element: cells[0])]?.count == 1, "rows and columns share one AX cell")
    let visible = Actuator.walk([table], menu: false, origin: nil, find: nil, tables: true, io: tree.makeIO())
    #expect(visible.elements.first?["role"] as? String == "AXTable", "even a table without an accessible name offers a bulk-read ref")
}

@Test func stopEndsAFullSearchBeforeReadingAnotherElement() {
    let tree = MockAXTree()
    let target = tree.add(role: "AXStaticText", value: "needle")
    let window = tree.add(role: "AXWindow", children: [target])
    var visited = 0
    let cancelled = Actuator.walk([window], menu: false, origin: nil, find: "needle", io: tree.makeIO(),
        deadline: nil, stopped: { visited > 0 }, progress: { _ in visited += 1 })
    #expect(cancelled.elements.isEmpty)
    #expect(tree.readsByElement[AXKey(element: target)] == nil)
}

@Test func tableWalkSkipsAXColumnsWhenRowsArePresentAndNeverMatchesSecureCells() {
    let tree = MockAXTree()
    let secret = tree.add(role: "AXSecureTextField", title: "Token", value: "hunter2")
    let label = tree.add(role: "AXStaticText", value: "Primary")
    let row = tree.add(role: "AXRow", children: [
        tree.add(role: "AXCell", children: [label]),
        tree.add(role: "AXCell", children: [secret])
    ])
    let column = tree.add(role: "AXColumn", children: [label])
    let table = tree.add(role: "AXTable", children: [row, column])
    tree.setAttribute(table, kAXRowsAttribute, [row])
    tree.setAttribute(table, kAXColumnsAttribute, [column])

    tree.resetCounters()
    let secretSearch = Actuator.walk([table], menu: false, origin: nil, find: "hunter2", tables: true, io: tree.makeIO())
    #expect(secretSearch.elements.isEmpty, "secure field values never match row-level find")
    #expect(tree.readsByElement[AXKey(element: column)] == nil, "AXColumn is never read when AXRows and AXColumns are exposed")

    tree.resetCounters()
    let match = Actuator.walk([table], menu: false, origin: nil, find: "Primary Token", tables: true, io: tree.makeIO())
    #expect(match.elements.contains { $0["role"] as? String == "AXRow" })
    #expect(match.elements.contains { $0["role"] as? String == "AXSecureTextField" && $0["redacted"] as? Bool == true && $0["value"] == nil })
    #expect(tree.readsByElement[AXKey(element: column)] == nil)
}

@Test func cachedTableRowIndexSkipsNonMatchingRowsCompletelyAndFallsBackWhenRowsChange() {
    let tree = MockAXTree()
    var rows: [AXUIElement] = []
    for i in 1...40 {
        let id = String(format: "ORD-%04d", i)
        let box = tree.add(role: "AXCheckBox", description: "Tick \(id)", value: NSNumber(value: 0), offered: ["press"])
        let txt = tree.add(role: "AXStaticText", value: id)
        let row = tree.add(role: "AXRow", children: [
            tree.add(role: "AXCell", children: [box]),
            tree.add(role: "AXCell", children: [txt])
        ], offered: ["select"])
        rows.append(row)
    }
    let table = tree.add(role: "AXTable", children: rows)
    tree.setAttribute(table, kAXRowsAttribute, rows)

    // Cold find populates tableRows index for all 40 rows.
    let first = Actuator.walk([table], menu: false, origin: nil, find: "ORD-0035", tables: true, io: tree.makeIO())
    #expect(first.elements.contains { $0["description"] as? String == "Tick ORD-0035" })
    let rowIndex = first.tableRows[AXKey(element: table)]
    #expect(rowIndex?.count == 40)

    // Warm find using cachedRowIndex touches ONLY row 37 (0 reads on the other 39 rows!).
    tree.resetCounters()
    let second = Actuator.walk([table], menu: false, origin: nil, find: "ORD-0037", tables: true, io: tree.makeIO(),
                               cachedRowIndex: { CFEqual($0, table) ? rowIndex : nil })
    #expect(second.elements.contains { $0["description"] as? String == "Tick ORD-0037" })
    #expect(tree.readsByElement[AXKey(element: rows[0])] == nil, "non-matching cached rows incur zero AX reads")
    #expect(tree.readsByElement[AXKey(element: rows[36])] != nil, "matching row is read live from AX")
    #expect(second.candidates >= 40)

    // Adding a new row invalidates the index match and falls back to full scan cleanly.
    let extraTxt = tree.add(role: "AXStaticText", value: "ORD-0041")
    let extraRow = tree.add(role: "AXRow", children: [tree.add(role: "AXCell", children: [extraTxt])], offered: ["select"])
    let grown = rows + [extraRow]
    tree.setChildren(table, grown)
    tree.setAttribute(table, kAXRowsAttribute, grown)
    tree.resetCounters()
    let third = Actuator.walk([table], menu: false, origin: nil, find: "ORD-0041", tables: true, io: tree.makeIO(),
                              cachedRowIndex: { CFEqual($0, table) ? rowIndex : nil })
    #expect(third.elements.contains { $0["value"] as? String == "ORD-0041" })
}

@Test func firstRowWaitReadsOneMatchAndSharesOnlyCompleteUnchangedSearches() {
    let tree = MockAXTree(), actuator = Actuator()
    let ids = (1...400).map { tree.add(role: "AXStaticText", value: String(format: "ORD-%04d", $0)) }
    let rows = ids.enumerated().map { index, id in
        let values = [id, tree.add(role: "AXStaticText", value: index == 34 || index == 379 ? "Contoso" : "Northwind"),
                      tree.add(role: "AXStaticText", value: "June")]
        return tree.add(role: "AXRow", children: values.map { tree.add(role: "AXCell", children: [$0]) }, offered: ["select"])
    }
    let table = tree.add(role: "AXTable", children: rows), key = AXKey(element: table)
    tree.setAttribute(table, kAXRowsAttribute, rows)
    var serial: Int? = 1
    func search(_ name: String, first: Bool = false, reuse: Bool = true) -> Actuator.Walk {
        tree.resetCounters()
        let accept: ([JSON]) -> Bool = { !Actuator.locate($0, name: name, role: nil, within: nil).isEmpty }
        return actuator.indexedWalk(pid: 42, reuse: reuse, serial: { _ in serial }) { lookup in
            Actuator.walk([table], menu: false, origin: nil, find: name, tables: true, io: tree.makeIO(),
                          cachedRowIndex: lookup, firstRowMatching: first ? accept : nil)
        }
    }
    func reads() -> Int { tree.readsByElement.values.reduce(0) { $0 + $1.count } }
    let query = "Contoso | June"
    let first = search(query, first: true)
    let firstReads = reads()
    #expect(first.truncated == "match")
    #expect(first.elements.contains { $0["value"] as? String == "ORD-0035" })
    #expect(tree.readsByElement[AXKey(element: rows[35])] == nil)
    #expect(actuator.tableRowIndex[key] == nil)
    let all = search(query)
    let fullReads = reads()
    #expect(all.truncated == nil)
    #expect(Actuator.locate(all.elements, name: query, role: nil, within: nil).count == 2)
    #expect(actuator.tableRowIndex[key]?.rows.count == 400)
    let warm = search(query, first: true)
    let warmReads = reads()
    #expect(warm.elements.contains { $0["value"] as? String == "ORD-0035" })
    #expect(tree.readsByElement[AXKey(element: rows[33])] == nil)
    #expect(tree.readsByElement[AXKey(element: rows[34])] != nil)
    #expect(warmReads < firstReads && firstReads * 10 < fullReads)
    print("AX query counts on 400 rows: full \(fullReads), cold present \(firstReads), warm present \(warmReads)")
    tree.setAttribute(ids[7], kAXValueAttribute, "new order")
    // Even when an app sends nothing a later poll performs a fresh walk.
    #expect(!search("new order", first: true, reuse: false).elements.isEmpty)
    serial = 2
    #expect(!search("new order", first: true).elements.isEmpty)
    tree.setAttribute(ids[7], kAXValueAttribute, "no observer")
    serial = nil
    #expect(!search("no observer", first: true).elements.isEmpty)
    serial = 3
    _ = search("absent")
    #expect(actuator.tableRowIndex[key]?.contentSerial == 3)
    actuator.forgetAbilities(pid: 42)
    #expect(actuator.tableRowIndex[key] == nil)
    _ = actuator.indexedWalk(pid: 42, serial: { _ in serial }) { _ in
        serial = 4
        return all
    }
    #expect(actuator.tableRowIndex[key] == nil)
}
