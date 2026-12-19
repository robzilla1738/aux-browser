import AppKit
import QuartzCore
import Testing
@testable import AuxComputerUse

// A 1728 x 1117 screen less its menu bar and Dock, and System Settings at its usual width on it.
private let visible = CGRect(x: 0, y: 70, width: 1728, height: 1009)
private let small = CGSize(width: 404, height: 44)

@Test func theSettingsGuideDocksUnderTheSettingsWindowClearOfItsList() {
    let settings = CGRect(x: 600, y: 240, width: 716, height: 760)
    let (frame, dock) = SettingsGuide.placement(small, settings: settings, visible: visible)
    // Under the window, 8 pt off it, centred on the pane (the window less its 216 pt sidebar): nothing of the list is covered.
    #expect(dock == .below && frame.maxY == settings.minY - 8 && !frame.intersects(settings) && frame.size == small)
    #expect(frame.midX == settings.minX + 216 + 250)
    // A guide as wide as the pane allows (its words wrapped) is still under the pane, clear of the sidebar.
    let wide = SettingsGuide.width(natural: 640, settings: settings, visible: visible)
    #expect(wide == 468 && SettingsGuide.width(natural: 404, settings: settings, visible: visible) == 404)
    let under = SettingsGuide.placement(CGSize(width: wide, height: 96), settings: settings, visible: visible).frame
    #expect(under.minX == settings.minX + 216 + 16 && under.maxX == settings.maxX - 16)
}

@Test func theSettingsGuideGoesAboveAWindowAtTheBottomOfTheScreenAndInsideOneThatFillsIt() {
    // No room under the window: above it, 8 pt off, where its arrow points down.
    let low = CGRect(x: 600, y: 100, width: 716, height: 760)
    let above = SettingsGuide.placement(small, settings: low, visible: visible)
    #expect(above.dock == .above && above.frame.minY == low.maxY + 8 && !above.frame.intersects(low))
    // Room for the one row under a window may not be room for the two: each size is placed for itself.
    let nearly = CGRect(x: 600, y: 140, width: 716, height: 760)
    #expect(SettingsGuide.placement(small, settings: nearly, visible: visible).dock == .below)
    #expect(SettingsGuide.placement(CGSize(width: 468, height: 96), settings: nearly, visible: visible).dock == .above)
    // A window as tall as the screen leaves room in neither place: along the bottom of its pane, as before.
    let full = CGRect(x: 600, y: 70, width: 716, height: 1009)
    let inside = SettingsGuide.placement(small, settings: full, visible: visible)
    #expect(inside.dock == .inside && full.contains(inside.frame) && inside.frame.minY == full.minY + 16 && inside.frame.minX >= full.minX + 216)
}

@Test func aNarrowSettingsWindowGetsTheGuideAcrossItsWidth() {
    // No room beside a sidebar: the guide is centred on the whole window and as wide as it, less the margins.
    let narrow = CGRect(x: 100, y: 300, width: 480, height: 600)
    #expect(SettingsGuide.pane(of: narrow) == (100, 480) && SettingsGuide.pane(of: CGRect(x: 100, y: 300, width: 716, height: 600)) == (316, 500))
    let width = SettingsGuide.width(natural: 640, settings: narrow, visible: visible)
    let frame = SettingsGuide.placement(CGSize(width: width, height: 60), settings: narrow, visible: visible).frame
    #expect(width == 448 && frame.minX == 116 && frame.maxX == 564)
    // Never narrower than its buttons and a few words need, nor wider than the screen it is on.
    #expect(SettingsGuide.width(natural: 640, settings: CGRect(x: 100, y: 300, width: 200, height: 600), visible: visible) == 280)
    #expect(SettingsGuide.width(natural: 640, settings: narrow, visible: CGRect(x: 0, y: 0, width: 400, height: 300)) == 384)
}

@Test func theSettingsGuideIsAlwaysWhollyOnTheScreen() {
    // Wherever the window is, off an edge of the screen included, on a screen left of and below the primary one.
    let screen = CGRect(x: -1440, y: -200, width: 1440, height: 875)
    for size in [small, CGSize(width: 468, height: 96)] {
        for x in stride(from: CGFloat(-1900), through: -200, by: 85) {
            for y in stride(from: CGFloat(-700), through: 600, by: 65) {
                for height in [420, 760, 875] as [CGFloat] {
                    let settings = CGRect(x: x, y: y, width: 716, height: height)
                    let (frame, dock) = SettingsGuide.placement(size, settings: settings, visible: screen)
                    #expect(screen.insetBy(dx: 8, dy: 8).contains(frame), "\(settings) put the guide at \(frame)")
                    #expect(dock == .inside || !frame.intersects(settings), "\(settings): \(dock) at \(frame) lies over the window")
                }
            }
        }
    }
}

