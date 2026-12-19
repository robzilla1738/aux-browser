import CoreGraphics
import CoreVideo
import Testing
@testable import AuxComputerUse

@Test func glideDurationGrowsWithDistanceButStaysQuick() {
    let o = CGPoint.zero
    #expect(CursorMotion.duration(from: o, to: CGPoint(x: 0.5, y: 0)) == 0, "a point already reached")
    let short = CursorMotion.duration(from: o, to: CGPoint(x: 10, y: 0)), mid = CursorMotion.duration(from: o, to: CGPoint(x: 300, y: 0))
    let far = CursorMotion.duration(from: o, to: CGPoint(x: 3000, y: 2000))
    #expect(short >= 0.22 && short < mid && mid < far)
    #expect(far <= 0.75, "never slow")
}

@Test func theArcStaysNearTheStraightLineAndEndsExactly() {
    let a = CGPoint(x: 100, y: 400), b = CGPoint(x: 900, y: 120)
    #expect(CursorMotion.point(at: 0, from: a, to: b) == a)
    let end = CursorMotion.point(at: 1, from: a, to: b)
    #expect(abs(end.x - b.x) < 1e-9 && abs(end.y - b.y) < 1e-9)
    // Every sample lies within 60 pt (the arc's cap) of the chord, and within the endpoints' span.
    let dx = b.x - a.x, dy = b.y - a.y, length = hypot(dx, dy)
    for i in 1..<20 {
        let p = CursorMotion.point(at: CGFloat(i) / 20, from: a, to: b)
        let offChord = abs((p.x - a.x) * dy - (p.y - a.y) * dx) / length
        #expect(offChord <= 60)
        #expect(p.x >= min(a.x, b.x) - 1 && p.x <= max(a.x, b.x) + 1)
    }
    // A short hop arcs proportionally less than a long one.
    let (c1, _) = CursorMotion.controls(from: .zero, to: CGPoint(x: 40, y: 0))
    #expect(abs(c1.y) <= 40 * 0.12 + 1e-9)
}

@Test func windowGeometryConvertsBetweenTopLeftAndAppKit() {
    let bounds = CGRect(x: 120, y: 80, width: 800, height: 600)
    #expect(CursorMotion.cocoaFrame(bounds, primaryScreenHeight: 1117) == CGRect(x: 120, y: 437, width: 800, height: 600))
    #expect(CursorMotion.local(CGPoint(x: 520, y: 380), in: bounds) == CGPoint(x: 400, y: 300))
}

@Test func aDisplayChangeMovesTheFrameEvenWhenTheWindowStaysPut() {
    // The same top-left bounds land at a different AppKit origin once the primary screen's height changes.
    let bounds = CGRect(x: 120, y: 80, width: 800, height: 600)
    let before = CursorMotion.cocoaFrame(bounds, primaryScreenHeight: 1117)
    let after = CursorMotion.cocoaFrame(bounds, primaryScreenHeight: 1440)
    #expect(after == CGRect(x: 120, y: 760, width: 800, height: 600))
    #expect(before.size == after.size && before.origin != after.origin)
}

@Test func aShrunkenWindowPullsTheCursorBackInside() {
    #expect(CursorMotion.clamp(CGPoint(x: 700, y: 500), to: CGSize(width: 400, height: 300)) == CGPoint(x: 400, y: 300))
    #expect(CursorMotion.clamp(CGPoint(x: -5, y: 20), to: CGSize(width: 400, height: 300)) == CGPoint(x: 0, y: 20))
    #expect(CursorMotion.clamp(CGPoint(x: 50, y: 60), to: CGSize(width: 400, height: 300)) == CGPoint(x: 50, y: 60))
}

@Test func thePillCoversTheWindowsButtonsAndStaysInside() {
    let window = CGSize(width: 800, height: 600)
    #expect(CursorMotion.badgeFrame(window: window, buttons: CGRect(x: 9, y: 9, width: 54, height: 14)) == CGRect(x: 3, y: 5, width: 66, height: 22))
    #expect(CursorMotion.badgeFrame(window: window, buttons: CGRect(x: 14, y: 12, width: 68, height: 20)) == CGRect(x: 8, y: 9, width: 80, height: 26), "larger buttons get a larger pill")
    #expect(CursorMotion.badgeFrame(window: window, buttons: nil) == CGRect(x: 7, y: 6, width: 66, height: 22))
    #expect(CursorMotion.badgeFrame(window: CGSize(width: 40, height: 30), buttons: nil).origin == CGPoint(x: 0, y: 6))
    #expect(Actuator.shortcut(character: "s", modifiers: 1) == "⇧⌘S")
    #expect(Actuator.shortcut(character: "q", modifiers: 0) == "⌘Q")
    #expect(Actuator.shortcut(character: nil, modifiers: 0) == nil)
    #expect(WindowCapture.size(window: CGSize(width: 1600, height: 1000), edge: 1280).width == 1280)
    #expect(WindowCapture.size(window: CGSize(width: 400, height: 300), edge: 1280).width == 800, "a small window is captured at Retina, not blown up")
    #expect(WindowCapture.size(window: CGSize(width: 400, height: 300), edge: 1280, native: 1).width == 400, "and at its own pixels on a standard display")
}

