import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Testing
@testable import AuxComputerUse

// MARK: - Protocol version

@Test func theOwnerNamesTheActuationProtocolAndAnOlderOwnerGetsTwo() {
    #expect(ActuatorAppDelegate.version(for: "4") == 4)
    #expect(ActuatorAppDelegate.version(for: "3") == 3)
    #expect(ActuatorAppDelegate.version(for: nil) == 2)
    #expect(ActuatorAppDelegate.version(for: "5") == 5)
    #expect(ActuatorAppDelegate.version(for: "6") == 6)
    #expect(ActuatorAppDelegate.version(for: "7") == 2, "a version this helper does not know is not claimed")
    #expect(ActuatorAppDelegate.version(for: "") == 2)
}

@Test func releasingAnObserverScopeLeavesPidsSharedWithAnotherScope() {
    var owners = ObserverScopes()
    owners.retain(pid: 10, scope: "first")
    owners.retain(pid: 10, scope: "second")
    owners.retain(pid: 20, scope: "first")
    owners.retain(pid: 30, scope: "")
    #expect(owners.release(scope: "first") == [20])
    #expect(owners.release(scope: "first").isEmpty)
    #expect(owners.release(scope: "second") == [10])
    #expect(owners.release(scope: "") == [30])
}

@Test func releasingWorkingSessionsReturnsTheMenuToItsMostRecentRemainingOwner() {
    var sessions = WorkingSessions()
    sessions.show(.init(scope: "", app: "Legacy", requestId: "act-1"))
    sessions.show(.init(scope: "first", app: "Notes", requestId: "act-2"))
    sessions.show(.init(scope: "second", app: "Preview", requestId: "act-3"))
    sessions.show(.init(scope: "first", app: "Notes", requestId: "act-4"))
    #expect(sessions.displayed?.requestId == "act-4")
    sessions.release(scope: "first")
    #expect(sessions.displayed?.requestId == "act-3")
    sessions.release(scope: "second")
    #expect(sessions.displayed?.requestId == "act-1")
    sessions.clear()
    #expect(sessions.displayed == nil)
}

// MARK: - Visible-only reads

@Test func aControlIsOutOfViewOnlyWhenNoPartOfItMeetsWhatItsScrollAreaShows() {
    let clip = CGRect(x: 100, y: 100, width: 400, height: 300)
    #expect(!VisibleWalk.isOutside(CGRect(x: 120, y: 120, width: 50, height: 20), clip: clip))
    #expect(!VisibleWalk.isOutside(CGRect(x: 90, y: 390, width: 50, height: 20), clip: clip), "a row half scrolled in still shows")
    #expect(VisibleWalk.isOutside(CGRect(x: 120, y: 400, width: 50, height: 20), clip: clip), "one that only touches the edge shows nothing")
    #expect(VisibleWalk.isOutside(CGRect(x: 120, y: 900, width: 50, height: 20), clip: clip))
    #expect(!VisibleWalk.isOutside(CGRect(x: 120, y: 900, width: 50, height: 20), clip: nil), "nothing is clipped outside a scroll area: a sheet can reach past its window")
    #expect(!VisibleWalk.isOutside(nil, clip: clip), "a control with no place is kept")
    #expect(!VisibleWalk.isOutside(CGRect(x: 120, y: 900, width: 0, height: 0), clip: clip), "and so is one with no size")
}

@Test func onlyScrollAndWebAreasClipAndNestedOnesClipToTheirSharedPart() {
    let outer = CGRect(x: 0, y: 0, width: 400, height: 300), inner = CGRect(x: 300, y: 200, width: 400, height: 300)
    #expect(VisibleWalk.childClip(role: "AXGroup", frame: inner, clip: nil) == nil)
    #expect(VisibleWalk.childClip(role: "AXGroup", frame: inner, clip: outer) == outer)
    #expect(VisibleWalk.childClip(role: "AXScrollArea", frame: outer, clip: nil) == outer)
    #expect(VisibleWalk.childClip(role: "AXWebArea", frame: inner, clip: outer) == CGRect(x: 300, y: 200, width: 100, height: 100))
    #expect(VisibleWalk.childClip(role: "AXScrollArea", frame: CGRect(x: 0, y: 0, width: 0, height: 0), clip: outer) == outer, "an area with no size clips nothing")
    // A scroll area that is itself scrolled out of view shows none of its content.
    let hidden = VisibleWalk.childClip(role: "AXScrollArea", frame: CGRect(x: 0, y: 900, width: 100, height: 100), clip: outer)
    #expect(VisibleWalk.isOutside(CGRect(x: 10, y: 910, width: 20, height: 20), clip: hidden))
}

