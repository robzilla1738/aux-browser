import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Testing
@testable import AuxComputerUse

// MARK: - Reads

@Test func theChangeLogSaysWhichElementsANotificationNamedSinceASerial() {
    var log = ChangeLog()
    let a = AXKey(element: AXUIElementCreateApplication(31001)), b = AXKey(element: AXUIElementCreateApplication(31002))
    log.record(a, at: 1)
    log.record(b, at: 2)
    log.record(a, at: 3)
    #expect(log.since(0) == [a, b])
    #expect(log.since(2) == [a])
    #expect(log.since(3) == [])
    for serial in 4...(ChangeLog.kept * 2) { log.record(b, at: serial) }
    #expect(log.since(0) == nil, "what the log let go may have changed")
    #expect(log.since(ChangeLog.kept * 2 - 1) == [b])
}

@Test func lastingIdsStayWithTheirElement() {
    var ids = ElementIds()
    let first = AXUIElementCreateApplication(32001), second = AXUIElementCreateApplication(32002)
    let one = ids.id(for: first, pid: 1, role: "AXButton")
    #expect(one == "u1" && ids.id(for: second, pid: 1, role: "AXTextField") == "u2")
    #expect(ids.id(for: AXUIElementCreateApplication(32001), pid: 1, role: "AXButton") == one, "the same element, read again, keeps its id")
    #expect(ids.element(one)?.role == "AXButton" && ids.element("u9") == nil)
}

@Test func aLongValueCanComeAsItsHashLengthAndStart() {
    let long = String(repeating: "abc", count: 100)
    let entries: [JSON] = [["ref": "e1", "value": long], ["ref": "e2", "value": "short"]]
    #expect((Actuator.shapeValues(entries, mode: nil, inline: nil)[0]["value"] as? String) == long, "whole by default")
    let shaped = Actuator.shapeValues(entries, mode: "hash", inline: 10)
    #expect(shaped[0]["value"] as? String == "abcabcabca" && shaped[0]["valueLength"] as? Int == 300 && shaped[0]["valueCut"] as? Bool == true)
    #expect(shaped[0]["valueHash"] as? String == Actuator.hash(long) && Actuator.hash(long) != Actuator.hash(long + "d"))
    #expect(shaped[1]["value"] as? String == "short" && shaped[1]["valueHash"] == nil)
    #expect(Actuator.hash("") == "cbf29ce484222325", "FNV-1a 64's offset basis")
}

@Test func aReadSinceAnEarlierOneCarriesOnlyWhatChanged() {
    let old: [JSON] = [["ref": "e1", "id": "u1", "role": "AXButton", "title": "Save"],
                       ["ref": "e2", "id": "u2", "role": "AXTextField", "value": "a"],
                       ["ref": "e3", "id": "u3", "role": "AXButton", "title": "Gone"]]
    let new: [JSON] = [["ref": "e1", "id": "u4", "role": "AXSheet"],
                       ["ref": "e2", "id": "u1", "role": "AXButton", "title": "Save"],
                       ["ref": "e3", "id": "u2", "role": "AXTextField", "value": "ab"]]
    let delta = Actuator.delta(from: old, to: new)
    #expect(delta.changed.compactMap { $0["id"] as? String } == ["u4", "u2"])
    #expect(delta.removed == ["u3"] && delta.unchanged == 1)
    #expect(delta.moved == [["u1", "e2"]], "an unchanged control whose ref moved says its new ref")
}

@Test func aControlIsFoundByWhatAPersonCallsIt() {
    let entries: [JSON] = [
        ["ref": "e1", "role": "AXGroup", "title": "Shipping", "treePath": "0.1"],
        ["ref": "e2", "role": "AXButton", "title": "Save draft", "treePath": "0.1.0"],
        ["ref": "e3", "role": "AXButton", "title": "Save", "treePath": "0.2.0", "offscreen": true],
        ["ref": "e4", "role": "AXButton", "title": "save", "treePath": "0.3.0"],
        ["ref": "e5", "role": "AXTextField", "description": "Save as", "treePath": "0.4"],
    ]
    #expect(Actuator.locate(entries, name: "save", role: nil, within: nil).map { $0["ref"] as! String } == ["e4", "e3", "e2", "e5"],
            "an exact name first, on screen before scrolled away, then the window's order")
    #expect(Actuator.locate(entries, name: "save", role: "button", within: nil).count == 3)
    #expect(Actuator.locate(entries, name: "save", role: "AXTextField", within: nil).map { $0["ref"] as! String } == ["e5"])
    #expect(Actuator.locate(entries, name: "save", role: nil, within: "shipping").map { $0["ref"] as! String } == ["e2"])
    #expect(Actuator.locate(entries, name: "nothing here", role: nil, within: nil).isEmpty)
}