@Test func aStreamFrameBecomesAnImageWithoutCoreImage() {
    var buffer: CVPixelBuffer?
    CVPixelBufferCreate(nil, 8, 6, kCVPixelFormatType_32BGRA, nil, &buffer)
    let image = buffer.flatMap { WindowStream.image(from: $0) }?.image
    #expect(image?.width == 8 && image?.height == 6)
    var other: CVPixelBuffer?
    CVPixelBufferCreate(nil, 8, 6, kCVPixelFormatType_32ARGB, nil, &other)
    #expect(other.flatMap { WindowStream.image(from: $0) } == nil, "only the format the stream is asked for")
}

@Test func aWindowsRoundedCornerIsMeasuredFromWhatItLeavesClear() {
    // A 200×120 picture of a window with corners of radius 20: clear outside the circle at each corner.
    let radius = 20.0
    let rounded: (Int, Int) -> UInt8 = { x, y in
        let u = Double(x) + 0.5, v = Double(y) + 0.5
        return u < radius && v < radius && (radius - u) * (radius - u) + (radius - v) * (radius - v) > radius * radius ? 0 : 255
    }
    let measured = WindowCapture.corner(width: 200, height: 120, alpha: rounded)
    #expect((20...22).contains(measured), "the circle that hides every clear pixel: \(measured)")
    #expect(WindowCapture.corner(width: 200, height: 120) { _, _ in 255 } == 0, "square corners")
    #expect(WindowCapture.corner(width: 200, height: 120) { _, _ in 0 } == 0, "a picture with no alpha is not one big corner")
}

@Test func aLiveWindowCornerCanChangeWithoutChangingItsSizeOrJPEG() throws {
    func buffer(width: Int, height: Int, radius: Double) throws -> CVPixelBuffer {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &made)
        let buffer = try #require(made)
        #expect(CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess)
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let rowBytes = CVPixelBufferGetBytesPerRow(buffer), base = try #require(CVPixelBufferGetBaseAddress(buffer))
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        for y in 0..<height { for x in 0..<width {
            let u = Double(x) + 0.5, v = Double(y) + 0.5, offset = y * rowBytes + x * 4
            let clear = radius > 0 && u < radius && v < radius && (radius - u) * (radius - u) + (radius - v) * (radius - v) > radius * radius
            bytes[offset] = 255; bytes[offset + 1] = 255; bytes[offset + 2] = 255
            bytes[offset + 3] = clear ? 0 : 255
        } }
        return buffer
    }

    let rounded20 = try buffer(width: 200, height: 120, radius: 20), rounded10 = try buffer(width: 200, height: 120, radius: 10)
    let first = try #require(WindowStream.image(from: rounded20))
    let updated = try #require(WindowStream.image(from: rounded10))
    #expect((20...22).contains(first.corner))
    #expect((10...12).contains(updated.corner))
    let firstPicture = try WindowCapture.encode(first.image, fresh: false, extra: [:])
    let updatedPicture = try WindowCapture.encode(updated.image, fresh: false, extra: [:])
    #expect(firstPicture["data"] as? String == updatedPicture["data"] as? String)
    let published = WindowCapture.StreamFrame(serial: 1, cursor: nil, id: "frame", picture: firstPicture, corner: first.corner)
    #expect(published.matches(firstPicture, corner: first.corner))
    #expect(!published.matches(updatedPicture, corner: updated.corner))
}