@Test func aSkippedElementCountsUnlessItIsABareEmptyContainer() {
    #expect(VisibleWalk.counts(role: "AXButton", labelled: false, hasChildren: false), "an unlabelled button is still a control")
    #expect(VisibleWalk.counts(role: "AXGroup", labelled: false, hasChildren: true))
    #expect(VisibleWalk.counts(role: "AXGroup", labelled: true, hasChildren: false))
    #expect(!VisibleWalk.counts(role: "AXGroup", labelled: false, hasChildren: false))
    #expect(VisibleWalk.budget == 200 && VisibleWalk.manyChildren == 60)
}

@Test func aLongTableIsWalkedByItsVisibleRowsAndKeepsEverythingThatIsNotARow() {
    // Children 0...9 are rows, 10 and 11 a column and a header; rows 3...5 show.
    let children = Array(0...11), rows = Array(0...9)
    let shown = VisibleWalk.rows(children: children, rows: rows, visible: [3, 4, 5])
    #expect(shown?.keep == [false, false, false, true, true, true, false, false, false, false, true, true])
    #expect(shown?.hidden == 7)
    #expect(VisibleWalk.rows(children: children, rows: rows, visible: nil) == nil, "no visible rows from the app: the frame rule decides")
    #expect(VisibleWalk.rows(children: children, rows: rows, visible: []) == nil)
    #expect(VisibleWalk.rows(children: children, rows: nil, visible: [3]) == nil)
}

@Test func aLongListIsWalkedByItsVisibleChildren() {
    let shown = VisibleWalk.list(children: Array(0...5), visible: [2, 3])
    #expect(shown?.keep == [false, false, true, true, false, false] && shown?.hidden == 4)
    #expect(VisibleWalk.list(children: Array(0...5), visible: nil) == nil)
    #expect(VisibleWalk.list(children: Array(0...5), visible: [40, 41]) == nil, "a visible set that names none of these children is not this list's")
}

@Test func aRememberedAbilityStandsOnlyForTheSameRoleSubroleAndEnabledState() {
    let known = Ability(role: "AXTextField", subrole: nil, enabled: true, offered: ["setValue", "replaceText", "focus"])
    #expect(known.stands(role: "AXTextField", subrole: nil, enabled: true))
    #expect(!known.stands(role: "AXTextField", subrole: nil, enabled: false), "a field that was disabled since may no longer be set")
    #expect(!known.stands(role: "AXTextField", subrole: "AXSecureTextField", enabled: true))
    #expect(!known.stands(role: "AXStaticText", subrole: nil, enabled: true))
}

@Test func anAccessibilityElementIsItsOwnKeyAcrossWalks() {
    let first = AXKey(element: AXUIElementCreateApplication(12001)), again = AXKey(element: AXUIElementCreateApplication(12001))
    let other = AXKey(element: AXUIElementCreateApplication(12002))
    #expect(first == again && first.hashValue == again.hashValue)
    #expect(first != other)
    #expect([first: "kept"][again] == "kept")
}

@Test func oneProcessWindowsAreListedWithoutAskingAnyOtherApp() {
    #expect(Windows.list(pid: 1).isEmpty, "launchd has no windows")
}

// MARK: - Settling

/// A clock the wait advances by sleeping, with notifications at set times.
private final class Timeline {
    var time: TimeInterval = 100
    let arrivals: [TimeInterval]
    init(_ arrivals: [TimeInterval]) { self.arrivals = arrivals.map { 100 + $0 } }
    func outcome(first: TimeInterval) -> (Settle.Outcome, waited: TimeInterval) {
        let outcome = Settle.wait(first: first, now: { self.time }, activity: {
            let come = self.arrivals.filter { $0 <= self.time }
            return (come.count, come.last ?? 0)
        }, sleep: { self.time += $0 })
        return (outcome, time - 100)
    }
}