// MARK: - Input

@Test func aTrackpadScrollGoesTheWholeWayInPhases() {
    #expect(PointerInput.scrollPlan(CGPoint(x: 0, y: 120), phased: false).count == 1)
    let plan = PointerInput.scrollPlan(CGPoint(x: 0, y: 120), phased: true)
    #expect(abs(plan.reduce(0) { $0 + $1.delta.y } - 120) < 0.001)
    #expect(plan.first?.phase == 1 && plan.contains { $0.phase == 4 })
    #expect(plan.last?.momentum == 3 && plan.filter { $0.momentum == 1 }.count == 1)
}

@Test func aGesturesStepsAddUpToItsAmount() {
    #expect(abs(PointerInput.gesturePlan(0.5).reduce(0, +) - 0.5) < 0.0001)
    #expect(PointerInput.gesturePlan(90, steps: 6).count == 6)
    #expect(PointerInput.Gesture.directions["left"] == 4)
}

@Test func moreKeysByName() throws {
    #expect(PointerInput.chord("f13") != nil && PointerInput.chord("f20") != nil)
    let shift = try #require(PointerInput.chord("shift"))
    #expect(PointerInput.modifierFlagsByCode[shift.key] == .maskShift)
    #expect(PointerInput.typesNoCharacter.contains(shift.key))
    #expect(PointerInput.chord("kp5") != nil && PointerInput.chord("kpenter") != nil && PointerInput.chord("kp5")?.key != PointerInput.chord("5")?.key)
    #expect(PointerInput.chord("cmd+!")?.flags == [.maskCommand, .maskShift] && PointerInput.chord("cmd+!")?.key == PointerInput.chord("1")?.key,
            "a shifted symbol is its key with shift")
    #expect(PointerInput.chord("playpause").map { $0.key >= PointerInput.mediaBase } == true)
    #expect(PointerInput.chord("cmd+S")?.flags == [.maskCommand], "a letter's case is not shift, as it never was")
    #expect(PointerInput.flags(["cmd", "shift"]) == [.maskCommand, .maskShift] && PointerInput.flags(["hyper"]) == nil)
}

@Test func aPointerCommandSaysItsModifiersButtonHoldAndPhases() throws {
    let options = try Actuator.pointerOptions(["modifiers": ["cmd", "option"], "button": "middle", "holdMs": 1500, "phase": true, "amount": 0.5,
                                               "direction": "left", "dx": 0, "dy": 40], focused: true, global: true)
    #expect(options.flags == [.maskCommand, .maskAlternate] && options.button == .center && options.hold == 1.5)
    #expect(options.phased && options.amount == 0.5 && options.direction == "left" && options.scroll == CGPoint(x: 0, y: 40))
    #expect(options.focused && options.global)
    #expect(throws: HelperError.self) { try Actuator.pointerOptions(["modifiers": ["hyper"]], focused: false, global: false) }
    #expect(PointerInput.protocol5Kinds.isSubset(of: PointerInput.kinds) && PointerInput.kinds.contains("tripleClick"))
}

// MARK: - Pictures

@Test func aVerdictSaysWhetherAndWhereThePictureChanged() {
    let side = Verdict.side
    let before = Verdict.Sample(pixels: [UInt8](repeating: 200, count: side * side), width: side, height: side)
    #expect(Verdict.compare(before, before)["changed"] as? Bool == false)
    var pixels = before.pixels
    for y in 10..<20 { for x in 30..<40 { pixels[y * side + x] = 20 } }
    let after = Verdict.Sample(pixels: pixels, width: side, height: side)
    let verdict = Verdict.compare(before, after)
    #expect(verdict["changed"] as? Bool == true)
    #expect(abs((verdict["changedFraction"] as? Double ?? 0) - 100 / Double(side * side)) < 0.0001)
    let box = verdict["box"] as? [Double] ?? []
    #expect(box.count == 4 && abs(box[0] - 30 / Double(side)) < 0.0001 && abs(box[1] - 10 / Double(side)) < 0.0001)
    #expect(Verdict.compare(before, nil)["unknown"] as? Bool == true)
}

