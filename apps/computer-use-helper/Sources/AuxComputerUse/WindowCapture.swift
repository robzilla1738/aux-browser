import AuxComputerUseKit
import AppKit
import ScreenCaptureKit
import ImageIO

/// How a picture is encoded. The live view's goes to the user's chat many times a second and is kept
/// small. A model is charged by a picture's size in pixels, not in bytes, so the one it looks at is sharp:
/// lossless when it is small (a region), else a JPEG at high quality.
enum PictureFormat: Equatable {
    case png
    case jpeg(quality: Double)

    static let losslessPixels = 360_000, liveQuality = 0.62, modelQuality = 0.9

    static func choose(width: Int, height: Int, fresh: Bool) -> PictureFormat {
        guard fresh else { return .jpeg(quality: liveQuality) }
        return width * height <= losslessPixels ? .png : .jpeg(quality: modelQuality)
    }

    var mimeType: String { self == .png ? "image/png" : "image/jpeg" }
}

/// A picture of the one window Aux is working in (`act.capture`). For the chat's live view: the newest
/// frame of its live stream (WindowStream), or a single capture until the stream has one, which goes to
/// the user's own chat. For the agent looking (`fresh`): one new picture, of the window or a region of it,
/// with any marks asked for. The window is captured by itself, covered or not, so nothing else on the
/// screen is in it. The ghost cursor is drawn where it is on the window. The helper never keeps the image.
enum WindowCapture {
    /// `maxEdge` is a bound against a malformed command, not a cap on a sharp picture (1920 until protocol 6): a 6K
    /// display's window is taken at its own pixels when asked.
    static let defaultEdge = 1280, minEdge = FrameGeometry.minEdge, maxEdge = FrameGeometry.maxEdge
    static let timeout: TimeInterval = 8

    static var required: HelperError {
        HelperError(code: "screen-recording-required",
                    message: "Aux Computer Use needs \(Permission.screenRecording.title) to show the window it is working in. Turn on \(Permission.screenRecording.listName) in System Settings › Privacy & Security › \(Permission.screenRecording.title).")
    }

    /// The image's pixel size: the window's points, at most Retina, and never past `edge` on the long side.
    /// `native` is the window's own pixels per point (1 on a standard display): a stream never draws a
    /// window larger than that, so asking for more leaves it in a corner of an empty picture.
    static func size(window: CGSize, edge: Int, native: CGFloat = 2) -> (width: Int, height: Int, scale: CGFloat) {
        let scale = FrameGeometry.pixelScale(window: window, edge: edge, native: native)
        return (max(1, Int((window.width * scale).rounded())), max(1, Int((window.height * scale).rounded())), scale)
    }

    /// How far a window's rounded corner reaches into its picture, in pixels: the radius of the smallest
    /// circle at the top-left corner that leaves out every pixel the window doesn't draw there. The chat's
    /// live view rounds the picture by it, so the window's own shape shows and not the black a JPEG has
    /// where the window is clear. 0 for square corners. `alpha(x, y)` reads a pixel, y from the top.
    static func corner(width: Int, height: Int, alpha: (Int, Int) -> UInt8) -> Int {
        let side = min(width, height) / 2
        guard side > 0 else { return 0 }
        return measureCorner(tile: side, side: side, alpha: alpha) ?? 0
    }

    /// Measures the corner within a `tile × tile` top-left sample of a `side × side` quadrant.
    /// Returns nil when transparent corner pixels reach the tile edge and a larger sample is needed.
    private static func measureCorner(tile: Int, side: Int, alpha: (Int, Int) -> UInt8) -> Int? {
        var radius = 0.0
        var closed = false
        for y in 0..<tile {
            var clear = 0
            while clear < tile, alpha(clear, y) < 128 { clear += 1 }
            // Below the corner, rows start with the window. A top row with no window in it is a picture
            // with no alpha to read, not a corner.
            if clear == 0 { closed = true; break }
            if clear == tile { return tile == side ? 0 : nil }
            // A circle of radius r at the corner leaves out the pixel centred (u, v) when r ≥ u + v + √(2uv).
            let u = Double(clear) - 0.5, v = Double(y) + 0.5
            radius = max(radius, u + v + (2 * u * v).squareRoot())
        }
        if !closed && tile < side { return nil }
        return min(Int(radius.rounded(.up)), side)
    }