@Test func anAppThatSaysNothingIsGivenTheFirstWaitAndNoMore() {
    let (outcome, waited) = Timeline([]).outcome(first: 0.08)
    #expect(outcome == Settle.Outcome(activity: 0, settled: true))
    #expect(waited >= 0.08 && waited < 0.09)
}

@Test func anAppThatChangedIsWaitedForUntilItHasBeenQuietForTwentyFiveMilliseconds() {
    // Two notifications at 10 and 30 ms after the action: settles 25 ms after the last one (55 ms).
    let (burst, burstWaited) = Timeline([0.01, 0.03]).outcome(first: 0.08)
    #expect(burst == Settle.Outcome(activity: 2, settled: true))
    #expect(burstWaited >= 0.055 && burstWaited < 0.065, "25 ms after the last of them")
    // A sheet still animating in at 20 ms cadence keeps the wait going past the first notifications.
    let (sheet, sheetWaited) = Timeline([0.01, 0.03, 0.05, 0.07, 0.09]).outcome(first: 0.08)
    #expect(sheet == Settle.Outcome(activity: 5, settled: true))
    #expect(sheetWaited >= 0.115 && sheetWaited < 0.125)
}

@Test func aLateFirstNotificationInsideTheFirstWaitStillCounts() {
    let (outcome, waited) = Timeline([0.14]).outcome(first: 0.15)
    #expect(outcome == Settle.Outcome(activity: 1, settled: true))
    #expect(waited >= 0.165 && waited < 0.175)
}

@Test func anAppThatNeverGoesQuietIsReadAtTheLimitAndSaidNotToHaveSettled() {
    let (outcome, waited) = Timeline(stride(from: 0.0, to: 2.0, by: 0.02).map { $0 }).outcome(first: 0.08)
    #expect(outcome.settled == false && outcome.activity > 30)
    #expect(waited >= Settle.limit && waited < Settle.limit + 0.01)
}

@Test func theSettleTimesAreTheContractsAndNotificationsLeaveOutAPureMove() {
    #expect(Settle.quiet == 0.025 && Settle.limit == 0.8 && Settle.leastFirst == 0.015)
    #expect(!ChangeWatch.notifications.contains(kAXMovedNotification), "the user may drag the window while Aux works")
    #expect(ChangeWatch.notifications.contains(kAXValueChangedNotification) && ChangeWatch.notifications.contains(kAXSheetCreatedNotification))
    #expect(ChangeWatch.shared.mark(pid: 12001) == nil, "a process that is not listened to keeps the fixed wait")
}

// MARK: - Pace

@Test func anActionRightAfterAnotherInTheSameWindowIsQuickAndOnlyThen() {
    #expect(CursorMotion.isBackToBack(lastEnd: 10, lastWindow: 7, window: 7, now: 10.05))
    #expect(CursorMotion.isBackToBack(lastEnd: 10, lastWindow: 7, window: 7, now: 10.39))
    #expect(!CursorMotion.isBackToBack(lastEnd: 10, lastWindow: 7, window: 7, now: 10.41), "a model's turn lies between: the usual glide")
    #expect(!CursorMotion.isBackToBack(lastEnd: 10, lastWindow: 7, window: 8, now: 10.05), "another window")
    #expect(!CursorMotion.isBackToBack(lastEnd: nil, lastWindow: nil, window: 7, now: 10.05), "the first action")
}

@Test func aQuickGlideIsAThirdOfTheUsualAndNeverAJump() {
    #expect(abs(CursorMotion.quick(0.6) - 0.2) < 1e-9)
    #expect(CursorMotion.quick(0.12) == 0.06, "never under 60 ms")
    #expect(CursorMotion.quick(0) == 0, "a point already reached needs no glide")
    #expect(CursorMotion.pressPause(quick: true) == 0.05 && CursorMotion.pressPause(quick: false) == 0.12)
}

// MARK: - Pictures

