import SwiftUI

/// SVG created with Arrow, by QuiverAI (https://quiver.ai).
/// The canonical Aux arch mark (`assets/brand/arch-mark.svg`), both paths, drawn in its
/// own 80-unit box so the brand's margins are kept at every size.
struct ArchMark: Shape {
    enum Part { case both, arch, peak }
    var part: Part = .both

    static let archPath = "m40.02 10.25c-17.45 0-31.34 15.33-31.34 33.27v21c0 2.47 2.51 3.44 4.6 2.1 7.21-5.48 11.98-15.6 11.98-25.54v-0.81c0-8.41 6.94-14.73 14.73-14.73 7.8 0 14.7 6.69 14.7 14.73v0.81c0 10.31 4.89 20.08 11.99 25.53 2.07 1.38 4.56 0.39 4.56-2l-0.15-20.46c0-19.06-13.61-33.9-31.07-33.9z"
    static let peakPath = "m50.38 52.49-7.44-12.09c-0.62-1.08-1.79-1.67-2.99-1.67s-2.37 0.71-3.01 1.77l-7.35 12.02c-0.7 1.2-0.35 2.87 0.84 3.79 1.14 0.8 2.74 0.5 3.78-0.38 1.87-1.62 3.73-2.8 5.71-2.8 2.11 0 4.07 1.24 5.88 2.8 1.09 0.88 2.57 1.18 3.78 0.43 1.24-0.81 1.5-2.56 0.8-3.87z"

    private static let arch = SVGPath.parse(archPath)
    private static let peak = SVGPath.parse(peakPath)

    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let scale = side / 80
        let transform = CGAffineTransform(translationX: rect.midX - side / 2, y: rect.midY - side / 2).scaledBy(x: scale, y: scale)
        var result = Path()
        if part != .peak { result.addPath(Self.arch, transform: transform) }
        if part != .arch { result.addPath(Self.peak, transform: transform) }
        return result
    }
}

/// SVG path data as a SwiftUI path: every command (M L H V C S Q T A Z, absolute or relative),
/// numbers packed the way minifiers write them (`.5.5`, `1-2`, `1e-5`), and arc flags written
/// without separators (`a1 1 0 01 2 0`).
enum SVGPath {
    static func parse(_ data: String) -> Path {
        var scanner = PathScanner(data)
        var path = Path()
        var current = CGPoint.zero
        var start = CGPoint.zero
        var lastCubic: CGPoint?
        var lastQuad: CGPoint?
        var command: UInt8?

        while true {
            scanner.skipSeparators()
            guard let next = scanner.peek() else { break }
            if PathScanner.isCommand(next) {
                command = next
                scanner.advance()
            }
            guard let op = command else { break }
            let relative = op >= UInt8(ascii: "a")
            let origin = relative ? current : .zero
            func point() -> CGPoint? {
                guard let x = scanner.number(), let y = scanner.number() else { return nil }
                return CGPoint(x: origin.x + x, y: origin.y + y)
            }
            func reflected(_ control: CGPoint?) -> CGPoint {
                control.map { CGPoint(x: 2 * current.x - $0.x, y: 2 * current.y - $0.y) } ?? current
            }
            var cubic: CGPoint?
            var quad: CGPoint?
            switch Character(Unicode.Scalar(op | 0x20)) {
            case "m":
                guard let p = point() else { return path }
                path.move(to: p)
                current = p
                start = p
                command = relative ? UInt8(ascii: "l") : UInt8(ascii: "L")
            case "l":
                guard let p = point() else { return path }
                path.addLine(to: p)
                current = p
            case "h":
                guard let x = scanner.number() else { return path }
                current.x = (relative ? current.x : 0) + x
                path.addLine(to: current)
            case "v":
                guard let y = scanner.number() else { return path }
                current.y = (relative ? current.y : 0) + y
                path.addLine(to: current)
            case "c":
                guard let c1 = point(), let c2 = point(), let p = point() else { return path }
                path.addCurve(to: p, control1: c1, control2: c2)
                cubic = c2
                current = p
            case "s":
                let c1 = reflected(lastCubic)
                guard let c2 = point(), let p = point() else { return path }
                path.addCurve(to: p, control1: c1, control2: c2)
                cubic = c2
                current = p
            case "q":
                guard let c = point(), let p = point() else { return path }
                path.addQuadCurve(to: p, control: c)
                quad = c
                current = p
            case "t":
                let c = reflected(lastQuad)
                guard let p = point() else { return path }
                path.addQuadCurve(to: p, control: c)
                quad = c
                current = p
            case "a":
                guard let rx = scanner.number(), let ry = scanner.number(), let rotation = scanner.number(),
                      let large = scanner.flag(), let sweep = scanner.flag(), let p = point()
                else { return path }
                addArc(to: &path, from: current, to: p, radii: CGSize(width: rx, height: ry), rotation: rotation, large: large, sweep: sweep)
                current = p
            case "z":
                path.closeSubpath()
                current = start
                // Numbers can't follow Z; the next thing must be a command.
                command = nil
            default:
                return path
            }
            lastCubic = cubic
            lastQuad = quad
        }
        return path
    }