@Test func theGuideIsPlacedOnTheScreenTheSettingsWindowIsOn() {
    // AppKit frames: the primary screen, and one to its left that stands 163 pt higher.
    let screens = [CGRect(x: 0, y: 0, width: 1728, height: 1117), CGRect(x: -1920, y: 200, width: 1920, height: 1080)]
    // The window list counts down from the primary screen's top, on every screen.
    let onLeft = SettingsGuide.appKit(CGRect(x: -1500, y: 100, width: 716, height: 600), primaryTop: 1117)
    #expect(onLeft == CGRect(x: -1500, y: 417, width: 716, height: 600) && screens[1].contains(onLeft))
    #expect(SettingsGuide.screen(holding: onLeft, among: screens) == 1)
    // Across two screens it belongs to the one with more of it; on none, to none.
    #expect(SettingsGuide.screen(holding: CGRect(x: -200, y: 300, width: 716, height: 600), among: screens) == 0)
    #expect(SettingsGuide.screen(holding: CGRect(x: -500, y: 300, width: 716, height: 600), among: screens) == 1)
    #expect(SettingsGuide.screen(holding: CGRect(x: 4000, y: 300, width: 716, height: 600), among: screens) == nil)
    #expect(SettingsGuide.screen(holding: onLeft, among: []) == nil)
}

@Test func theGuideLooksEveryFrameWhileTheSettingsWindowMoves() {
    #expect(SettingsGuide.followInterval(sinceMoved: 0) <= 1.0 / 60 && SettingsGuide.followInterval(sinceMoved: 0.4) <= 1.0 / 60)
    #expect(SettingsGuide.followInterval(sinceMoved: 0.6) == 0.1 && SettingsGuide.followInterval(sinceMoved: .infinity) == 0.1)
}