@Test func aVerdictTakesNoPictureWithoutScreenRecording() {
    // A capture without the permission is what makes macOS ask, so a click's verdict never tries one.
    let error = #expect(throws: HelperError.self) { try Verdict.sample(1, pid: getpid(), allowed: false) }
    #expect(error?.code == "screen-recording-required")
}

@Test func aSampleReadsThePictureTopDown() throws {
    // White on top, black below.
    let context = try #require(CGContext(data: nil, width: 64, height: 64, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(),
                                         bitmapInfo: CGImageAlphaInfo.none.rawValue))
    context.setFillColor(gray: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 32, width: 64, height: 32))
    let sample = Verdict.sample(try #require(context.makeImage()))
    #expect(sample.pixels[0] > 200 && sample.pixels[sample.pixels.count - 1] < 50)
}

@Test func textIsFoundByEveryWordOfFind() {
    let targets = [TextTargets.Target(text: "Stamp the canvas", box: .zero, confidence: 1), TextTargets.Target(text: "Clear", box: .zero, confidence: 1)]
    #expect(TextTargets.filter(targets, find: "canvas STAMP").map(\.text) == ["Stamp the canvas"])
    #expect(TextTargets.filter(targets, find: nil).count == 2)
}

@Test func textIsRecognisedWithItsBoxInWindowPoints() throws {
    let width = 600, height = 200
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                         bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 48, nil)
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: "Stamp the canvas", attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1)]))
    // Text near the top of the picture (CoreGraphics counts y from the bottom).
    context.textPosition = CGPoint(x: 40, y: 130)
    CTLineDraw(line, context)
    let found = try TextTargets.recognize(try #require(context.makeImage()), region: CGRect(x: 0, y: 0, width: 300, height: 100))
    let stamp = try #require(found.first { $0.text.lowercased().contains("stamp") })
    #expect(stamp.box.minY < 50 && stamp.box.minX < 40 && stamp.box.maxX > 100, "\(stamp.box)")
}

@Test func aGridAndMarksAreDrawnInOnePass() throws {
    let context = try #require(CGContext(data: nil, width: 200, height: 100, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                         bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 200, height: 100))
    let plain = try #require(context.makeImage())
    let drawn = try WindowCapture.compose(plain, cursor: (CGPoint(x: 50, y: 50), 100), marks: [CaptureMarks.Mark(label: "t1", box: CGRect(x: 10, y: 10, width: 20, height: 10))],
                                          grid: 25, shown: CGRect(x: 0, y: 0, width: 100, height: 50))
    #expect(drawn.width == 200 && drawn.height == 100)
    let unchanged = try WindowCapture.compose(plain, cursor: nil, marks: [], grid: nil, shown: CGRect(x: 0, y: 0, width: 100, height: 50))
    #expect(unchanged === plain, "nothing to draw is no redraw")
    func samples(_ image: CGImage) -> [UInt8] { Verdict.sample(image).pixels }
    #expect(samples(drawn) != samples(plain))
}

@Test func aBatchDistinguishesAnAppliedStepFromAValidReplyWithAnUnmetEffect() {
    #expect(Actuator.batchStepSucceeded(["performed": true, "valueMatches": true]))
    #expect(Actuator.batchStepSucceeded(["performed": true, "stateMatches": true]))
    #expect(Actuator.batchStepSucceeded(["performed": true]), "an unreadable secure value is not a known mismatch")
    #expect(!Actuator.batchStepSucceeded(["performed": true, "valueMatches": false]))
    #expect(!Actuator.batchStepSucceeded(["performed": true, "stateMatches": false]), "AX accepted the action but the requested state was not reached")
    #expect(!Actuator.batchStepSucceeded(["performed": false]))
    #expect(!Actuator.batchStepSucceeded(["met": false]))
}

