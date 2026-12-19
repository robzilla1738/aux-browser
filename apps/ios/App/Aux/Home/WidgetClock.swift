import AuxCore
import SwiftUI

/// Sample wall time on each tick, including the first tick after the app
/// returns to the foreground. The calendar and dial share the widget's zone.
struct WidgetClock<Header: View>: View {
    let widget: MacWidget
    let compact: Bool
    let accent: Color
    let timeFont: Font
    @ViewBuilder let header: () -> Header
    @Environment(\.scenePhase) private var phase
    @Environment(\.timeZone) private var systemZone
    @State private var monthOffset = 0

    private var style: String? { widget.appearance["clock"]?.text }
    private var seconds: Bool { style != "calendar" && widget.appearance["seconds"]?.text != "off" }
    private var zone: TimeZone {
        widget.record["source"]?["timezone"]?.text.flatMap(TimeZone.init(identifier:)) ?? systemZone
    }
    private var calendar: Calendar {
        var calendar = Calendar.autoupdatingCurrent
        calendar.timeZone = zone
        return calendar
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: seconds && phase == .active ? 1 : 60)) { context in
            if style == "calendar" {
                VStack(alignment: .leading, spacing: 8) {
                    header()
                    month(context.date)
                }
            } else if style == "analog" {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 18) {
                        dial(context.date)
                        time(context.date).fixedSize(horizontal: true, vertical: false)
                    }
                    VStack { dial(context.date); time(context.date) }
                }
            } else {
                time(context.date)
            }
        }
        .environment(\.timeZone, zone)
    }

    private func time(_ date: Date) -> some View {
        let cycle = widget.appearance["hourCycle"]?.text
        let showSeconds = seconds && (style != "analog" || widget.appearance["seconds"]?.text == "on")
        let formatter = DateFormatter()
        formatter.timeZone = zone
        formatter.locale = .autoupdatingCurrent
        formatter.dateFormat = switch cycle {
        case "h12": showSeconds ? "h:mm:ss a" : "h:mm a"
        case "h23": showSeconds ? "HH:mm:ss" : "HH:mm"
        default: DateFormatter.dateFormat(fromTemplate: showSeconds ? "jmmss" : "jmm", options: 0, locale: .autoupdatingCurrent)
        }
        return VStack(alignment: .leading, spacing: 4) {
            header()
            Text(formatter.string(from: date))
                .font(timeFont).monospacedDigit().displayTracking()
                .foregroundStyle(accent)
                .lineLimit(1).minimumScaleFactor(0.6)
            if widget.appearance["date"]?.text != "hide" {
                Text(date, format: .dateTime.weekday(.wide).month(.abbreviated).day()).font(AuxFont.meta).opacity(0.8)
            }
        }
    }

    @ViewBuilder private func dial(_ date: Date) -> some View {
        if style == "analog" {
            let parts = calendar.dateComponents([.hour, .minute, .second], from: date)
            let second = seconds ? Double(parts.second ?? 0) : 0
            let minutes = Double(parts.minute ?? 0) + second / 60
            Canvas { context, size in
                let radius = size.width / 2
                context.translateBy(x: radius, y: radius)
                func hand(_ turn: Double, _ width: CGFloat, _ from: CGFloat, _ to: CGFloat, _ color: Color) {
                    var c = context
                    c.rotate(by: .degrees(turn * 360))
                    var path = Path()
                    path.move(to: CGPoint(x: 0, y: -radius * from))
                    path.addLine(to: CGPoint(x: 0, y: -radius * to))
                    c.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: width, lineCap: .round))
                }
                for tick in 0..<12 {
                    hand(Double(tick) / 12, 2.4, 0.80, 0.94, accent.opacity(tick.isMultiple(of: 3) ? 0.75 : 0.38))
                }
                hand((Double(parts.hour ?? 0) + minutes / 60) / 12, 4, -0.06, 0.50, accent)
                hand(minutes / 60, 2.6, -0.08, 0.74, accent)
                if seconds { hand(second / 60, 1.45, -0.16, 0.82, accent.opacity(0.8)) }
                context.fill(Path(ellipseIn: .init(x: -3, y: -3, width: 6, height: 6)), with: .color(accent))
            }
            .frame(width: 106, height: 106)
            .accessibilityHidden(true)
        }
    }

    private func month(_ date: Date) -> some View {
        let current = calendar.date(byAdding: .month, value: monthOffset, to: date) ?? date
        let first = calendar.dateInterval(of: .month, for: current)?.start ?? current
        let offset = (calendar.component(.weekday, from: first) - calendar.firstWeekday + 7) % 7
        let count = calendar.range(of: .day, in: .month, for: first)?.count ?? 0
        let today = calendar.component(.day, from: date)
        let fill = accent.resolve(in: EnvironmentValues())
        let selectedInk = Color(RGBColor(red: Double(fill.red), green: Double(fill.green), blue: Double(fill.blue)).contrastingInk)
        return VStack(spacing: 8) {
            HStack {
                Text(first, format: .dateTime.month(.wide).year()).font(AuxFont.headline)
                Spacer()
                if !compact {
                    Button("Previous month", systemImage: "chevron.left") { monthOffset -= 1 }
                    Button("This month", systemImage: "calendar") { monthOffset = 0 }
                    Button("Next month", systemImage: "chevron.right") { monthOffset += 1 }
                }
            }
            .labelStyle(.iconOnly)
            .buttonStyle(.borderless)
            .tint(accent)
            .controlSize(.large)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 3), count: 7), spacing: 4) {
                ForEach(0..<7, id: \.self) { i in
                    Text(calendar.veryShortStandaloneWeekdaySymbols[(i + calendar.firstWeekday - 1) % 7])
                        .font(AuxFont.label).foregroundStyle(accent)
                }
                ForEach(0..<(offset + count), id: \.self) { cell in
                    let day = cell - offset + 1
                    let selected = day == today && monthOffset == 0
                    if day > 0 {
                        Text(day.formatted())
                            .font(AuxFont.meta).monospacedDigit()
                            .fontWeight(selected ? .bold : .regular)
                            .lineLimit(1).minimumScaleFactor(0.5)
                            .frame(maxWidth: .infinity, minHeight: 24)
                            .foregroundStyle(selected ? selectedInk : accent)
                            .background(selected ? accent : Color.clear, in: Circle())
                            .accessibilityAddTraits(selected ? .isSelected : [])
                    } else { Color.clear }
                }
            }
        }
    }
}