@Test func aPictureForTheModelIsSharpAndTheLiveViewStaysSmall() {
    #expect(PictureFormat.choose(width: 600, height: 600, fresh: true) == .png)
    #expect(PictureFormat.choose(width: 32, height: 32, fresh: true) == .png)
    #expect(PictureFormat.choose(width: 601, height: 600, fresh: true) == .jpeg(quality: 0.9))
    #expect(PictureFormat.choose(width: 1600, height: 1000, fresh: true) == .jpeg(quality: 0.9))
    #expect(PictureFormat.choose(width: 32, height: 32, fresh: false) == .jpeg(quality: 0.62), "the live view is never a PNG")
    #expect(PictureFormat.png.mimeType == "image/png" && PictureFormat.jpeg(quality: 0.9).mimeType == "image/jpeg")
}

@Test func theLiveStreamIsMadeAnewWhenTheWindowIsResizedOrMovedToAnotherKindOfDisplay() {
    let size = CGSize(width: 800, height: 600)
    #expect(WindowStream.fits(size: size, scale: 2, edge: 1200, now: size, nowScale: 2, nowEdge: 1200))
    #expect(WindowStream.fits(size: size, scale: 2, edge: 1200, now: CGSize(width: 801, height: 600), nowScale: 2, nowEdge: 1200), "a point of rounding is the same window")
    #expect(!WindowStream.fits(size: size, scale: 2, edge: 1200, now: CGSize(width: 1000, height: 600), nowScale: 2, nowEdge: 1200), "a resized window would be shown at its old shape")
    #expect(!WindowStream.fits(size: size, scale: 1, edge: 1200, now: size, nowScale: 2, nowEdge: 1200), "and one dragged to a Retina display at its old sharpness")
    #expect(!WindowStream.fits(size: size, scale: 2, edge: 1200, now: size, nowScale: 2, nowEdge: 1600), "and a smaller capture budget would be shown at the old edge")
}

// MARK: - Marks

@Test func marksAreParsedStrictly() throws {
    #expect(try CaptureMarks.parse(nil) == nil)
    let parsed = try CaptureMarks.parse([["e12", 10, 20.5, 30, 40] as [Any], ["m7", 0, 0, 1, 1] as [Any]])
    #expect(parsed == [CaptureMarks.Mark(label: "e12", box: CGRect(x: 10, y: 20.5, width: 30, height: 40)),
                       CaptureMarks.Mark(label: "m7", box: CGRect(x: 0, y: 0, width: 1, height: 1))])
    let wrong: [Any] = [
        [] as [Any], "e1", [["e1", 0, 0, 10] as [Any]], [["e1", 0, 0, 10, 10, 10] as [Any]], [["", 0, 0, 10, 10] as [Any]],
        [["e1234567890123456", 0, 0, 10, 10] as [Any]], [["e-1", 0, 0, 10, 10] as [Any]], [["é1", 0, 0, 10, 10] as [Any]], [[7, 0, 0, 10, 10] as [Any]],
        [["e1", 0, 0, 0, 10] as [Any]], [["e1", -100_001, 0, 10, 10] as [Any]], [["e1", true, 0, 10, 10] as [Any]], [["e1", "0", 0, 10, 10] as [Any]],
        [["e1", Double.nan, 0, 10, 10] as [Any]], Array(repeating: ["e1", 0, 0, 10, 10] as [Any], count: 10_001),
    ]
    for marks in wrong {
        #expect(throws: HelperError.self, "\(marks)") { try CaptureMarks.parse(marks) }
    }
    let negative = try CaptureMarks.parse([["e1", -1440, -200, 120, 40] as [Any]])
    #expect(negative == [CaptureMarks.Mark(label: "e1", box: CGRect(x: -1440, y: -200, width: 120, height: 40))], "multi-display negative coordinates are accepted")
    #expect(try CaptureMarks.parse(Array(repeating: ["e1", 0, 0, 10, 10] as [Any], count: 10_000))?.count == 10_000)
    #expect(try CaptureMarks.parse([["t123", 0, 0, 10, 10] as [Any], ["u1234567890", 0, 0, 10, 10] as [Any]])?.count == 2, "text targets and lasting ids are labels too")
}