    /// The same, of an image: samples a small top-left tile first (64×64 = 16 KB) and expands only
    /// when a large corner reaches the tile boundary, avoiding a full-quadrant software redraw.
    static func corner(of image: CGImage) -> Int {
        guard ![.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo) else { return 0 }
        let side = min(image.width, image.height) / 2
        guard side > 0 else { return 0 }
        var tile = min(side, 64)
        while true {
            guard let sub = image.cropping(to: CGRect(x: 0, y: 0, width: tile, height: tile)),
                  let context = CGContext(data: nil, width: tile, height: tile, bitsPerComponent: 8, bytesPerRow: tile * 4,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
            context.draw(sub, in: CGRect(x: 0, y: 0, width: tile, height: tile))
            guard let pixels = context.data?.assumingMemoryBound(to: UInt8.self) else { return 0 }
            if let measured = measureCorner(tile: tile, side: side, alpha: { x, y in pixels[(y * tile + x) * 4 + 3] }) {
                return measured
            }
            tile = min(side, tile * 2)
        }
    }

    private final class Box<T>: @unchecked Sendable { var value: T?; var error: Error? }

    struct StreamFrame {
        var serial: Int, cursor: CGPoint?
        let id: String, picture: JSON
        let corner: Int

        func matches(_ updated: JSON, corner updatedCorner: Int) -> Bool {
            corner == updatedCorner && picture["data"] as? String == updated["data"] as? String
        }
    }

    /// `{windowId, width, height, corner, mimeType, data, live}` with a base64 picture, or `{windowId, unchanged: true, live}`
    /// when neither the window nor the cursor changed since the last answer. `cursor` is the ghost
    /// cursor's window-local point, when it is showing. May block the actuation queue for one capture.
    /// `fresh` (the agent looking at the window) always takes one new picture at the size asked, in the
    /// format for a model (`PictureFormat`), with `marks` drawn on it; `shown` is what the picture shows,
    /// in window points (the region, or the whole window).
    static func picture(windowId: CGWindowID, pid: pid_t, edge: Int, cursor: CGPoint?, fresh: Bool = false, knownFrame: String? = nil, region: CGRect? = nil,
                        marks: [CaptureMarks.Mark] = [], grid: Double? = nil, shown: CGRect = .zero, windowBounds: CGRect? = nil) throws -> JSON {
        // The agent looking needs it now, so the sheet comes up. The live view only watches: it asks nothing
        // (macOS's own prompt included) and its card offers Allow instead.
        guard Permission.screenRecording.granted else {
            if fresh { ComputerUseAccess.ask(for: .screenRecording) }
            throw required
        }
        if !fresh {
            let stream = WindowStreams.shared.stream(for: windowId, pid: pid)
            stream.start(window: windowId, pid: pid, edge: edge)
            if let frame = stream.frame(of: windowId) {
                let at = cursor.map { CGPoint(x: $0.x.rounded(), y: $0.y.rounded()) }
                let unchanged: JSON = ["windowId": Int(windowId), "unchanged": true, "live": true]
                if let cached = stream.sentFrame, cached.serial == frame.serial, cached.cursor == at {
                    return knownFrame == nil || knownFrame == cached.id ? unchanged : cached.picture
                }
                // The window can change its alpha at the same size. Reuse the corner only when
                // composing a moved cursor over the very same captured pixels.
                let corner = stream.sentFrame.flatMap { $0.serial == frame.serial ? $0.corner : nil }
                if let image = WindowStream.image(from: frame.buffer, corner: corner) {
                    var picture = try encode(image.image, corner: image.corner, windowId: windowId, pid: pid, cursor: cursor, fresh: false,
                                             windowWidth: windowBounds?.width)
                    if var cached = stream.sentFrame, cached.matches(picture, corner: image.corner) {
                        cached.serial = frame.serial
                        cached.cursor = at
                        stream.sentFrame = cached
                        return knownFrame == nil || knownFrame == cached.id ? unchanged : cached.picture
                    }
                    let id = UUID().uuidString
                    picture["captureId"] = id
                    picture["live"] = true
                    stream.sentFrame = StreamFrame(serial: frame.serial, cursor: at, id: id, picture: picture, corner: image.corner)
                    return picture
                }
            }
        }
        let (raw, windowSize) = try grabRaw(windowId: windowId, pid: pid, edge: edge, region: region, windowSize: windowBounds?.size)
        var result: JSON
        if let region {
            let output = size(window: region.size, edge: edge, native: min(CGFloat(raw.width) / windowSize.width, CGFloat(raw.height) / windowSize.height))
            let composed = try cropAndCompose(raw, window: windowSize, region: region, width: output.width, height: output.height,
                                              marks: marks, grid: grid, shown: shown)
            result = try encode(composed, fresh: fresh, extra: ["windowId": Int(windowId), "corner": 0])
        } else {
            // `mac_look` (`fresh: true`) does not use window corner radius; skip software alpha rasterization.
            result = try encode(raw, corner: fresh ? 0 : corner(of: raw), windowId: windowId, pid: pid, cursor: cursor, fresh: fresh,
                                marks: marks, grid: grid, shown: shown, windowWidth: windowSize.width)
        }
        result["live"] = false
        return result
    }

    /// One new picture of a window, or a region of it, waited for on the calling thread.
    static func grab(windowId: CGWindowID, pid: pid_t, edge: Int, region: CGRect? = nil, windowSize: CGSize? = nil) throws -> CGImage {
        let (raw, resolved) = try grabRaw(windowId: windowId, pid: pid, edge: edge, region: region, windowSize: windowSize)
        guard let region else { return raw }
        let output = size(window: region.size, edge: edge, native: min(CGFloat(raw.width) / resolved.width, CGFloat(raw.height) / resolved.height))
        return try crop(raw, window: resolved, region: region, width: output.width, height: output.height)
    }

    private static func grabRaw(windowId: CGWindowID, pid: pid_t, edge: Int, region: CGRect?, windowSize: CGSize?) throws -> (CGImage, CGSize) {
        try wait("The window could not be captured in time.") {
            try await captureRaw(windowId: windowId, pid: pid, edge: edge, region: region, windowSize: windowSize)
        }
    }

    /// Runs one ScreenCaptureKit capture to its end, for at most `timeout`.
    static func wait<T>(_ late: String, _ work: @escaping @Sendable () async throws -> T) throws -> T {
        let box = Box<T>(), done = DispatchSemaphore(value: 0)
        Task.detached {
            do { box.value = try await work() } catch { box.error = error }
            done.signal()
        }
        guard done.wait(timeout: .now() + timeout) == .success else { throw HelperError(code: "timeout", message: late) }
        if let error = box.error as? HelperError { throw error }
        guard let captured = box.value else {
            throw HelperError(code: "window-unavailable", message: "That can't be captured right now\(box.error.map { " (\($0.localizedDescription))" } ?? "").")
        }
        return captured
    }

    /// The cursor, marks and grid drawn over the picture in one pass, in one context.
    private static func encode(_ captured: CGImage, corner: Int, windowId: CGWindowID, pid: pid_t, cursor: CGPoint?, fresh: Bool,
                               marks: [CaptureMarks.Mark] = [], grid: Double? = nil, shown: CGRect = .zero, windowWidth: CGFloat? = nil) throws -> JSON {
        let resolvedCursor: (point: CGPoint, windowWidth: CGFloat)? = cursor.flatMap { point in
            guard let width = windowWidth ?? AXActions.windowBounds(windowId, pid: pid)?.width else { return nil }
            return (point, width)
        }
        let image = try compose(captured, cursor: resolvedCursor, marks: marks, grid: grid, shown: shown)
        return try encode(image, fresh: fresh, extra: ["windowId": Int(windowId), "corner": corner])
    }

    private static func drawOverlays(in context: CGContext, pixels: CGSize, cursor: (point: CGPoint, windowWidth: CGFloat)?,
                                     marks: [CaptureMarks.Mark], grid: Double?, shown: CGRect) {
        // Picture pixels with a top-left origin.
        context.translateBy(x: 0, y: pixels.height)
        context.scaleBy(x: 1, y: -1)
        if let grid { CaptureMarks.drawGrid(every: grid, in: context, pixels: pixels, region: shown) }
        if !marks.isEmpty { CaptureMarks.draw(marks, in: context, pixels: pixels, region: shown) }
        if let cursor, cursor.windowWidth > 0 {
            context.saveGState()
            let scale = pixels.width / cursor.windowWidth
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: cursor.point.x, y: cursor.point.y)
            context.addPath(GhostCursor.markPath)
            context.setFillColor(CGColor(gray: 1, alpha: 1))
            context.setStrokeColor(GhostCursor.markOutline)
            context.setLineWidth(GhostCursor.markLineWidth)
            context.setLineJoin(.round)
            context.drawPath(using: .fillStroke)
            context.restoreGState()
        }
    }