    /// An SVG transform list (`translate`, `scale`, `rotate`, `matrix`), applied right to left as SVG does.
    static func transform(_ list: String) -> CGAffineTransform {
        var result = CGAffineTransform.identity
        for match in list.matches(of: /([a-zA-Z]+)\s*\(([^)]*)\)/) {
            var scanner = PathScanner(String(match.output.2))
            var values: [CGFloat] = []
            while let value = scanner.number() { values.append(value) }
            let first = values.first ?? 0
            let second = values.count > 1 ? values[1] : nil
            switch match.output.1 {
            case "translate":
                result = result.translatedBy(x: first, y: second ?? 0)
            case "scale":
                result = result.scaledBy(x: values.first ?? 1, y: second ?? values.first ?? 1)
            case "rotate":
                let center = values.count == 3 ? CGPoint(x: values[1], y: values[2]) : .zero
                result = result.translatedBy(x: center.x, y: center.y)
                    .rotated(by: first * .pi / 180)
                    .translatedBy(x: -center.x, y: -center.y)
            case "matrix" where values.count == 6:
                result = CGAffineTransform(a: values[0], b: values[1], c: values[2], d: values[3], tx: values[4], ty: values[5]).concatenating(result)
            default:
                break
            }
        }
        return result
    }

    /// An elliptical arc as cubic curves, one per quarter turn at most (SVG 1.1 appendix F.6).
    private static func addArc(to path: inout Path, from p0: CGPoint, to p1: CGPoint, radii: CGSize, rotation: CGFloat, large: Bool, sweep: Bool) {
        guard p0 != p1 else { return }
        var rx = abs(radii.width), ry = abs(radii.height)
        guard rx > 0, ry > 0 else {
            path.addLine(to: p1)
            return
        }
        let phi = rotation * .pi / 180
        let cosPhi = cos(phi), sinPhi = sin(phi)
        let dx = (p0.x - p1.x) / 2, dy = (p0.y - p1.y) / 2
        let x1 = cosPhi * dx + sinPhi * dy
        let y1 = -sinPhi * dx + cosPhi * dy
        // Radii too small to reach the end point grow just enough to.
        let lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry)
        if lambda > 1 {
            rx *= lambda.squareRoot()
            ry *= lambda.squareRoot()
        }
        let numerator = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1
        let denominator = rx * rx * y1 * y1 + ry * ry * x1 * x1
        var factor = denominator > 0 ? max(0, numerator / denominator).squareRoot() : 0
        if large == sweep { factor = -factor }
        let cx1 = factor * rx * y1 / ry
        let cy1 = -factor * ry * x1 / rx
        let center = CGPoint(x: cosPhi * cx1 - sinPhi * cy1 + (p0.x + p1.x) / 2, y: sinPhi * cx1 + cosPhi * cy1 + (p0.y + p1.y) / 2)

        func angle(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat {
            atan2(ux * vy - uy * vx, ux * vx + uy * vy)
        }
        let start = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry)
        var delta = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry)
        if !sweep, delta > 0 { delta -= 2 * .pi }
        if sweep, delta < 0 { delta += 2 * .pi }

        func point(_ t: CGFloat) -> CGPoint {
            CGPoint(x: center.x + rx * cos(t) * cosPhi - ry * sin(t) * sinPhi, y: center.y + rx * cos(t) * sinPhi + ry * sin(t) * cosPhi)
        }
        func tangent(_ t: CGFloat) -> CGPoint {
            CGPoint(x: -rx * sin(t) * cosPhi - ry * cos(t) * sinPhi, y: -rx * sin(t) * sinPhi + ry * cos(t) * cosPhi)
        }
        let segments = max(1, Int((abs(delta) / (.pi / 2)).rounded(.up)))
        let step = delta / CGFloat(segments)
        let k = 4 / 3 * tan(step / 4)
        var t = start
        for index in 0..<segments {
            let next = t + step
            let a = point(t), da = tangent(t), db = tangent(next)
            let b = index == segments - 1 ? p1 : point(next)
            path.addCurve(to: b, control1: CGPoint(x: a.x + k * da.x, y: a.y + k * da.y), control2: CGPoint(x: b.x - k * db.x, y: b.y - k * db.y))
            t = next
        }
    }
}

