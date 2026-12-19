import CoreGraphics
import CoreText
import Foundation

/// Marks on a picture for the model (`act.capture` with `marks`): each named control gets an outlined box
/// and its label on a small tag, so the agent can name what it sees by the ref it already has. The parsing
/// and the layout are pure; only `draw` touches CoreGraphics and CoreText (never CoreImage, Metal or
/// Vision, which the actuation role's sandbox aborts on).
enum CaptureMarks {
    /// A control to mark: its label and its box in window points from the window's top-left.
    struct Mark: Equatable {
        let label: String
        let box: CGRect
    }

    /// A mark as drawn, in picture pixels from the picture's top-left: its box (the part inside the
    /// picture) and its tag.
    struct Placed: Equatable {
        let label: String
        let box: CGRect
        let tag: CGRect
    }

    /// Bounds against a malformed command, not a cap on a busy window (were 60 marks and 6-letter labels until protocol 6).
    static let most = 10_000, labelLength = 16

    /// `[[label, x, y, width, height], …]`: 1 to 10,000 marks, the label 1 to 16 ASCII letters or digits, the
    /// box finite window points with a size. nil when the command has no marks.
    static func parse(_ raw: Any?) throws -> [Mark]? {
        guard let raw else { return nil }
        let usage = HelperError.usage("marks takes 1 to \(most) [label, x, y, width, height] entries, each label 1 to \(labelLength) letters or digits")
        guard let entries = raw as? [Any], (1...most).contains(entries.count) else { throw usage }
        return try entries.map { entry in
            guard let fields = entry as? [Any], fields.count == 5, let label = fields[0] as? String, (1...labelLength).contains(label.utf8.count),
                  label.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) }) else { throw usage }
            let numbers = fields.dropFirst().compactMap { field -> Double? in
                // A JSON true is an NSNumber too.
                guard let number = field as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
                return number.doubleValue
            }
            guard numbers.count == 4,
                  numbers[0] >= -100_000, numbers[0] <= 100_000,
                  numbers[1] >= -100_000, numbers[1] <= 100_000,
                  numbers[2] > 0, numbers[2] <= 100_000,
                  numbers[3] > 0, numbers[3] <= 100_000 else { throw usage }
            return Mark(label: label, box: CGRect(x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3]))
        }
    }

    /// The label's height in picture pixels: 11 at one pixel a point, growing with a sharper picture and
    /// never smaller, so it reads the same on a standard display, a Retina one and a scaled-down window.
    static func fontSize(scale: CGFloat) -> CGFloat { max(11, (11 * scale).rounded()) }

    /// The outline's width in picture pixels.
    static func lineWidth(scale: CGFloat) -> CGFloat { max(2, (1.5 * scale).rounded()) }

    /// Where each mark goes on a picture of `region` (window points) that is `pixels` in size. A box wholly
    /// outside the picture is left out and one partly inside is clipped. `tagSize` is a label's whole tag.
    ///
    /// A tag sits at its box's top-left corner: above it where that is free, else below it, inside it,
    /// or beside it. The place chosen is the one that covers least: never another tag while any place
    /// avoids it, then as few other boxes as it can, then as little of its own box.
    static func layout(_ marks: [Mark], region: CGRect, pixels: CGSize, tagSize: (String) -> CGSize) -> [Placed] {
        guard region.width > 0, region.height > 0, pixels.width > 0, pixels.height > 0 else { return [] }
        let sx = pixels.width / region.width, sy = pixels.height / region.height, picture = CGRect(origin: .zero, size: pixels)
        let boxes: [(label: String, box: CGRect)] = marks.compactMap { mark in
            let box = CGRect(x: (mark.box.minX - region.minX) * sx, y: (mark.box.minY - region.minY) * sy, width: mark.box.width * sx, height: mark.box.height * sy)
                .intersection(picture)
            guard !box.isNull, box.width > 0, box.height > 0 else { return nil }
            return (mark.label, box.integral.intersection(picture))
        }
        // O(N) spatial hash grid for fast collision counting up to 10,000 marks while preserving exact cost semantics.
        struct Cell: Hashable { let cx: Int; let cy: Int }
        let cellSize: CGFloat = 64
        func cells(for rect: CGRect) -> (ClosedRange<Int>, ClosedRange<Int>) {
            let x0 = Int(floor(rect.minX / cellSize)), x1 = Int(floor(max(rect.minX, rect.maxX - 0.001) / cellSize))
            let y0 = Int(floor(rect.minY / cellSize)), y1 = Int(floor(max(rect.minY, rect.maxY - 0.001) / cellSize))
            return (x0...x1, y0...y1)
        }
        var boxGrid: [Cell: [Int]] = [:]
        var largeBoxes: [Int] = []
        for (i, entry) in boxes.enumerated() {
            let (xr, yr) = cells(for: entry.box)
            if (xr.upperBound - xr.lowerBound + 1) * (yr.upperBound - yr.lowerBound + 1) > 64 {
                largeBoxes.append(i)
            } else {
                for cx in xr { for cy in yr { boxGrid[Cell(cx: cx, cy: cy), default: []].append(i) } }
            }
        }
        var tagGrid: [Cell: [Int]] = [:]
        var boxStamp = Array(repeating: 0, count: boxes.count)
        var tagStamp = Array(repeating: 0, count: boxes.count)
        var currentStamp = 0

        var placed: [Placed] = []
        placed.reserveCapacity(boxes.count)
        for (index, (label, box)) in boxes.enumerated() {
            let size = tagSize(label)
            let places = [CGPoint(x: box.minX, y: box.minY - size.height), CGPoint(x: box.minX, y: box.maxY), CGPoint(x: box.minX, y: box.minY),
                          CGPoint(x: box.maxX, y: box.minY), CGPoint(x: box.minX - size.width, y: box.minY)]
            // A tag larger than the picture can't fit anywhere: it goes at its box's corner, pulled inside.
            let fits = places.map { CGRect(origin: $0, size: size) }.filter(picture.contains)
            let inside = CGRect(x: min(max(box.minX, 0), max(0, pixels.width - size.width)), y: min(max(box.minY, 0), max(0, pixels.height - size.height)),
                                width: size.width, height: size.height)
            func cost(_ tag: CGRect, _ order: Int) -> CGFloat {
                currentStamp += 1
                let stamp = currentStamp
                let (xr, yr) = cells(for: tag)
                var onTags = 0, onBoxes = 0
                for cx in xr {
                    for cy in yr {
                        let key = Cell(cx: cx, cy: cy)
                        if let tList = tagGrid[key] {
                            for ti in tList where tagStamp[ti] != stamp {
                                tagStamp[ti] = stamp
                                if placed[ti].tag.intersects(tag) { onTags += 1 }
                            }
                        }
                        if let bList = boxGrid[key] {
                            for bi in bList where bi != index && boxStamp[bi] != stamp {
                                boxStamp[bi] = stamp
                                if boxes[bi].box.intersects(tag) { onBoxes += 1 }
                            }
                        }
                    }
                }
                for bi in largeBoxes where bi != index && boxStamp[bi] != stamp {
                    boxStamp[bi] = stamp
                    if boxes[bi].box.intersects(tag) { onBoxes += 1 }
                }
                let own = box.intersection(tag), covered = own.isNull ? 0 : own.width * own.height / max(1, box.width * box.height)
                return CGFloat(onTags) * 1000 + CGFloat(onBoxes) * 10 + min(1, covered) * 20 + CGFloat(order)
            }
            let tag = fits.enumerated().min { cost($0.element, $0.offset) < cost($1.element, $1.offset) }?.element ?? inside
            let placedIndex = placed.count
            placed.append(Placed(label: label, box: box, tag: tag))
            let (txr, tyr) = cells(for: tag)
            for cx in txr { for cy in tyr { tagGrid[Cell(cx: cx, cy: cy), default: []].append(placedIndex) } }
        }
        return placed
    }

    /// One strong colour that app interfaces rarely use, with a dark edge so it reads on light and on dark.
    /// Given in the picture's own colour space, so the picture holds exactly these values.
    private static let space = CGColorSpaceCreateDeviceRGB()
    private static let colour = CGColor(colorSpace: space, components: [0.93, 0, 0.55, 1])!, edge = CGColor(colorSpace: space, components: [0, 0, 0, 0.6])!
    private static let white = CGColor(colorSpace: space, components: [1, 1, 1, 1])!

    private static func line(_ label: String, size: CGFloat) -> CTLine {
        let font = CTFontCreateUIFontForLanguage(.emphasizedSystem, size, nil) ?? CTFontCreateWithName("Helvetica-Bold" as CFString, size, nil)
        let text = NSAttributedString(string: label, attributes: [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): white,
        ])
        return CTLineCreateWithAttributedString(text)
    }

    /// The picture with the marks drawn on it. `region` is what the picture shows, in window points.
    /// nil when the picture can't be redrawn; an empty layout gives the picture back as it is.
    static func draw(_ marks: [Mark], on image: CGImage, region: CGRect) -> CGImage? {
        guard region.width > 0 else { return nil }
        guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        context.translateBy(x: 0, y: CGFloat(image.height))
        context.scaleBy(x: 1, y: -1)
        guard draw(marks, in: context, pixels: CGSize(width: image.width, height: image.height), region: region) else { return image }
        return context.makeImage()
    }

    /// Draws the marks into a context already in picture pixels with a top-left origin (`WindowCapture`'s one pass).
    /// → whether any mark fell on the picture.
    @discardableResult
    static func draw(_ marks: [Mark], in context: CGContext, pixels: CGSize, region: CGRect) -> Bool {
        guard region.width > 0 else { return false }
        let width = pixels.width, height = pixels.height, scale = width / region.width
        let size = fontSize(scale: scale), stroke = lineWidth(scale: scale), padX = (size * 0.3).rounded(), padY = (size * 0.12).rounded()
        var lines: [String: (line: CTLine, width: CGFloat, ascent: CGFloat, descent: CGFloat)] = [:]
        func measured(_ label: String) -> (line: CTLine, width: CGFloat, ascent: CGFloat, descent: CGFloat) {
            if let known = lines[label] { return known }
            let made = line(label, size: size)
            var ascent: CGFloat = 0, descent: CGFloat = 0
            let width = CGFloat(CTLineGetTypographicBounds(made, &ascent, &descent, nil))
            lines[label] = (made, width, ascent, descent)
            return lines[label]!
        }
        let placed = layout(marks, region: region, pixels: CGSize(width: width, height: height)) { label in
            let text = measured(label)
            return CGSize(width: text.width.rounded(.up) + padX * 2, height: (text.ascent + text.descent).rounded(.up) + padY * 2)
        }
        guard !placed.isEmpty else { return false }
        context.saveGState()
        defer { context.restoreGState() }
        // Every outline first, then every tag, so no outline crosses a label. An outline runs just outside
        // its control, which stays whole.
        for mark in placed {
            let outline = mark.box.insetBy(dx: -stroke / 2, dy: -stroke / 2)
            context.setStrokeColor(edge)
            context.setLineWidth(stroke + 2)
            context.stroke(outline)
            context.setStrokeColor(colour)
            context.setLineWidth(stroke)
            context.stroke(outline)
        }
        // Text is drawn bottom-up; in this top-down space its own matrix turns it upright again.
        context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        for mark in placed {
            let text = measured(mark.label), radius = (size * 0.2).rounded()
            let shape = CGPath(roundedRect: mark.tag, cornerWidth: radius, cornerHeight: radius, transform: nil)
            context.addPath(shape)
            context.setFillColor(colour)
            context.fillPath()
            context.addPath(shape)
            context.setStrokeColor(edge)
            context.setLineWidth(1)
            context.strokePath()
            context.textPosition = CGPoint(x: mark.tag.minX + padX, y: mark.tag.minY + padY + text.ascent.rounded())
            CTLineDraw(text.line, context)
        }
        return true
    }

    /// Picture-pixel coordinates for `drawGrid`: lines step by `every` pixels starting at 0, so labels match
    /// `frameId` picture pixels 1:1 on both 1x and 2x Retina displays and cropped regions. Pure, so it is unit-tested.
    static func gridLines(every: Double, pixels: CGSize) -> (xs: [Double], ys: [Double]) {
        guard every > 0, pixels.width > 0, pixels.height > 0 else { return ([], []) }
        var xs: [Double] = [], ys: [Double] = []
        var px = 0.0
        while px <= Double(pixels.width) { xs.append(px); px += every }
        var py = 0.0
        while py <= Double(pixels.height) { ys.append(py); py += every }
        return (xs, ys)
    }

    /// A ruler grid over the picture (`grid`, protocol 6): lines every `every` picture pixels labelled in exact
    /// `frameId` picture pixel coordinates along top, left, and subtle interior intersection ticks so pointing on
    /// Retina 2x displays and large canvases never suffers a 2x scale mismatch or edge-extrapolation drift.
    static func drawGrid(every: Double, in context: CGContext, pixels: CGSize, region: CGRect) {
        guard every > 0, region.width > 0, region.height > 0, pixels.width > 0, pixels.height > 0 else { return }
        let sx = pixels.width / region.width, size = fontSize(scale: sx) * 0.85
        let lineColour = CGColor(colorSpace: space, components: [0, 0.75, 0.95, 0.55])!
        let labelColour = CGColor(colorSpace: space, components: [0, 0.35, 0.55, 0.9])!
        let tickColour = CGColor(colorSpace: space, components: [0, 0.35, 0.55, 0.58])!
        let (xs, ys) = gridLines(every: every, pixels: pixels)
        context.saveGState()
        defer { context.restoreGState() }
        context.setLineWidth(max(1, sx * 0.5))
        context.setStrokeColor(lineColour)
        context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        func drawBadge(_ textString: String, at point: CGPoint, fontSize: CGFloat, background: CGColor) {
            let text = line(textString, size: fontSize)
            var ascent: CGFloat = 0, descent: CGFloat = 0
            let width = CGFloat(CTLineGetTypographicBounds(text, &ascent, &descent, nil))
            let rect = CGRect(x: point.x, y: point.y, width: width + 4, height: ascent + descent + 2)
            guard rect.maxX <= pixels.width + 2, rect.maxY <= pixels.height + 2 else { return }
            context.setFillColor(background)
            context.fill(rect)
            context.textPosition = CGPoint(x: point.x + 2, y: point.y + 1 + ascent)
            CTLineDraw(text, context)
        }
        for px in xs {
            let x = CGFloat(px)
            context.strokeLineSegments(between: [CGPoint(x: x, y: 0), CGPoint(x: x, y: pixels.height)])
            if x < pixels.width - size { drawBadge(String(Int(px.rounded())), at: CGPoint(x: x + 1, y: 1), fontSize: size, background: labelColour) }
        }
        for py in ys {
            let y = CGFloat(py)
            context.strokeLineSegments(between: [CGPoint(x: 0, y: y), CGPoint(x: pixels.width, y: y)])
            if y > size * 2, y < pixels.height - size { drawBadge(String(Int(py.rounded())), at: CGPoint(x: 1, y: y + 1), fontSize: size, background: labelColour) }
        }
        // Subtle interior intersection coordinate ticks on roomy grids (>= 40px) so mid-canvas points stay dead accurate.
        if every >= 40 {
            let tickFont = max(9, size * 0.72)
            let stride = every >= 100 ? 1 : 2
            for (xi, px) in xs.enumerated() where xi > 0 && xi % stride == 0 {
                for (yi, py) in ys.enumerated() where yi > 0 && yi % stride == 0 {
                    let x = CGFloat(px), y = CGFloat(py)
                    guard x > size * 3, y > size * 2.5, x < pixels.width - size * 4, y < pixels.height - size * 1.5 else { continue }
                    drawBadge("\(Int(px.rounded())),\(Int(py.rounded()))", at: CGPoint(x: x + 2, y: y + 2), fontSize: tickFont, background: tickColour)
                }
            }
        }
    }
}