@Test func theSettingsGuideStepsAsideForADialogAndNamesTheSwitchToTurnOn() {
    // macOS asks for the password in a smaller window of System Settings' own: the guide docks to the
    // big one, and steps aside while the dialog lies over its place (it covered the password field).
    let settings = CGRect(x: 600, y: 80, width: 740, height: 968), dialog = CGRect(x: 792, y: 90, width: 356, height: 420)
    let docked = CGRect(x: 830, y: 96, width: 492, height: 44)
    #expect(SettingsGuide.mainWindow(of: [dialog, settings]) == settings && SettingsGuide.mainWindow(of: []) == nil)
    #expect(SettingsGuide.covered(docked, by: [dialog]) && !SettingsGuide.covered(docked, by: [dialog.offsetBy(dx: 0, dy: 400)]))
    // Accessibility takes the helper itself, dragged in. Screen Recording's switch is the one macOS adds when asked,
    // named for the app the helper is in (642: the prompt and the list said "Aux", and that switch opened capture).
    #expect(SettingsGuide.instruction(for: .accessibility).string == "Drag Aux Computer Use into the \(Permission.accessibility.title) list, or turn it on there")
    #expect(SettingsGuide.instruction(for: .screenRecording).string == "Turn on \(Permission.hostName) in the Screen Recording list")
    #expect(Permission.accessibility.takesHelper && !Permission.screenRecording.takesHelper && Permission.accessibility.listName == "Aux Computer Use")
    let nested = URL(fileURLWithPath: "/Applications/Aux.app/Contents/Resources/aux/apps/computer-use/Aux Computer Use.app")
    #expect(Permission.hostApp(of: nested).path == "/Applications/Aux.app")
    let alone = URL(fileURLWithPath: "/tmp/out/Aux Computer Use.app"), loose = URL(fileURLWithPath: "/tmp/out/aux-computer-use")
    #expect(Permission.hostApp(of: alone).path == alone.path && Permission.hostApp(of: loose).path == loose.path)
    // The guide floats, so it shows only over System Settings; with anything else in front it is out of the way.
    #expect(SettingsGuide.belongsInFront("com.apple.systempreferences") && !SettingsGuide.belongsInFront("dev.aux.browser") && !SettingsGuide.belongsInFront(nil))
    // Dropped into its list this run: settled, though macOS has not shown this run the grant.
    Permission.addedThisRun = []
    let before = Permission.screenRecording.settled
    Permission.addedThisRun.insert(.screenRecording)
    #expect(Permission.screenRecording.settled && (before || !Permission.screenRecording.granted))
    Permission.addedThisRun = []
    #expect(Permission.settled(granted: false, added: true) && Permission.settled(granted: true, added: false) && !Permission.settled(granted: false, added: false))
    // Turned on in its list while the helper runs: this run's preflight, fixed at its first answer, never shows it, so
    // once this run has asked a capture is tried, at most once a second and one at a time, until one works. A run
    // that has not asked tries none: trying is what makes macOS ask.
    #expect(ScreenAccess.due(asked: true, captured: false, trying: false, since: 1))
    #expect(!ScreenAccess.due(asked: false, captured: false, trying: false, since: 60) && !ScreenAccess.due(asked: true, captured: true, trying: false, since: 60))
    #expect(!ScreenAccess.due(asked: true, captured: false, trying: true, since: 60) && !ScreenAccess.due(asked: true, captured: false, trying: false, since: 0.5))
}

@Test func croppedRetinaPixelsSurviveWindowTranslationButNotResize() throws {
    let bounds = CGRect(x: 20, y: 100, width: 3840, height: 2160)
    let region = try CapturedFrame.region([2400, 200, 80, 32], in: bounds)
    let whole = WindowCapture.size(window: bounds.size, edge: 1600)
    let crop = WindowCapture.size(window: region.size, edge: 1600)
    #expect(whole.width == 1600 && whole.height == 900)
    #expect(crop.width == 160 && crop.height == 64)
    let frame = CapturedFrame(id: "fixture", windowBounds: bounds, region: region, pixels: CGSize(width: crop.width, height: crop.height))
    #expect(try frame.windowPoints([CGPoint(x: 120, y: 32)], in: bounds) == [CGPoint(x: 2460, y: 216)])
    let moved = bounds.offsetBy(dx: -400, dy: 60)
    let local = try frame.windowPoints([CGPoint(x: 120, y: 32)], in: moved)
    #expect(local == [CGPoint(x: 2460, y: 216)])
    #expect(PointerInput.screenPoint(local[0], in: moved) == CGPoint(x: 2080, y: 376))
    #expect(throws: HelperError.self) { try frame.windowPoints([.zero], in: bounds.insetBy(dx: 1, dy: 0)) }
    #expect(try frame.windowPoints([CGPoint(x: 160, y: 0)], in: bounds) == [CGPoint(x: 2479.5, y: 200)], "edge pixels x==width / y==height clamp cleanly to last valid pixel")
    #expect(throws: HelperError.self) { try frame.windowPoints([CGPoint(x: 161, y: 0)], in: bounds) }
    #expect(throws: HelperError.self) { try CapturedFrame.region([3800, 200, 120, 32], in: bounds) }
}