private let tag = { (label: String) in CGSize(width: CGFloat(label.count) * 7 + 6, height: 14) }

@Test func aMarkOutsideThePictureIsLeftOutAndOnePartlyInsideIsClipped() {
    let marks = [CaptureMarks.Mark(label: "e1", box: CGRect(x: 500, y: 500, width: 20, height: 20)),
                 CaptureMarks.Mark(label: "e2", box: CGRect(x: 180, y: 80, width: 60, height: 60))]
    let placed = CaptureMarks.layout(marks, region: CGRect(x: 0, y: 0, width: 200, height: 100), pixels: CGSize(width: 200, height: 100), tagSize: tag)
    #expect(placed.map(\.label) == ["e2"])
    #expect(placed[0].box == CGRect(x: 180, y: 80, width: 20, height: 20))
    #expect(CGRect(x: 0, y: 0, width: 200, height: 100).contains(placed[0].tag), "the tag stays inside the picture")
}

@Test func aRegionPictureDrawsItsMarksWhereTheRegionShowsThemAtItsScale() {
    // A 100 × 50 pt region starting at (300, 200), pictured at two pixels a point.
    let marks = [CaptureMarks.Mark(label: "e9", box: CGRect(x: 320, y: 220, width: 30, height: 10))]
    let placed = CaptureMarks.layout(marks, region: CGRect(x: 300, y: 200, width: 100, height: 50), pixels: CGSize(width: 200, height: 100), tagSize: tag)
    #expect(placed.first?.box == CGRect(x: 40, y: 40, width: 60, height: 20))
    #expect(placed.first?.tag.origin == CGPoint(x: 40, y: 26), "above the box's top-left corner, leaving the control whole")
}