@Test func ocrTargetsStayZeroCostOnMoveAndRematchOrFailClosedOnLayoutChange() {
    let deleteA = TextTargets.Target(text: "Delete", box: CGRect(x: 300, y: 40, width: 60, height: 24), confidence: 0.99)
    let deleteB = TextTargets.Target(text: "Delete", box: CGRect(x: 300, y: 120, width: 60, height: 24), confidence: 0.99)
    let rowA = TextTargets.Target(text: "Invoice A", box: CGRect(x: 40, y: 40, width: 100, height: 24), confidence: 0.99)
    let rowB = TextTargets.Target(text: "Invoice B", box: CGRect(x: 40, y: 120, width: 100, height: 24), confidence: 0.99)
    let submit = TextTargets.Target(text: "Submit", box: CGRect(x: 100, y: 200, width: 80, height: 28), confidence: 0.99)
    let all = [rowA, deleteA, rowB, deleteB, submit]
    let found = TextTargets.Found(
        pid: 42, windowId: 7, generation: 1,
        windowSize: CGSize(width: 500, height: 300), scale: 2.0,
        region: CGRect(x: 0, y: 0, width: 500, height: 300),
        explicitRegion: false, accurate: false, find: nil,
        contentSerial: 10, mutation: 3,
        targets: ["t1": rowA, "t2": deleteA, "t3": rowB, "t4": deleteB, "t5": submit],
        all: all
    )

    // 1. Pure window move (translation): same size, scale, pid, windowId, serial, mutation -> zero-cost, NO refresh.
    #expect(!TextTargets.needsRefresh(found: found, pid: 42, windowId: 7, windowSize: CGSize(width: 500, height: 300), scale: 2.0, contentSerial: 10, mutation: 3))
    // 2. Resize, display-scale change, repeated windowId (new pid), contentSerial or mutation change -> MUST refresh.
    #expect(TextTargets.needsRefresh(found: found, pid: 42, windowId: 7, windowSize: CGSize(width: 620, height: 300), scale: 2.0, contentSerial: 10, mutation: 3))
    #expect(TextTargets.needsRefresh(found: found, pid: 42, windowId: 7, windowSize: CGSize(width: 500, height: 300), scale: 1.0, contentSerial: 10, mutation: 3))
    #expect(TextTargets.needsRefresh(found: found, pid: 99, windowId: 7, windowSize: CGSize(width: 500, height: 300), scale: 2.0, contentSerial: 10, mutation: 3))
    #expect(TextTargets.needsRefresh(found: found, pid: 42, windowId: 7, windowSize: CGSize(width: 500, height: 300), scale: 2.0, contentSerial: 11, mutation: 3))
    #expect(TextTargets.needsRefresh(found: found, pid: 42, windowId: 7, windowSize: CGSize(width: 500, height: 300), scale: 2.0, contentSerial: 10, mutation: 4))

    // 3. Reflow / another button now under old center of "Submit": rematch finds moved "Submit", never clicks "Cancel" at old box.
    let cancelAtOldSubmit = TextTargets.Target(text: "Cancel", box: submit.box, confidence: 0.99)
    let movedSubmit = TextTargets.Target(text: "Submit", box: CGRect(x: 240, y: 260, width: 80, height: 28), confidence: 0.99)
    if case .matched(let relocated) = TextTargets.rematch(original: submit, in: [cancelAtOldSubmit, movedSubmit], oldSize: found.windowSize, newSize: CGSize(width: 620, height: 360), oldAll: all) {
        #expect(relocated.box == movedSubmit.box)
    } else {
        Issue.record("Expected unique rematch for moved Submit button")
    }

    // 4. Duplicate labels ("Delete") disambiguated by surrounding row context after scroll/reflow.
    let scrolledRowB = TextTargets.Target(text: "Invoice B", box: CGRect(x: 40, y: 60, width: 100, height: 24), confidence: 0.99)
    let scrolledDeleteB = TextTargets.Target(text: "Delete", box: CGRect(x: 420, y: 60, width: 60, height: 24), confidence: 0.99)
    let scrolledRowA = TextTargets.Target(text: "Invoice A", box: CGRect(x: 40, y: 180, width: 100, height: 24), confidence: 0.99)
    let scrolledDeleteA = TextTargets.Target(text: "Delete", box: CGRect(x: 420, y: 180, width: 60, height: 24), confidence: 0.99)
    if case .matched(let relocatedB) = TextTargets.rematch(original: deleteB, in: [scrolledRowB, scrolledDeleteB, scrolledRowA, scrolledDeleteA], oldSize: found.windowSize, newSize: CGSize(width: 620, height: 300), oldAll: all) {
        #expect(relocatedB.box == scrolledDeleteB.box, "must pick Invoice B's Delete, not Invoice A's")
    } else {
        Issue.record("Expected neighbor context to disambiguate duplicate Delete buttons")
    }

    var next = 5
    let refreshed = TextTargets.refreshedNames(previous: found.targets, shown: [cancelAtOldSubmit, movedSubmit, rowA],
                                               requested: "t5", resolution: .matched(movedSubmit), next: &next)
    #expect(refreshed.map(\.name) == ["t6", "t5", "t1"])
    if case .matched = TextTargets.rematch(original: deleteB, in: [rowA, deleteA], oldSize: found.windowSize,
                                          newSize: found.windowSize, oldAll: all) {
        Issue.record("The sole remaining Delete belongs to a different invoice")
    }

    // 5. Genuinely ambiguous duplicates (no distinguishing neighbor context) return .ambiguous with alternatives.
    let dup1 = TextTargets.Target(text: "Delete", box: CGRect(x: 100, y: 40, width: 60, height: 24), confidence: 0.99)
    let dup2 = TextTargets.Target(text: "Delete", box: CGRect(x: 100, y: 120, width: 60, height: 24), confidence: 0.99)
    if case .ambiguous(let alts) = TextTargets.rematch(original: dup1, in: [dup1, dup2], oldSize: found.windowSize, newSize: CGSize(width: 620, height: 300), oldAll: [dup1, dup2]) {
        #expect(alts.count == 2)
    } else {
        Issue.record("Expected .ambiguous for identical context duplicates")
    }

    // 6. Missing label returns .missing (never clicks whatever now sits at old center).
    if case .missing = TextTargets.rematch(original: submit, in: [cancelAtOldSubmit], oldSize: found.windowSize, newSize: found.windowSize, oldAll: all) {
        // pass
    } else {
        Issue.record("Expected .missing when original text disappeared")
    }
}

