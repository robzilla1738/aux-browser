import AuxRemote
import SwiftUI

/// The presets and paint settings are shared with the Mac. The text remains
/// opaque even when the owner chooses a translucent background.
private struct WidgetPaint {
    let widget: MacWidget
    let palette: AuxPalette
    private let automatic: Bool
    private let preset: String
    private let colors: (base: UInt32, light: UInt32, ink: UInt32, tint: UInt32)

    init(widget: MacWidget, palette: AuxPalette) {
        self.widget = widget
        self.palette = palette
        let defaults = ["clock": "orchid", "metric": "lime", "trend": "glacier", "weather": "glacier",
                        "list": "ink", "text": "pearl", "blocks": "ember"]
        let choice = widget.appearance["preset"]?.string ?? "auto"
        automatic = widget.usesAutomaticPalette
        preset = choice == "auto" ? defaults[widget.kind] ?? "plain" : choice
        colors = switch preset {
        case "orchid": (0x391147, 0xff92ef, 0xfff6ff, 0xffc5fa)
        case "lime": (0x0c170f, 0xdbff42, 0xfbfff2, 0xccfa7f)
        case "glacier": (0x123051, 0x65caff, 0xf3fcff, 0xa4e9ff)
        case "ember": (0x64121b, 0xff914b, 0xfff8ef, 0xffd3ac)
        case "ink": (0x101524, 0x384763, 0xf3f6ff, 0xaec8ff)
        case "pearl": (0xf8f5f1, 0xdcd6ef, 0x272538, 0x534473)
        default: (0x27282a, 0x404245, 0xffffff, 0x99c2ff)
        }
    }

    private var options: JSONValue { widget.appearance }
    private func color(_ value: JSONValue?) -> Color? {
        guard let hex = value?.string, hex.hasPrefix("#"), hex.count == 7,
              let rgb = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        return Color(rgb: rgb)
    }
    private var fill: String {
        if let fill = options["fill"]?.string, fill != "default" { return fill }
        if automatic || preset == "plain" { return "plain" }
        return ["ink", "pearl"].contains(preset) ? "gradient" : "glow"
    }
    var radius: Double {
        if let radius = options["radius"]?.double { return radius }
        if automatic { return 18 }
        return preset == "plain" ? 16 : 26
    }
    var dense: Bool { widget.record["density"]?.string == "compact" }
    var padding: Double { options["padding"]?.double ?? (dense ? 10 : 16) }
    var scale: Double { (options["textScale"]?.double ?? 100) / 100 }
    private var numericWeight: Int { options["weight"]?.int ?? (automatic ? 550 : 500) }
    var weight: Font.Weight {
        let weights: [Font.Weight] = [.ultraLight, .thin, .light, .regular, .medium, .semibold, .bold, .heavy, .black]
        return weights[min(max(numericWeight / 100, 1), weights.count) - 1]
    }
    var design: Font.Design {
        switch widget.record["font"]?.string {
        case "mono": .monospaced
        case "serif": .serif
        default: .default
        }
    }
    var alignment: HorizontalAlignment {
        switch options["align"]?.string {
        case "center": .center
        case "end": .trailing
        case "start": .leading
        default: widget.kind == "metric" && preset != "plain" ? .center : .leading
        }
    }
    var foreground: Color { color(options["foreground"]) ?? (adaptive ? palette.ink : Color(rgb: colors.ink)) }
    var valueColor: Color { color(widget.record["accent"]) ?? foreground }
    var positiveChange: Color {
        if automatic, widget.record["accent"]?.string == nil {
            return Color(rgb: palette.isDark ? 0x89debd : 0x13684c)
        }
        return accent
    }
    var accent: Color {
        if let custom = color(widget.record["accent"]) { return custom }
        if automatic {
            if widget.kind == "trend" { return Color(rgb: palette.isDark ? 0x8ed5ef : 0x216b92) }
            if widget.kind == "weather", let code = widget.data["code"]?.int, (0...2).contains(code),
               widget.data["night"]?.bool != true {
                return Color(rgb: palette.isDark ? 0xf8c969 : 0x9c6005)
            }
        }
        if adaptive || options["foreground"] != nil || options["background"] != nil || options["secondary"] != nil {
            return foreground
        }
        return Color(rgb: colors.tint)
    }
    var border: Color {
        if let custom = color(options["borderColor"]) { return custom }
        if automatic { return palette.ink.opacity(0.08) }
        if fill == "transparent" { return .clear }
        if adaptive { return palette.hairline }
        return preset == "pearl" ? Color(rgb: 0xd4ccdd).opacity(0.66) : .white.opacity(0.22)
    }
    var borderWidth: Double { options["borderWidth"]?.double ?? (fill == "transparent" ? 0 : 1) }
    private var adaptive: Bool { fill == "transparent" || fill == "plain" }
    private var secondary: Color { color(options["secondary"]) ?? Color(rgb: colors.light) }
    var shadow: (color: Color, radius: CGFloat, y: CGFloat) {
        switch options["shadow"]?.string ?? (preset == "plain" && !automatic ? "none" : "soft") {
        case "glow": (secondary.opacity(0.32), 10, 3)
        case "none": (.clear, 0, 0)
        case "lifted": (.black.opacity(0.20), 9, 8)
        default: (fill == "transparent" ? .clear : .black.opacity(0.14), 2, 1)
        }
    }