@Test func aTagGoesWhereItCoversLeast() {
    let picture = CGSize(width: 300, height: 200), whole = CGRect(origin: .zero, size: picture)
    // At the picture's top edge there is no room above: the tag goes below, not over the control.
    let top = CaptureMarks.layout([CaptureMarks.Mark(label: "e1", box: CGRect(x: 10, y: 2, width: 40, height: 20))], region: whole, pixels: picture, tagSize: tag)
    #expect(top[0].tag.origin == CGPoint(x: 10, y: 22))
    // A row of small buttons: no tag lies over another tag, and none leaves the picture.
    let row = (0..<8).map { CaptureMarks.Mark(label: "e\(10 + $0)", box: CGRect(x: 20 + CGFloat($0) * 24, y: 60, width: 22, height: 22)) }
    let placed = CaptureMarks.layout(row, region: whole, pixels: picture, tagSize: tag)
    #expect(placed.count == 8)
    for (index, mark) in placed.enumerated() {
        #expect(whole.contains(mark.tag))
        for other in placed[(index + 1)...] { #expect(!mark.tag.intersects(other.tag), "\(mark.label) over \(other.label)") }
    }
    // A big control with neighbours above and below takes its tag inside rather than cover one of them.
    let stacked = [CaptureMarks.Mark(label: "e1", box: CGRect(x: 10, y: 20, width: 200, height: 40)),
                   CaptureMarks.Mark(label: "e2", box: CGRect(x: 10, y: 60, width: 200, height: 80)),
                   CaptureMarks.Mark(label: "e3", box: CGRect(x: 10, y: 140, width: 200, height: 40))]
    let middle = CaptureMarks.layout(stacked, region: whole, pixels: picture, tagSize: tag)[1]
    #expect(middle.tag.origin == CGPoint(x: 10, y: 60))
}

@Test func labelsStayLegibleOnAStandardDisplayARetinaOneAndAScaledDownWindow() {
    #expect(CaptureMarks.fontSize(scale: 1) == 11)
    #expect(CaptureMarks.fontSize(scale: 2) == 22)
    #expect(CaptureMarks.fontSize(scale: 0.6) == 11, "a scaled-down window keeps a readable label")
    #expect(CaptureMarks.lineWidth(scale: 1) == 2 && CaptureMarks.lineWidth(scale: 2) == 3)
}

@Test func marksAreDrawnOnThePictureWithCoreGraphicsAlone() throws {
    let width = 200, height = 100
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                         bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let blank = try #require(context.makeImage())
    let marks = [CaptureMarks.Mark(label: "e12", box: CGRect(x: 60, y: 40, width: 40, height: 20))]
    let marked = try #require(CaptureMarks.draw(marks, on: blank, region: CGRect(x: 0, y: 0, width: 200, height: 100)))
    #expect(marked.width == width && marked.height == height)
    let pixels = try #require(marked.dataProvider?.data as Data?)
    func colour(_ x: Int, _ y: Int) -> (r: UInt8, g: UInt8, b: UInt8) {
        let at = y * marked.bytesPerRow + x * 4
        return (pixels[at], pixels[at + 1], pixels[at + 2])
    }
    // The outline runs just outside the box (its top edge at y 38...40, read here past the tag), in the mark's colour.
    let edge = colour(96, 39)
    #expect(edge.r > 200 && edge.g < 60 && edge.b > 100 && edge.b < 190)
    // The control itself is left as it was.
    #expect(colour(80, 50) == (255, 255, 255))
    // The tag sits above the box's top-left corner and holds the label in white.
    var tagColour = 0, white = 0
    for y in 22..<37 { for x in 60..<90 {
        let c = colour(x, y)
        if c.r > 200 && c.g < 60 && c.b > 100 && c.b < 190 { tagColour += 1 }
        if c.r > 230 && c.g > 230 && c.b > 230 { white += 1 }
    } }
    #expect(tagColour > 100, "the tag is filled")
    #expect(white > 15, "and its label is drawn")
    // A picture with nothing to mark comes back as it is.
    let none = CaptureMarks.draw([CaptureMarks.Mark(label: "e1", box: CGRect(x: 900, y: 900, width: 5, height: 5))], on: blank, region: CGRect(x: 0, y: 0, width: 200, height: 100))
    #expect(none === blank)
}

// MARK: - A window the user drags

/// A window whose bounds follow a script: one reading per poll, the last one held.
private final class Dragged {
    var time: TimeInterval = 0, reads = 0
    let script: [CGRect?]
    init(_ script: [CGRect?]) { self.script = script }
    func follow(from frame: CGRect, stopAfter: Int? = nil) throws -> MoveWait.Outcome {
        try MoveWait.follow(from: frame, bounds: {
            defer { self.reads += 1 }
            return self.script[min(self.reads, self.script.count - 1)]
        }, now: { self.time }, sleep: {
            if let stopAfter, self.reads >= stopAfter { throw HelperError(code: "cancelled", message: "Stopped posting input.") }
            self.time += $0
        })
    }
}

@Test func aWindowThatOnlyMovedIsFollowedToWhereItRests() throws {
    let frame = CGRect(x: 100, y: 100, width: 800, height: 600)
    let moving = (1...6).map { CGRect(x: 100 + CGFloat($0) * 40, y: 100 + CGFloat($0) * 10, width: 800, height: 600) as CGRect? }
    let window = Dragged(moving)
    #expect(try window.follow(from: frame) == .steady(CGRect(x: 340, y: 160, width: 800, height: 600)))
    // Six readings while it moved, then unchanged for 120 ms at 30 ms a reading.
    #expect(window.time >= 0.15 + MoveWait.still && window.time < 0.15 + MoveWait.still + 2 * MoveWait.poll)
}

@Test func aWindowThatCameBackToWhereItWasIsStillWaitedForToRest() throws {
    let frame = CGRect(x: 100, y: 100, width: 800, height: 600)
    let window = Dragged([frame])
    #expect(try window.follow(from: frame) == .steady(frame))
    #expect(window.time >= MoveWait.still)
}

@Test func aResizedOrClosedWindowEndsTheGestureAtOnce() throws {
    let frame = CGRect(x: 100, y: 100, width: 800, height: 600)
    #expect(try Dragged([CGRect(x: 100, y: 100, width: 900, height: 600)]).follow(from: frame) == .stopped)
    #expect(try Dragged([CGRect(x: 140, y: 100, width: 800, height: 600), CGRect(x: 180, y: 100, width: 800, height: 640)]).follow(from: frame) == .stopped,
            "a move that turns into a resize")
    #expect(try Dragged([nil]).follow(from: frame) == .stopped)
    let closed = Dragged([CGRect(x: 140, y: 100, width: 800, height: 600), nil])
    #expect(try closed.follow(from: frame) == .stopped)
    #expect(closed.time < 0.1)
}