@MainActor private func descendants(of view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
@MainActor private func shown(in view: NSView) -> [NSView] { descendants(of: view).filter { !$0.isHiddenOrHasHiddenAncestor } }

@MainActor @Test func theGuideIsOneCentredRowAndGrowsOnlyForTheRowToDrag() throws {
    let face = GuideView()
    let lay = { (width: CGFloat) -> CGFloat in
        let height = face.height(at: width)
        face.frame = CGRect(x: 0, y: 0, width: width, height: height)
        face.layoutSubtreeIfNeeded()
        return height
    }
    // Where a view is laid out, in the guide: its alignment rectangle, which for words is where the letters are.
    let frame = { (view: NSView) in face.convert(view.alignmentRect(forFrame: view.frame), from: view.superview) }
    let button = { (label: String) in try #require(shown(in: face).first { $0 is NSButton && $0.accessibilityLabel() == label }) }
    let words = { (text: String) in try #require(shown(in: face).first { ($0 as? NSTextField)?.stringValue == text }) }
    let row = { shown(in: face).first { $0.accessibilityLabel() == "\(SettingsGuide.name), drag into the list" } }

    // Screen Recording, where macOS adds the switch itself: one row with nothing under it, as wide as its words.
    face.show(.instruction(.screenRecording))
    var width = face.naturalWidth, height = lay(width)
    #expect(height == 44 && row() == nil)
    var back = frame(try button("Back")), close = frame(try button("Close"))
    var label = frame(try words(SettingsGuide.instruction(for: .screenRecording).string))
    let arrow = frame(try #require(shown(in: face).first { $0 is NSImageView }))
    #expect(back.size == CGSize(width: 28, height: 28) && close.size == back.size)
    #expect(back.minX == 8 && close.maxX == width - 8 && arrow.minX == back.maxX + 8 && label.minX == arrow.maxX + 8 && close.minX == label.maxX + 8)
    for part in [back, close, label, arrow] { #expect(abs(part.midY - height / 2) <= 0.5, "\(part) is off the row's centre line") }
    #expect(label.height < 20, "the words fit on one line at their own width")

    // In a pane narrower than the words they wrap, and the row is as tall as they are.
    #expect(lay(width - 1) == 48 && lay(width + 40) == 44)
    #expect(frame(try button("Close")).maxX == width + 40 - 8, "Close stays at the end of a row wider than its words")

    // Accessibility takes the helper: the same first row, then the row to drag, 8 pt in all round.
    face.show(.instruction(.accessibility))
    width = face.naturalWidth
    height = lay(width)
    back = frame(try button("Back"))
    close = frame(try button("Close"))
    label = frame(try words(SettingsGuide.instruction(for: .accessibility).string))
    let drag = frame(try #require(row()))
    #expect(height == 8 + 28 + 8 + 40 + 8 && height == GuideView.height(words: label.height, helper: true))
    #expect(drag == CGRect(x: 8, y: 8, width: width - 16, height: 40) && back.minY == drag.maxY + 8 && back.maxY == height - 8)
    #expect(back.midY == close.midY && abs(label.midY - back.midY) <= 0.5 && back.minX == 8 && close.maxX == width - 8)

    // Allowed: "… is on" alone, in the middle of the same panel; nothing left to press or drag.
    face.show(.success(.accessibility))
    #expect(lay(width) == height && row() == nil && !shown(in: face).contains { $0 is NSButton })
    let said = frame(try words("\(Permission.accessibility.title) is on")), check = frame(try #require(shown(in: face).first { $0 is NSImageView }))
    #expect(abs((check.minX + said.maxX) / 2 - width / 2) <= 0.5 && abs(said.midY - height / 2) <= 0.5 && abs(check.midY - height / 2) <= 0.5)
    #expect(GuideView.confirmation(for: .screenRecording).string == "Screen Recording is on")
}

/// Draws the guide and the sheet to PNGs, light and dark, for a look at the layout without a screen:
/// `AUX_GUIDE_RENDERS=<folder> swift test --package-path apps/computer-use-helper --filter theGuideAndTheSheetAreDrawnForReview`.
/// Nothing is shown on screen. The material is drawn as a flat stand-in (macOS blends the real one on screen),
/// and the names and icon are the test runner's, not Aux's.
@MainActor @Test func theGuideAndTheSheetAreDrawnForReview() throws {
    guard let folder = ProcessInfo.processInfo.environment["AUX_GUIDE_RENDERS"].map(URL.init(fileURLWithPath:)) else { return }
    _ = NSApplication.shared
    for dark in [false, true] {
        let tone = dark ? "dark" : "light"
        for permission in Permission.allCases {
            for (state, content) in [("", GuideView.Content.instruction(permission)), ("-success", .success(permission))] {
                let face = GuideView()
                face.show(.instruction(permission))
                // The pane of a Settings window of the usual width.
                let width = SettingsGuide.width(natural: face.naturalWidth, settings: CGRect(x: 0, y: 0, width: 716, height: 760), visible: visible)
                let size = CGSize(width: width, height: face.height(at: width))
                face.show(content)
                try draw(face, size: size, dark: dark, radius: 16, to: folder.appendingPathComponent("after-guide-\(permission.rawValue)\(state)-\(tone).png"))
            }
        }
        for settled in [false, true] {
            let content = try #require(PermissionSheet(.computerUse).build().contentView)
            if settled {
                for (button, title) in zip(descendants(of: content).compactMap { $0 as? NSButton }, ["Added", "Allowed"]) {
                    button.title = title
                    button.isEnabled = false
                }
            }
            try draw(content, size: content.fittingSize, dark: dark, radius: 12, fill: .windowBackgroundColor,
                     to: folder.appendingPathComponent("after-sheet\(settled ? "-settled" : "")-\(tone).png"))
        }
    }
}

/// `view`'s layers drawn at 2x over a backdrop, in a window that is never put on screen.
@MainActor private func draw(_ view: NSView, size: CGSize, dark: Bool, radius: CGFloat, fill: NSColor? = nil, to file: URL) throws {
    let appearance = try #require(NSAppearance(named: dark ? .darkAqua : .aqua))
    let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: true)
    window.appearance = appearance
    window.contentView = view
    view.frame = CGRect(origin: .zero, size: size)
    view.wantsLayer = true
    view.layoutSubtreeIfNeeded()
    view.displayIfNeeded()
    CATransaction.flush()
    let pad: CGFloat = 24, canvas = CGSize(width: size.width + 2 * pad, height: size.height + 2 * pad)
    let picture = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(canvas.width * 2), pixelsHigh: Int(canvas.height * 2), bitsPerSample: 8,
                                                samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    picture.size = canvas
    let context = try #require(NSGraphicsContext(bitmapImageRep: picture)), layer = try #require(view.layer)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    NSColor(white: dark ? 0.09 : 0.80, alpha: 1).setFill()
    CGRect(origin: .zero, size: canvas).fill()
    if let fill {
        appearance.performAsCurrentDrawingAppearance { fill.setFill() }
        NSBezierPath(roundedRect: CGRect(origin: CGPoint(x: pad, y: pad), size: size), xRadius: radius, yRadius: radius).fill()
    }
    context.cgContext.translateBy(x: pad, y: pad)
    layer.render(in: context.cgContext)
    NSGraphicsContext.restoreGraphicsState()
    try #require(picture.representation(using: .png, properties: [:])).write(to: file)
}