    /// Resolve the validated native colors before crossing the WebKit boundary.
    /// Never interpolate arbitrary spec text into a style element.
    var documentStyle: String {
        func css(_ color: Color) -> String {
            let rgba = color.resolve(in: EnvironmentValues())
            return "rgb(\(Int(rgba.red * 255)) \(Int(rgba.green * 255)) \(Int(rgba.blue * 255)))"
        }
        let font = design == .serif ? "Georgia,serif" : design == .monospaced ? "monospace" : "-apple-system,sans-serif"
        let align = alignment == .center ? "center" : alignment == .trailing ? "end" : "start"
        return """
        <style>:root{color-scheme:\(palette.isDark ? "dark" : "light");--widget-accent:\(css(accent))}
        body{margin:0;color:\(css(foreground));font:\(numericWeight) \(14 * scale)px \(font);text-align:\(align)}
        </style>
        """
    }

    @ViewBuilder var background: some View {
        let base = color(options["background"]) ?? Color(rgb: colors.base)
        let angle = (options["angle"]?.double ?? 145) * .pi / 180
        let start = UnitPoint(x: 0.5 - sin(angle) / 2, y: 0.5 + cos(angle) / 2)
        let end = UnitPoint(x: 1 - start.x, y: 1 - start.y)
        Group {
            switch fill {
            case "transparent": Color.clear
            case "plain": palette.card
            case "solid": base
            case "gradient":
                LinearGradient(stops: [.init(color: base, location: 0.06), .init(color: secondary, location: 1)],
                               startPoint: start, endPoint: end)
            default:
                // Use the desktop paint stack: two bright edge ellipses, then
                // the opaque reading area over the middle of the card.
                let centered = widget.kind == "metric" && alignment == .center
                let x = centered || preset == "orchid" ? 0.5 : 0.61
                let y = centered ? 0.5 : 0.39
                GeometryReader { geometry in
                    let size = geometry.size
                    LinearGradient(stops: [.init(color: secondary, location: 0), .init(color: base, location: 0.42),
                                           .init(color: secondary, location: 0.92)], startPoint: start, endPoint: end)
                    EllipticalGradient(colors: [secondary, .clear], endRadiusFraction: 0.5)
                        .scaleEffect(x: 1.96, y: 1.36)
                        .position(x: size.width / 2, y: -size.height * 0.19)
                    EllipticalGradient(colors: [secondary, .clear], endRadiusFraction: 0.5)
                        .scaleEffect(x: 1.68, y: 1.30)
                        .position(x: size.width / 2, y: size.height * 1.05)
                    EllipticalGradient(stops: [.init(color: base, location: centered ? 0.30 : 0.14),
                                               .init(color: base.opacity(0.74), location: 0.57),
                                               .init(color: .clear, location: centered ? 0.78 : 0.90)], endRadiusFraction: 0.5)
                        .scaleEffect(x: x * sqrt(8), y: (1 - y) * sqrt(8))
                        .position(x: size.width * x, y: size.height * y)
                }
            }
        }
        .opacity((options["opacity"]?.double ?? 100) / 100)
    }
}