@Test func shapeValuesUsesUTF16LengthAndNeverSplitsSurrogatePairs() {
    // 700 emoji = 700 Swift Characters, 1400 UTF-16 code units (> 1200 inline budget).
    let emojis = String(repeating: "😀", count: 700)
    let shaped = Actuator.shapeValues([["ref": "e1", "value": emojis]], mode: "hash", inline: 1200)
    #expect(shaped[0]["valueCut"] as? Bool == true, "must cut when UTF-16 length exceeds inline even if grapheme count is <= inline")
    #expect(shaped[0]["valueLength"] as? Int == 1400)
    #expect(shaped[0]["valueHash"] as? String == Actuator.hash(emojis))
    #expect((shaped[0]["value"] as? String)?.utf16.count ?? 0 <= 1200)

    // Surrogate boundary: 9 ASCII + 1 emoji (2 UTF-16 units) + tail with inline = 10 must not split the surrogate pair or exceed 10 UTF-16 units.
    let boundary = String(repeating: "a", count: 9) + "😀" + String(repeating: "z", count: 10)
    let cut = Actuator.shapeValues([["ref": "e2", "value": boundary]], mode: "hash", inline: 10)
    #expect(cut[0]["valueCut"] as? Bool == true)
    #expect(cut[0]["value"] as? String == "aaaaaaaaa")
    #expect(cut[0]["valueLength"] as? Int == 21)

    // Identical 5000-char prefix, different ending -> distinct hashes.
    let base = String(repeating: "x", count: 4999)
    let a = base + "A", b = base + "B"
    let shapedA = Actuator.shapeValues([["ref": "e3", "value": a]], mode: "hash", inline: 1200)[0]
    let shapedB = Actuator.shapeValues([["ref": "e3", "value": b]], mode: "hash", inline: 1200)[0]
    #expect(shapedA["value"] as? String == shapedB["value"] as? String)
    #expect(shapedA["valueLength"] as? Int == 5000 && shapedB["valueLength"] as? Int == 5000)
    #expect(shapedA["valueHash"] as? String != shapedB["valueHash"] as? String)
}