    static func compose(_ captured: CGImage, cursor: (point: CGPoint, windowWidth: CGFloat)?, marks: [CaptureMarks.Mark], grid: Double?, shown: CGRect) throws -> CGImage {
        guard cursor != nil || !marks.isEmpty || grid != nil else { return captured }
        let pixels = CGSize(width: captured.width, height: captured.height)
        guard let context = CGContext(data: nil, width: captured.width, height: captured.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            // Marks the agent asked for and didn't get would have it name controls it can't see named.
            throw HelperError.failed("The marks could not be drawn on the picture.")
        }
        context.draw(captured, in: CGRect(origin: .zero, size: pixels))
        drawOverlays(in: context, pixels: pixels, cursor: cursor, marks: marks, grid: grid, shown: shown)
        guard let image = context.makeImage() else { throw HelperError.failed("The picture could not be drawn.") }
        return image
    }

    static func encode(_ image: CGImage, fresh: Bool, extra: JSON) throws -> JSON {
        let format = PictureFormat.choose(width: image.width, height: image.height, fresh: fresh)
        // ImageIO reads the image's own pixels — a live frame's never left its pixel buffer — where
        // NSBitmapImageRep first rasterized a copy of the whole picture. The compression is the same
        // JPEG/PNG at the same quality, so a picture is the same one a model or the live view got before.
        let type: CFString, properties: [CFString: Any]
        switch format {
        case .png: type = "public.png" as CFString; properties = [:]
        case .jpeg(let quality): type = "public.jpeg" as CFString; properties = [kCGImageDestinationLossyCompressionQuality: quality]
        }
        let buffer = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(buffer, type, 1, nil) else {
            throw HelperError.failed("The window's picture could not be encoded.")
        }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw HelperError.failed("The window's picture could not be encoded.") }
        let data = buffer as Data
        return extra.merging(["width": image.width, "height": image.height, "mimeType": format.mimeType, "data": data.base64EncodedString()]) { $1 }
    }

    /// The ScreenCaptureKit window for each window id, kept between pictures: listing every window on the Mac took longer
    /// than the picture itself. A window that is gone is listed afresh.
    private static let known = NSCache<NSNumber, SCWindow>()
    private static let shareableLock = NSLock()
    private static var cachedShareable: (content: SCShareableContent, at: TimeInterval)?
    private static let shareableTTL: TimeInterval = 1.0

    private static func shareable(fresh: Bool = false) async throws -> SCShareableContent {
        let now = ProcessInfo.processInfo.systemUptime
        if !fresh, let cached = shareableLock.withLock({ cachedShareable }), now - cached.at < shareableTTL {
            return cached.content
        }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            shareableLock.withLock { cachedShareable = (content, ProcessInfo.processInfo.systemUptime) }
            return content
        } catch {
            shareableLock.withLock { cachedShareable = nil }
            // The switch was turned off while the helper ran: say so, and stop answering that it is on.
            guard (error as? SCStreamError)?.code == .userDeclined else { throw error }
            ScreenAccess.refused()
            throw required
        }
    }

    /// Bundle IDs of Aux's own Computer Use helper processes (actuator, observer/LivePanel HUD, rig).
    /// Excluded from `act.screen` captures so Slipstream never photographs its own overlay or ghost cursor.
    static let excludedHelperBundleIds: Set<String> = [
        "dev.aux.browser.daemon.computer-use",
        "dev.aux.browser.computer-use",
        "dev.aux.rig.computer-use",
    ]

    /// Whether a running process should be excluded from full-screen ScreenCaptureKit captures.
    static func shouldExcludeFromScreenCapture(pid: pid_t, bundleId: String?, selfPid: pid_t = getpid()) -> Bool {
        if pid == selfPid { return true }
        guard let bundleId, !bundleId.isEmpty else { return false }
        return excludedHelperBundleIds.contains(bundleId)
    }

    private static func shareableForScreen() async throws -> SCShareableContent {
        var liveHelperPids: Set<pid_t> = [getpid()]
        for bundleId in excludedHelperBundleIds {
            for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) where !app.isTerminated {
                liveHelperPids.insert(app.processIdentifier)
            }
        }
        var content = try await shareable()
        var knownPids = Set(content.applications.map(\.processID))
        for window in content.windows {
            if let pid = window.owningApplication?.processID { knownPids.insert(pid) }
        }
        // If a sibling helper process (e.g. Slipstream LivePanel) launched within `shareableTTL`, refresh once.
        if !liveHelperPids.isSubset(of: knownPids) {
            content = try await shareable(fresh: true)
        }
        return content
    }

    private static func contentFilter(for display: SCDisplay, in content: SCShareableContent) -> SCContentFilter {
        var byPid: [pid_t: SCRunningApplication] = [:]
        for app in content.applications where shouldExcludeFromScreenCapture(pid: app.processID, bundleId: app.bundleIdentifier) {
            byPid[app.processID] = app
        }
        for window in content.windows {
            if let app = window.owningApplication, shouldExcludeFromScreenCapture(pid: app.processID, bundleId: app.bundleIdentifier) {
                byPid[app.processID] = app
            }
        }
        let excludedApps = Array(byPid.values)
        if !excludedApps.isEmpty {
            return SCContentFilter(display: display, excludingApplications: excludedApps, exceptingWindows: [])
        }
        return SCContentFilter(display: display, excludingWindows: [])
    }

    struct DisplayInfo: Equatable, Sendable {
        let display: CGDirectDisplayID
        let name: String
        let frame: CGRect
        let scale: Double
        let main: Bool
    }

    struct OverviewTile: Equatable, Sendable {
        let display: CGDirectDisplayID
        let name: String
        let main: Bool
        let active: Bool
        let cursor: Bool
        let frame: CGRect
        /// Tile bounds inside the composite overview image, in overview pixels (top-left origin).
        let rect: CGRect
    }

    struct OverviewLayout: Equatable, Sendable {
        let width: Int
        let height: Int
        let tiles: [OverviewTile]
    }

    /// Computes a compact, spatially ordered horizontal thumbnail strip for 2+ displays.
    /// Pure, so multi-display geometry is unit-tested independently of connected monitors.
    static func overviewLayout(
        displays: [DisplayInfo],
        activeDisplay: CGDirectDisplayID,
        cursorDisplay: CGDirectDisplayID?,
        maxWidth: Int = 960,
        tileHeight: Int = 160,
        gap: Int = 12,
        padding: Int = 12
    ) -> OverviewLayout? {
        guard displays.count >= 2 else { return nil }
        let ordered = displays.sorted {
            if $0.frame.minX != $1.frame.minX { return $0.frame.minX < $1.frame.minX }
            if $0.frame.minY != $1.frame.minY { return $0.frame.minY < $1.frame.minY }
            return $0.display < $1.display
        }
        let aspects = ordered.map { max(0.25, min(4.0, Double($0.frame.width) / max(Double($0.frame.height), 1))) }
        let sumAspect = aspects.reduce(0, +)
        let chromeWidth = padding * 2 + gap * (ordered.count - 1)
        let availableWidth = max(64, maxWidth - chromeWidth)
        let fittedHeight = min(Double(tileHeight), Double(availableWidth) / max(sumAspect, 0.25))
        let rowHeight = max(48, Int(fittedHeight.rounded(.down)))
        var x = padding
        var tiles: [OverviewTile] = []
        tiles.reserveCapacity(ordered.count)
        for (info, aspect) in zip(ordered, aspects) {
            let tileWidth = max(32, Int((Double(rowHeight) * aspect).rounded()))
            let rect = CGRect(x: x, y: padding, width: tileWidth, height: rowHeight)
            tiles.append(OverviewTile(
                display: info.display,
                name: info.name,
                main: info.main,
                active: info.display == activeDisplay,
                cursor: info.display == cursorDisplay,
                frame: info.frame,
                rect: rect
            ))
            x += tileWidth + gap
        }
        let totalWidth = max(1, x - gap + padding)
        let totalHeight = rowHeight + padding * 2
        return OverviewLayout(width: totalWidth, height: totalHeight, tiles: tiles)
    }

    /// Composes a labeled multi-display thumbnail strip highlighting the captured (`active`) and `cursor` displays.
    static func composeOverview(images: [CGDirectDisplayID: CGImage], layout: OverviewLayout) throws -> CGImage {
        guard let context = CGContext(data: nil, width: layout.width, height: layout.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw HelperError.failed("The display overview could not be drawn.")
        }
        let canvasHeight = CGFloat(layout.height)
        context.setFillColor(CGColor(red: 0.08, green: 0.09, blue: 0.10, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: layout.width, height: layout.height))
        context.interpolationQuality = .high
        let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 11, nil)
        for tile in layout.tiles {
            let drawRect = CGRect(x: tile.rect.minX, y: canvasHeight - tile.rect.maxY, width: tile.rect.width, height: tile.rect.height)
            if let image = images[tile.display] {
                context.draw(image, in: drawRect)
            } else {
                context.setFillColor(CGColor(red: 0.16, green: 0.17, blue: 0.19, alpha: 1))
                context.fill(drawRect)
            }
            if tile.active {
                context.setStrokeColor(CGColor(red: 0, green: 0.44, blue: 0.91, alpha: 1))
                context.setLineWidth(3)
                context.stroke(drawRect.insetBy(dx: -1.5, dy: -1.5))
            }
            if tile.cursor {
                context.setStrokeColor(CGColor(red: 1, green: 0.23, blue: 0.19, alpha: 1))
                context.setLineWidth(2)
                context.stroke(drawRect.insetBy(dx: 1, dy: 1))
            }
            if !tile.active && !tile.cursor {
                context.setStrokeColor(CGColor(gray: 0.35, alpha: 1))
                context.setLineWidth(1)
                context.stroke(drawRect.insetBy(dx: 0.5, dy: 0.5))
            }
            let badgeText = "\(tile.display)\(tile.main ? " Main" : "")"
            let attr = NSAttributedString(string: badgeText, attributes: [
                NSAttributedString.Key(kCTFontAttributeName as String): font,
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1),
            ])
            let line = CTLineCreateWithAttributedString(attr)
            let textBounds = CTLineGetBoundsWithOptions(line, [])
            let pillWidth = min(drawRect.width - 8, ceil(textBounds.width) + 10)
            let pillHeight: CGFloat = 18
            if pillWidth >= 16 && drawRect.height >= pillHeight + 8 {
                let pillRect = CGRect(x: drawRect.minX + 4, y: drawRect.maxY - pillHeight - 4, width: pillWidth, height: pillHeight)
                context.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.72))
                context.fill(pillRect)
                context.saveGState()
                context.clip(to: pillRect)
                context.textMatrix = .identity
                context.textPosition = CGPoint(x: pillRect.minX + 5, y: pillRect.minY + 5)
                CTLineDraw(line, context)
                context.restoreGState()
            }
        }
        guard let image = context.makeImage() else { throw HelperError.failed("The display overview could not be drawn.") }
        return image
    }

    /// A whole display's picture (`act.screen`): `region` in the display's points, marks and a grid drawn on.
    /// Excludes Aux's own helper windows (including Slipstream's `LivePanel` HUD) across all helper PIDs.
    /// When 2+ displays are connected and `region == nil`, also captures a compact separate `overview` strip.
    static func screen(
        display: CGDirectDisplayID,
        size: CGSize,
        region: CGRect?,
        edge: Int,
        marks: [CaptureMarks.Mark],
        grid: Double?,
        overviewDisplays: [DisplayInfo] = [],
        cursorDisplay: CGDirectDisplayID? = nil
    ) throws -> JSON {
        let shown = region ?? CGRect(origin: .zero, size: size)
        let layout = region == nil ? overviewLayout(displays: overviewDisplays, activeDisplay: display, cursorDisplay: cursorDisplay) : nil
        let (image, overviewImages) = try wait("The screen could not be captured in time.") {
            let content = try await shareableForScreen()
            guard let screen = content.displays.first(where: { $0.displayID == display }) else { throw HelperError(code: "not-found", message: "No such display.") }
            let filter = contentFilter(for: screen, in: content)
            let configuration = SCStreamConfiguration()
            let native = CGFloat(filter.pointPixelScale)
            let output = Self.size(window: shown.size, edge: edge, native: native)
            if let region { configuration.sourceRect = region }
            configuration.width = output.width
            configuration.height = output.height
            configuration.scalesToFit = true
            configuration.showsCursor = true
            let primary = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            guard let layout else { return (primary, [CGDirectDisplayID: CGImage]()) }
            var thumbs: [CGDirectDisplayID: CGImage] = [display: primary]
            let otherTiles = layout.tiles.filter { $0.display != display }
            await withTaskGroup(of: (CGDirectDisplayID, CGImage?).self) { group in
                for tile in otherTiles {
                    guard let scDisplay = content.displays.first(where: { $0.displayID == tile.display }) else { continue }
                    let tileFilter = contentFilter(for: scDisplay, in: content)
                    let tileConfig = SCStreamConfiguration()
                    tileConfig.width = max(1, Int(tile.rect.width) * 2)
                    tileConfig.height = max(1, Int(tile.rect.height) * 2)
                    tileConfig.scalesToFit = true
                    tileConfig.showsCursor = true
                    group.addTask {
                        let captured = try? await SCScreenshotManager.captureImage(contentFilter: tileFilter, configuration: tileConfig)
                        return (tile.display, captured)
                    }
                }
                for await (id, captured) in group {
                    if let captured { thumbs[id] = captured }
                }
            }
            return (primary, thumbs)
        }
        let composed = try compose(image, cursor: nil, marks: marks, grid: grid, shown: shown)
        var result = try encode(composed, fresh: true, extra: [:])
        if let layout, overviewImages.count >= 2, let overviewImage = try? composeOverview(images: overviewImages, layout: layout) {
            let tileMeta: [JSON] = layout.tiles.map { tile in
                [
                    "display": Int(tile.display),
                    "name": tile.name,
                    "main": tile.main,
                    "active": tile.active,
                    "cursor": tile.cursor,
                    "frame": [Double(tile.frame.minX), Double(tile.frame.minY), Double(tile.frame.width), Double(tile.frame.height)],
                    "rect": [Int(tile.rect.minX), Int(tile.rect.minY), Int(tile.rect.width), Int(tile.rect.height)],
                ]
            }
            if let encodedOverview = try? encode(overviewImage, fresh: true, extra: ["displays": tileMeta]) {
                result["overview"] = encodedOverview
            }
        }
        return result
    }

    /// Backing scale for full-window SCK capture prior to cropping `region`: never exceeds the output scale
    /// needed by `edge` (floored at 1× so SCK always gets >= 1 px/pt), nor native/2×/maxEdge.
    static func regionCaptureScale(window: CGSize, region: CGRect, edge: Int, native: CGFloat = 2) -> CGFloat {
        let clampedEdge = CGFloat(min(max(edge, minEdge), maxEdge))
        let needed = clampedEdge / max(region.width, region.height, 1)
        let cap = CGFloat(maxEdge) / max(1, window.width, window.height)
        return min(max(native, 1), 2, max(needed, 1), cap)
    }

    private static func captureRaw(windowId: CGWindowID, pid: pid_t, edge: Int, region: CGRect?, windowSize: CGSize?) async throws -> (CGImage, CGSize) {
        if let window = known.object(forKey: NSNumber(value: windowId)), window.owningApplication?.processID == pid,
           let size = windowSize ?? AXActions.windowBounds(windowId, pid: pid)?.size,
           let image = try? await captureFullWindow(window, size: size, edge: edge, region: region) {
            return (image, size)
        }
        var content = try await shareable()
        var found = content.windows.first(where: { $0.windowID == windowId && $0.owningApplication?.processID == pid })
        if found == nil {
            content = try await shareable(fresh: true)
            found = content.windows.first(where: { $0.windowID == windowId && $0.owningApplication?.processID == pid })
        }
        guard let window = found else {
            known.removeObject(forKey: NSNumber(value: windowId))
            throw HelperError(code: "stale-target", message: "The window was closed. Take a new snapshot.")
        }
        known.setObject(window, forKey: NSNumber(value: windowId))
        let size = windowSize ?? AXActions.windowBounds(windowId, pid: pid)?.size ?? window.frame.size
        return (try await captureFullWindow(window, size: size, edge: edge, region: region), size)
    }

    private static func captureFullWindow(_ window: SCWindow, size windowSize: CGSize, edge: Int, region: CGRect?) async throws -> CGImage {
        let configuration = SCStreamConfiguration(), filter = SCContentFilter(desktopIndependentWindow: window)
        let native = CGFloat(filter.pointPixelScale)
        if let region {
            // Tiny sourceRect streams intermittently fail to start on macOS. Capture the whole window
            // at the bounded scale needed for `region` and crop in CoreGraphics before encoding.
            let scale = regionCaptureScale(window: windowSize, region: region, edge: edge, native: native)
            configuration.width = min(maxEdge, max(1, Int((windowSize.width * scale).rounded(.up))))
            configuration.height = min(maxEdge, max(1, Int((windowSize.height * scale).rounded(.up))))
        } else {
            let whole = size(window: windowSize, edge: edge, native: native)
            configuration.width = whole.width
            configuration.height = whole.height
        }
        configuration.scalesToFit = true
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    }

    /// Draw using window points, including fractional regions, so the returned image exactly matches
    /// the frame used by mac_pointer. Pre-crops the source CGImage with 4 px filter padding so
    /// CoreGraphics never resamples pixels outside the requested region.
    static func crop(_ image: CGImage, window: CGSize, region: CGRect, width: Int, height: Int) throws -> CGImage {
        try cropAndCompose(image, window: window, region: region, width: width, height: height, marks: [], grid: nil, shown: .zero)
    }

    /// Crops `region` and draws any `grid` / `marks` overlays in one CGContext pass.
    static func cropAndCompose(_ image: CGImage, window: CGSize, region: CGRect, width: Int, height: Int,
                               marks: [CaptureMarks.Mark], grid: Double?, shown: CGRect) throws -> CGImage {
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw HelperError.failed("The window region could not be captured.")
        }
        let sx = CGFloat(width) / region.width, sy = CGFloat(height) / region.height
        let pxPerPtX = CGFloat(image.width) / window.width, pxPerPtY = CGFloat(image.height) / window.height
        // Scale Lanczos-3 filter margin with downscale ratio so edge taps match full-window resampling.
        let padX = max(4, Int(ceil(4 * pxPerPtX / sx))), padY = max(4, Int(ceil(4 * pxPerPtY / sy)))
        let x0 = max(0, Int(floor(region.minX * pxPerPtX)) - padX)
        let y0 = max(0, Int(floor(region.minY * pxPerPtY)) - padY)
        let x1 = min(image.width, Int(ceil(region.maxX * pxPerPtX)) + padX)
        let y1 = min(image.height, Int(ceil(region.maxY * pxPerPtY)) + padY)
        let worthPreCrop = x1 > x0 && y1 > y0 && (x1 - x0) * (y1 - y0) * 2 < image.width * image.height
        context.interpolationQuality = .high
        if worthPreCrop, let sub = image.cropping(to: CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)) {
            context.draw(sub, in: CGRect(
                x: (CGFloat(x0) / pxPerPtX - region.minX) * sx,
                y: (region.maxY - CGFloat(y1) / pxPerPtY) * sy,
                width: (CGFloat(x1 - x0) / pxPerPtX) * sx,
                height: (CGFloat(y1 - y0) / pxPerPtY) * sy
            ))
        } else {
            context.draw(image, in: CGRect(x: -region.minX * sx, y: (region.maxY - window.height) * sy,
                                           width: window.width * sx, height: window.height * sy))
        }
        if !marks.isEmpty || grid != nil {
            drawOverlays(in: context, pixels: CGSize(width: width, height: height), cursor: nil, marks: marks, grid: grid, shown: shown)
        }
        guard let composed = context.makeImage() else { throw HelperError.failed("The window region could not be captured.") }
        return composed
    }
}