struct MacWidgetCard: View {
    let widget: MacWidget
    let owner: MacSpaceOwner
    var compact = false
    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .title) private var valueSize = 32
    @ScaledMetric(relativeTo: .body) private var bodySize = 15
    private var paint: WidgetPaint { WidgetPaint(widget: widget, palette: palette) }

    private func font(size: CGFloat) -> Font {
        let scaled = size * paint.scale
        switch paint.design {
        case .monospaced: return .custom("GeistMono-Regular", fixedSize: scaled).weight(paint.weight)
        case .serif: return .custom("Georgia", fixedSize: scaled).weight(paint.weight)
        default: return .custom("Geist-Regular", fixedSize: scaled).weight(paint.weight)
        }
    }

    private var centeredMetric: Bool { widget.kind == "metric" && paint.alignment == .center }
    private var valueFont: Font { font(size: centeredMetric ? valueSize * 1.25 : valueSize) }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: paint.radius, style: .continuous)
        let shadow = paint.shadow
        VStack(alignment: paint.alignment, spacing: paint.dense ? 5 : 8) {
            if let html = widget.document(compact: compact) {
                if !compact || widget.paused || widget.record["error"]?.text != nil { header }
                CustomWidgetView(widgetID: widget.id, owner: owner, html: paint.documentStyle + html, preview: compact, version: widget.record["stateVersion"]?.int)
                    .id(owner.id(for: widget.id))
                    .allowsHitTesting(!compact)
                    .accessibilityHidden(compact)
            } else if widget.kind == "clock" {
                WidgetClock(widget: widget, compact: compact, accent: paint.valueColor, timeFont: valueFont) { header }
            } else {
                header
                if widget.kind == "blocks" || widget.kind == "list" {
                    WidgetCollection(widget: widget, compact: compact, accent: paint.accent, valueFont: valueFont)
                } else {
                    content
                }
            }
        }
        .font(font(size: bodySize))
        .monospacedDigit()
        .foregroundStyle(paint.foreground)
        .multilineTextAlignment(paint.alignment == .leading ? .leading : paint.alignment == .center ? .center : .trailing)
        .padding(paint.padding)
        .frame(maxWidth: .infinity, minHeight: 144, alignment: Alignment(horizontal: paint.alignment, vertical: .center))
        .clipShape(shape)
        .background { paint.background.clipShape(shape).shadow(color: shadow.color, radius: shadow.radius, y: shadow.y) }
        .overlay { shape.strokeBorder(paint.border, lineWidth: paint.borderWidth).allowsHitTesting(false) }
        .contentShape(shape)
        .accessibilityElement(children: compact ? .combine : .contain)
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if widget.appearance["hideTitle"]?.bool != true || !compact {
                Text(widget.data["label"]?.text ?? widget.title)
                    .lineLimit(compact ? 2 : nil)
            }
            if widget.record["error"]?.text != nil {
                Image(systemName: "exclamationmark.triangle").accessibilityLabel("Refresh failed")
            } else if widget.paused {
                Image(systemName: "pause.fill").accessibilityLabel("Paused")
            } else if widget.kind != "weather", let detail = widget.data["detail"]?.text {
                Spacer(minLength: 0)
                Text(detail).multilineTextAlignment(.trailing)
            }
        }
        .font(font(size: bodySize * 13 / 15))
        .foregroundStyle(paint.foreground.opacity(0.82))
    }

    @ViewBuilder private var content: some View {
        let line = widget.lines.first
        if let line {
            if ["metric", "weather", "trend"].contains(widget.kind) {
                let layout = centeredMetric ? AnyLayout(VStackLayout(spacing: 3)) : AnyLayout(HStackLayout(spacing: 8))
                layout {
                    Text(line).font(valueFont).displayTracking()
                        .foregroundStyle(paint.valueColor)
                        .lineLimit(compact ? 2 : nil).minimumScaleFactor(0.7)
                    if widget.kind == "weather" {
                        Spacer(minLength: 0)
                        Image(systemName: weatherSymbol)
                            .font(.system(size: valueSize)).foregroundStyle(paint.accent)
                            .accessibilityHidden(widget.data["detail"] != nil)
                    } else if let delta = widget.data["delta"].flatMap(MacWidget.display) {
                        if !centeredMetric { Spacer(minLength: 0) }
                        Text(delta).foregroundStyle(delta.hasPrefix("-") ? paint.foreground : paint.positiveChange)
                    }
                }
            } else {
                Text(line).lineLimit(compact ? 3 : nil)
            }
            if widget.kind == "trend", !widget.points.isEmpty {
                WidgetChart(points: widget.points, bars: widget.appearance["chart"]?.text == "bars", tint: paint.accent)
                    .frame(height: compact ? 32 : 86)
            } else if widget.kind == "weather" {
                HStack {
                    Text(widget.data["night"]?.bool == true ? "Tonight" : "Today")
                    Spacer(minLength: 8)
                    if let detail = widget.data["detail"]?.text { Text(detail).multilineTextAlignment(.trailing) }
                }
                .font(AuxFont.meta).opacity(0.85)
            }
        } else if widget.summary == nil {
            Text(widget.record["error"]?.text ?? "Waiting for data").font(AuxFont.callout)
        }
        if let summary = widget.summary, summary != line, summary != widget.data["detail"]?.text {
            Text(summary).font(AuxFont.callout).foregroundStyle(paint.foreground.opacity(0.85)).lineLimit(compact ? 2 : nil)
        }
    }

    private var weatherSymbol: String {
        let night = widget.data["night"]?.bool == true
        switch widget.data["code"]?.int ?? -1 {
        case 0: return night ? "moon.stars" : "sun.max"
        case 1, 2: return night ? "cloud.moon" : "cloud.sun"
        case 45, 48: return "cloud.fog"
        case 51...67, 80...82: return "cloud.rain"
        case 71...77, 85, 86: return "cloud.snow"
        case 95...99: return "cloud.bolt"
        default: return "cloud"
        }
    }
}