@Test func rowMatchesAreScopedAndNeverJoinAdjacentRows() {
    let entries: [JSON] = [
        ["treePath": "0", "role": "AXTable", "title": "Orders"],
        ["treePath": "0.0", "role": "AXRow", "ref": "e1"],
        ["treePath": "0.0.0", "role": "AXCell", "value": "June"],
        ["treePath": "0.0.1", "role": "AXCell", "value": "Contoso"],
        ["treePath": "0.1", "role": "AXRow", "ref": "e2"],
        ["treePath": "0.1.0", "role": "AXCell", "value": "July"],
        ["treePath": "0.1.1", "role": "AXCell", "value": "Contoso"]
    ]
    #expect(Actuator.locate(entries, name: "Contoso | June", role: "row", within: "Orders").first?["ref"] as? String == "e1")
    #expect(Actuator.locate(entries, name: "June July", role: nil, within: nil).isEmpty)
    #expect(Actuator.locate(entries, name: "Contoso July", role: nil, within: "Other").isEmpty)
}

@Test func actionEvidenceRequiresDirectConfirmation() {
    #expect(Actuator.evidence(["performed": true])["evidenceStatus"] as? String == "dispatched-unverified")
    #expect(Actuator.evidence(["performed": false])["evidenceStatus"] as? String == "not-dispatched")
    #expect(Actuator.evidence(["performed": true, "stateMatches": false])["evidenceStatus"] as? String == "contradicted")
    #expect(Actuator.evidence(["performed": true, "valueMatches": true])["evidenceStatus"] as? String == "verified")
}

@Test func keyboardRefusalsPreserveTheReasonAndMarkOnlyEventsAlreadyPosted() throws {
    for posted in [0, 2, 6] {
        do {
            try PointerInput.checkKeyboard({
                throw HelperError(code: "credential-field", message: "protected", reason: "focus changed")
            }, events: posted)
            Issue.record("A failed focus check must interrupt dispatch")
        } catch let error as HelperError {
            #expect(error.json["code"] as? String == "credential-field")
            #expect(error.json["reason"] as? String == "focus changed")
            #expect(error.json["events"] as? Int == (posted == 0 ? nil : posted))
        }
    }
    // Return in a multiline packet checks both the preceding text and the held key.
    do {
        try PointerInput.checkKeyboard({
            try PointerInput.checkKeyboard({ throw HelperError.failed("interrupted") }, events: 4)
        }, events: 2)
        Issue.record("A nested check must preserve the interrupted packet")
    } catch let error as HelperError {
        #expect(error.events == 6)
    }
}

@Test func scopedElementOwnersReleaseOnlyTheirOwnReferences() {
    var ids = ElementIds()
    let shared = AXUIElementCreateApplication(32001)
    let one = ids.id(for: shared, pid: 1, role: "AXButton", session: "A", window: 41)
    let two = ids.id(for: shared, pid: 1, role: "AXButton", session: "B", window: 41)
    #expect(one == two)
    #expect(ids.element(one, session: "A", window: 42) == nil)
    ids.release(session: "B")
    #expect(ids.element(two, session: "B", window: 41) == nil)
    #expect(ids.element(one, session: "A", window: 41) != nil)
    ids.release(session: "A")
    #expect(ids.id(for: shared, pid: 1, role: "AXButton", session: "A", window: 41) != one)
}