@Test func aWindowStillMovingAfterThirtySecondsEndsTheGesture() throws {
    #expect(MoveWait.limit == 30, "a person dragging a window is waited for half a minute (5 s until protocol 6)")
    let frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    let window = Dragged((1...1_200).map { CGRect(x: CGFloat($0), y: 0, width: 800, height: 600) as CGRect? })
    #expect(try window.follow(from: frame) == .stopped)
    #expect(window.time >= MoveWait.limit && window.time < MoveWait.limit + 2 * MoveWait.poll)
}

@Test func stopAndSecureInputAreHonouredWhileWaitingForAMove() {
    let frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    let window = Dragged((1...400).map { CGRect(x: CGFloat($0), y: 0, width: 800, height: 600) as CGRect? })
    #expect { try window.follow(from: frame, stopAfter: 3) } throws: { ($0 as? HelperError)?.code == "cancelled" }
    #expect(window.time < 0.2)
}

@Test func anAppThatWasAlreadyPostingSteadilyIsNotWaitedOnForSilence() {
    #expect(!Settle.isNoisy(recent: [], now: 10))
    #expect(!Settle.isNoisy(recent: [9.5, 9.9], now: 10), "two in the last second is an app reacting, not a clock")
    #expect(Settle.isNoisy(recent: [9.2, 9.6, 9.9], now: 10))
    #expect(!Settle.isNoisy(recent: [8.0, 9.6, 9.9], now: 10), "three, but not within the last second")
    #expect(!Settle.isNoisy(recent: [3.1, 3.2, 3.3], now: 10), "what it posted long ago says nothing of now")
}

@Test func anOpenMenuIsWaitedForUntilItClosesButNotForEver() {
    var time: TimeInterval = 0
    #expect(Settle.until({ time >= 0.2 }, limit: Settle.menuLimit, now: { time }, sleep: { time += $0 }), "the menu closed after its blink")
    #expect(time >= 0.2 && time < 0.22)
    time = 0
    #expect(!Settle.until({ false }, limit: Settle.menuLimit, now: { time }, sleep: { time += $0 }), "a menu that stays open (a submenu's parent) is not waited on past the limit")
    #expect(time >= Settle.menuLimit && time < Settle.menuLimit + 0.01)
}

@Test func aControlIsScrolledToByItsAreasOwnBars() {
    // A list 1,620 points long in an area that shows 380 of them from y 100; the control is 22 high.
    let content = (start: CGFloat(100), length: CGFloat(1620)), shown = (start: CGFloat(100), length: CGFloat(380))
    #expect(AXActions.scrollValue(element: (200, 22), content: content, shown: shown) == nil, "what already shows whole is left where it is")
    let far = AXActions.scrollValue(element: (1192, 22), content: content, shown: shown)
    #expect(far.map { abs($0 - (1192 + 11 - 100 - 190) / 1240) < 0.0001 } == true, "its middle comes to the middle of what shows")
    #expect(AXActions.scrollValue(element: (1700, 22), content: content, shown: shown) == 1, "the last control stops at the end")
    #expect(AXActions.scrollValue(element: (90, 22), content: (start: -400, length: 1620), shown: shown).map { $0 > 0.2 && $0 < 0.3 } == true, "one above what shows scrolls back")
    #expect(AXActions.scrollValue(element: (600, 22), content: (start: 100, length: 380), shown: shown) == nil, "content that fits does not scroll")
}