struct WidgetChart: View {
    let points: [Double]
    let bars: Bool
    let tint: Color

    // Bars grow away from zero. A line uses the observed range to make
    // changes readable even when its values are close together.
    var range: ClosedRange<Double>? {
        guard let low = points.min(), let high = points.max() else { return nil }
        return bars ? min(low, 0)...max(high, 0) : low...high
    }

    var body: some View {
        Canvas { context, size in
            guard let range else { return }
            let step = size.width / CGFloat(points.count)
            let stroke = bars ? min(20, step * 0.66) : 1.8
            let span = range.upperBound - range.lowerBound
            func y(_ value: Double) -> CGFloat {
                guard span > 0 else { return size.height / 2 }
                let fraction = (range.upperBound - value) / span
                return stroke / 2 + fraction * (size.height - stroke)
            }

            var path = Path()
            for (index, value) in points.enumerated() {
                if bars {
                    let x = step * (CGFloat(index) + 0.5)
                    path.move(to: CGPoint(x: x, y: y(0)))
                    path.addLine(to: CGPoint(x: x, y: y(value)))
                } else if index == 0 {
                    path.move(to: CGPoint(x: 0, y: y(value)))
                    if points.count == 1 { path.addLine(to: CGPoint(x: size.width, y: y(value))) }
                } else {
                    let x = size.width * CGFloat(index) / CGFloat(points.count - 1)
                    path.addLine(to: CGPoint(x: x, y: y(value)))
                }
            }
            context.stroke(path, with: .color(tint), style: StrokeStyle(lineWidth: stroke, lineCap: .round, lineJoin: .round))
        }
        .accessibilityLabel("Trend from \(points.first ?? 0) to \(points.last ?? 0)")
    }
}