@Test func probeWindowStateAndTransitionRecoverFromTransientEmptyRestoreAndAvoidFalseClosed() {
    let staleHandle = AXUIElementCreateApplication(32010)
    let liveHandle = AXUIElementCreateApplication(32011)
    // Transient empty batch read mid-unminimize falls back to single attributes + live window handle, never closed:true.
    let probe = Actuator.probeWindowState(
        initial: staleHandle,
        resolve: { liveHandle },
        batchRead: { _, _ in [:] },
        singleAttr: { el, attr in
            guard CFEqual(el, liveHandle) else { return nil }
            if attr == kAXRoleAttribute { return "AXWindow" }
            if attr == kAXMinimizedAttribute { return false }
            return nil
        },
        hasWindowBounds: { true }
    )
    #expect(probe.exists == true && probe.role == "AXWindow" && probe.minimized == false)

    // Genuinely closed window (nil role, nil live window, nil CGWindow bounds) sets exists == false.
    let gone = Actuator.probeWindowState(
        initial: staleHandle,
        resolve: { nil },
        batchRead: { _, _ in [:] },
        singleAttr: { _, _ in nil },
        hasWindowBounds: { false }
    )
    #expect(gone.exists == false && gone.role == nil)

    // waitWindowTransition retries restore once at 150ms when macOS swallows deminiaturize mid-genie-animation.
    var clock: TimeInterval = 0
    var retries = 0
    let settled = Actuator.waitWindowTransition(
        op: "restore",
        limit: 1.0,
        retryAfter: 0.15,
        step: 0.05,
        now: { clock },
        sleep: { clock += $0 },
        probe: {
            if retries == 0 {
                return Actuator.WindowProbe(role: "AXWindow", bounds: nil, minimized: true, fullscreen: false, exists: true)
            }
            return Actuator.WindowProbe(role: "AXWindow", bounds: CGRect(x: 10, y: 20, width: 800, height: 600), minimized: false, fullscreen: false, exists: true)
        },
        retry: { retries += 1 }
    )
    #expect(retries == 1)
    #expect(settled.exists == true && settled.minimized == false && settled.bounds?.width == 800)

    // Non-miniaturizable windows (disabled/absent AXMinimizeButton + zero AX activity) skip transition wait immediately,
    // while miniaturizable windows, active custom windows, and restore (#55) still wait for the state to reflect.
    let unminimized = Actuator.WindowProbe(role: "AXWindow", bounds: CGRect(x: 0, y: 0, width: 520, height: 460), minimized: false, fullscreen: false, exists: true)
    let minimized = Actuator.WindowProbe(role: "AXWindow", bounds: nil, minimized: true, fullscreen: false, exists: true)
    #expect(!Actuator.shouldWaitWindowTransition(op: "minimize", buttonEnabled: false, current: unminimized, activity: 0))
    #expect(Actuator.shouldWaitWindowTransition(op: "minimize", buttonEnabled: true, current: unminimized, activity: 0))
    #expect(Actuator.shouldWaitWindowTransition(op: "minimize", buttonEnabled: false, current: unminimized, activity: 1))
    #expect(!Actuator.shouldWaitWindowTransition(op: "minimize", buttonEnabled: true, current: minimized, activity: 1))
    #expect(Actuator.shouldWaitWindowTransition(op: "restore", buttonEnabled: nil, current: minimized, activity: 0))
    #expect(!Actuator.shouldWaitWindowTransition(op: "restore", buttonEnabled: nil, current: unminimized, activity: 0))
}

@Test func perElementNoiseIsolationOnlyFlagsChatteringCaretAndKeepsQuietControls() {
    let history: [String: [TimeInterval]] = [
        "blinkingCaret": [10.0, 10.2, 10.4, 10.6],
        "submitButton": [10.5],
        "stalePulse": [8.0, 8.2, 8.4, 8.6],
    ]
    let noisy = Settle.noisyElements(history: history, now: 10.7)
    #expect(noisy.contains("blinkingCaret"))
    #expect(!noisy.contains("submitButton"))
    #expect(!noisy.contains("stalePulse"), "events older than noiseWindow expire")
}

@Test func typeSegmentsHandlesTabsAndNewlinesWhileGroupingPlainText() {
    let segments = PointerInput.typeSegments("col1\tcol2\r\nrow2\t🚀\nend")
    #expect(segments == [
        .text("col1"),
        .special(CGKeyCode(48)), // kVK_Tab
        .text("col2"),
        .special(CGKeyCode(36)), // kVK_Return
        .text("row2"),
        .special(CGKeyCode(48)), // kVK_Tab
        .text("🚀"),
        .special(CGKeyCode(36)), // kVK_Return
        .text("end"),
    ])
}