/// Reads path data a byte at a time, so numbers and flags split exactly where SVG says they do.
private struct PathScanner {
    private let bytes: [UInt8]
    private var index = 0

    init(_ text: String) { bytes = Array(text.utf8) }

    static func isCommand(_ byte: UInt8) -> Bool {
        "MmLlHhVvCcSsQqTtAaZz".utf8.contains(byte)
    }

    func peek() -> UInt8? { index < bytes.count ? bytes[index] : nil }

    mutating func advance() { index += 1 }

    mutating func skipSeparators() {
        while let byte = peek(), byte == 0x20 || byte == 0x2C || byte == 0x09 || byte == 0x0A || byte == 0x0D { index += 1 }
    }

    mutating func number() -> CGFloat? {
        skipSeparators()
        let begin = index
        if let sign = peek(), sign == UInt8(ascii: "-") || sign == UInt8(ascii: "+") { index += 1 }
        var digits = false, dot = false
        while let byte = peek() {
            if Self.isDigit(byte) {
                digits = true
                index += 1
            } else if byte == UInt8(ascii: "."), !dot {
                dot = true
                index += 1
            } else {
                break
            }
        }
        if digits, let e = peek(), e == UInt8(ascii: "e") || e == UInt8(ascii: "E") {
            var look = index + 1
            if look < bytes.count, bytes[look] == UInt8(ascii: "-") || bytes[look] == UInt8(ascii: "+") { look += 1 }
            if look < bytes.count, Self.isDigit(bytes[look]) {
                index = look
                while let byte = peek(), Self.isDigit(byte) { index += 1 }
            }
        }
        guard digits, let value = Double(String(decoding: bytes[begin..<index], as: UTF8.self)) else {
            index = begin
            return nil
        }
        return CGFloat(value)
    }

    /// An arc flag is a single 0 or 1, which may run straight into the next number.
    mutating func flag() -> Bool? {
        skipSeparators()
        guard let byte = peek(), byte == UInt8(ascii: "0") || byte == UInt8(ascii: "1") else { return nil }
        index += 1
        return byte == UInt8(ascii: "1")
    }

    private static func isDigit(_ byte: UInt8) -> Bool { byte >= 0x30 && byte <= 0x39 }
}

/// The mark drawn in, then filled: used on launch, onboarding and pairing success.
struct ArchMarkReveal: View {
    var color: Color = .white
    var lineWidth: CGFloat = 1.6
    var delay: Double = 0.1
    var onFinish: (() -> Void)?

    @State private var trace: CGFloat = 0
    @State private var fill: Double = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            ArchMark().fill(color.opacity(fill))
            ArchMark()
                .trim(from: 0, to: trace)
                .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round))
                .opacity(1 - fill * 0.9)
        }
        .task {
            if reduceMotion {
                trace = 1
                fill = 1
                onFinish?()
                return
            }
            try? await Task.sleep(for: .seconds(delay))
            withAnimation(.easeInOut(duration: 0.95)) { trace = 1 }
            try? await Task.sleep(for: .seconds(0.75))
            withAnimation(.easeOut(duration: 0.45)) { fill = 1 }
            try? await Task.sleep(for: .seconds(0.25))
            onFinish?()
        }
        .accessibilityHidden(true)
    }
}

#Preview {
    ArchMarkReveal().frame(width: 160, height: 160).padding().background(.black)
}