@Test func whatFloatsOverItsWindowIsNeverOutOfView() {
    let pane = CGRect(x: 0, y: 100, width: 400, height: 300)
    // An open pop-up's menu hangs under its button, inside the scroll area, and reaches past it.
    let menu = CGRect(x: 40, y: 380, width: 200, height: 240), item = CGRect(x: 40, y: 560, width: 200, height: 22)
    #expect(VisibleWalk.clip(for: "AXMenu", under: pane) == nil)
    #expect(!VisibleWalk.isOutside(menu, clip: VisibleWalk.clip(for: "AXMenu", under: pane)))
    let below = VisibleWalk.childClip(role: "AXMenu", frame: menu, clip: VisibleWalk.clip(for: "AXMenu", under: pane))
    #expect(!VisibleWalk.isOutside(item, clip: below), "its items are read wherever they are drawn")
    #expect(VisibleWalk.isOutside(item, clip: VisibleWalk.clip(for: "AXButton", under: pane)), "an ordinary control there is scrolled out of view")
    for role in ["AXSheet", "AXPopover", "AXDrawer"] { #expect(VisibleWalk.clip(for: role, under: pane) == nil) }
}

@Test func aControlCutByItsScrollAreaIsAimedAtWhereItShows() {
    let pane = CGRect(x: 0, y: 100, width: 400, height: 300)
    #expect(VisibleWalk.shown(CGRect(x: 20, y: 380, width: 200, height: 40), clip: pane) == CGRect(x: 20, y: 380, width: 200, height: 20), "the row's lower half is under the composer")
    #expect(VisibleWalk.shown(CGRect(x: 20, y: 200, width: 200, height: 40), clip: pane) == nil, "one that shows whole needs no second place")
    #expect(VisibleWalk.shown(CGRect(x: 20, y: 500, width: 200, height: 40), clip: pane) == nil, "one that doesn't show at all has none")
}

@Test func onlyARowIsSkippedWithEverythingInIt() {
    #expect(VisibleWalk.holdsItsChildren("AXRow") && VisibleWalk.holdsItsChildren("AXCell"))
    #expect(!VisibleWalk.holdsItsChildren("AXGroup"), "a page's section may hold a bar that is fixed in view")
    #expect(!VisibleWalk.holdsItsChildren("AXScrollArea"))
}

@Test func aLabelElementThatIsNoElementGivesNoLabel() {
    #expect(Actuator.labelText(nil) == nil)
    #expect(Actuator.labelText("Name:") == nil, "only the element the app names as the label is read")
    #expect(Actuator.longTextRoles.contains("AXTextArea") && !Actuator.longTextRoles.contains("AXButton"))
    #expect(Actuator.maxLongText == 1_000_000)
    #expect(Actuator.valueLimit(role: "AXTextArea") == Actuator.maxLongText, "a document's text is carried whole at every protocol")
    #expect(Actuator.valueLimit(role: "AXStaticText") == Actuator.maxLongText && Actuator.valueLimit(role: "AXButton") == 100_000)
    #expect(Actuator.maxElements == 100_000 && Actuator.maxMenuElements == 100_000 && Actuator.maxVisited > Actuator.maxElements)
    #expect(Actuator.maxWalk == 20)
}

@Test func projectedTableReadsOnlyMissingCellsAndShortCircuitsExactPredicates() {
    let predicates: [JSON] = [["column": 2, "equals": "Café"], ["column": 1, "equals": "June"]]
    let count = Actuator.TableProjection(["where": predicates, "columns": [Int]()])
    let output = Actuator.TableProjection(["where": predicates, "columns": [4, 2, 4]])
    let all = Actuator.TableProjection([:])
    let row = ["June", "Café", "", "$2"]
    var visited: [Int] = []
    func load(_ column: Int) -> Actuator.TableCell {
        visited.append(column)
        return (row[column], row[column].lowercased())
    }
    var cells = [Actuator.TableCell?](repeating: nil, count: row.count)
    count.read(into: &cells, load: load)
    #expect(visited == [1, 0])
    output.read(into: &cells, load: load)
    #expect(visited == [1, 0, 3])
    all.read(into: &cells, load: load)
    #expect(visited == [1, 0, 3, 2])
    #expect(cells.compactMap { $0?.display } == row)
    visited = []
    var other = [Actuator.TableCell?](repeating: nil, count: row.count)
    other[1] = ("Cafe\u{301}", nil)
    output.read(into: &other, load: load)
    #expect(visited.isEmpty, "A canonically equivalent string is still distinct for JS exact matching")
    other[1] = (nil, nil)
    output.read(into: &other, load: load)
    #expect(visited.isEmpty, "A cached empty cell is not a missing read")
}