@Test func axActionsTextRolesFixedValueRolesAndNestedScrollAreas() {
    #expect(AXActions.isTextRole("AXContentEditable"))
    #expect(AXActions.isTextRole("AXGroup", subrole: "AXContentEditable"))
    #expect(AXActions.isTextRole("AXTextField"))
    #expect(!AXActions.isTextRole("AXButton"))

    // Nested inner + outer AXScrollArea: both bars are adjusted when target sits outside both viewports.
    let target = AXUIElementCreateApplication(32020)
    let innerArea = AXUIElementCreateApplication(32021)
    let outerArea = AXUIElementCreateApplication(32022)
    let innerContent = AXUIElementCreateApplication(32023)
    let outerContent = AXUIElementCreateApplication(32024)
    var adjustedAreas: [pid_t] = []
    var targetY: CGFloat = 1500
    let status = AXActions.scrollIntoView(
        target,
        parentOf: { el in
            if CFEqual(el, target) { return innerArea }
            if CFEqual(el, innerArea) { return outerArea }
            return nil
        },
        roleOf: { el in
            (CFEqual(el, innerArea) || CFEqual(el, outerArea)) ? "AXScrollArea" : "AXGroup"
        },
        frameOf: { el in
            if CFEqual(el, target) { return CGRect(x: 10, y: targetY, width: 100, height: 30) }
            if CFEqual(el, innerArea) { return CGRect(x: 0, y: 800, width: 300, height: 200) }
            if CFEqual(el, innerContent) { return CGRect(x: 0, y: 800, width: 300, height: 1000) }
            if CFEqual(el, outerArea) { return CGRect(x: 0, y: 0, width: 400, height: 400) }
            if CFEqual(el, outerContent) { return CGRect(x: 0, y: 0, width: 400, height: 1800) }
            return nil
        },
        contentsOf: { el in
            if CFEqual(el, innerArea) { return [innerContent] }
            if CFEqual(el, outerArea) { return [outerContent] }
            return []
        },
        setBar: { area, vertical, _ in
            if vertical {
                var p: pid_t = 0
                AXUIElementGetPid(area, &p)
                adjustedAreas.append(p)
                if p == 32021 { targetY = 900 }
                if p == 32022 { targetY = 150 }
            }
            return .success
        }
    )
    #expect(status == .success)
    #expect(adjustedAreas == [32021, 32022], "both inner and outer scroll areas adjust in order")
}

@Test func retinaGridLabelsMatchFrameIdPixelsAndSpatialLayoutHandlesTwoThousandMarks() throws {
    // 2x Retina: 800x600 window rendered at 1600x1200 pixels. Grid labels must be exact picture pixels.
    let bounds = CGRect(x: 0, y: 0, width: 800, height: 600)
    let pixels = CGSize(width: 1600, height: 1200)
    let (xs, ys) = CaptureMarks.gridLines(every: 100, pixels: pixels)
    #expect(xs.first == 0 && xs.last == 1600 && xs.count == 17)
    #expect(ys.first == 0 && ys.last == 1200 && ys.count == 13)
    // Clicking the grid line labeled 800, 600 via frameId lands at exact window center (400, 300).
    let frame = CapturedFrame(id: "retina", windowBounds: bounds, region: bounds, pixels: pixels)
    let landed = try frame.windowPoints([CGPoint(x: 800, y: 600)], in: bounds)
    #expect(landed == [CGPoint(x: 400, y: 300)])

    // Spatial-bucket tag layout handles 2,000 marks cleanly without O(N^2) stall.
    let marks: [CaptureMarks.Mark] = (0..<2000).map { i in
        let x = CGFloat((i % 40) * 40)
        let y = CGFloat((i / 40) * 24)
        return CaptureMarks.Mark(label: "e\(i)", box: CGRect(x: x, y: y, width: 32, height: 18))
    }
    let start = ProcessInfo.processInfo.systemUptime
    let placed = CaptureMarks.layout(marks, region: CGRect(x: 0, y: 0, width: 1600, height: 1200), pixels: pixels) { _ in CGSize(width: 24, height: 14) }
    let elapsed = ProcessInfo.processInfo.systemUptime - start
    #expect(placed.count == 2000)
    #expect(elapsed < 1.0, "spatial bucket layout completes in milliseconds, took \(elapsed)s")
}
