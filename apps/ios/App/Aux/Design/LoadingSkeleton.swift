import SwiftUI

/// Shape the first load like the content it replaces. The mask clips the
/// highlight to the actual rows, including shortened lines and rounded edges.
struct LoadingSkeleton: View {
    enum Layout: CaseIterable {
        case lines, rows, inbox, chat, preview, widget, page, code
    }

    let layout: Layout
    let count: Int
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .body) private var line: CGFloat = 20
    @State private var moving = false

    init(_ layout: Layout = .lines, count: Int = 4) {
        self.layout = layout
        self.count = count
    }

    var body: some View {
        shapes
            .foregroundStyle(palette.ink.opacity(0.075))
            .overlay {
                if !reduceMotion {
                    GeometryReader { geometry in
                        LinearGradient(colors: [.clear, palette.ink.opacity(0.085), .clear],
                                       startPoint: .leading, endPoint: .trailing)
                            .scaleEffect(x: 0.65, y: 1)
                            .offset(x: geometry.size.width * (moving ? 1 : -1))
                            .animation(.linear(duration: 1.65).repeatForever(autoreverses: false), value: moving)
                    }
                    .mask { shapes.foregroundStyle(.white) }
                    .onAppear { moving = true }
                    .onDisappear { moving = false }
                }
            }
            .background { if layout == .widget { RoundedRectangle(cornerRadius: 18).fill(palette.card) } }
            .allowsHitTesting(false)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Loading")
    }

    @ViewBuilder private var shapes: some View {
        switch layout {
        case .lines:
            lines(count)
        case .rows, .inbox:
            VStack(spacing: 0) {
                ForEach(0..<count, id: \.self) { index in
                    HStack(spacing: 12) {
                        if layout == .rows {
                            RoundedRectangle(cornerRadius: 7).frame(width: line * 1.3, height: line * 1.3)
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            bar(index.isMultiple(of: 2) ? 0.78 : 0.62)
                            bar(index.isMultiple(of: 2) ? 0.46 : 0.58, scale: 0.8)
                        }
                        if layout == .inbox { Capsule().frame(width: 32, height: 9) }
                    }
                    .padding(.vertical, layout == .inbox ? 14 : 9)
                    .padding(.horizontal, layout == .inbox ? 22 : 0)
                }
            }
        case .chat:
            VStack(alignment: .trailing, spacing: 30) {
                RoundedRectangle(cornerRadius: 22).frame(maxWidth: 230).frame(height: line + 24)
                lines(3)
            }
        case .preview:
            RoundedRectangle(cornerRadius: 14)
        case .widget:
            VStack(alignment: .leading, spacing: 8) {
                bar(0.4, scale: 0.82)
                bar(0.56, scale: 1.8)
                bar(0.34, scale: 0.84)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: 144)
        case .page, .code:
            // Keep the viewport in charge in landscape and with a keyboard.
            Color.clear.overlay(alignment: .topLeading) {
                VStack(alignment: .leading, spacing: 18) {
                    bar(0.56, scale: 1.45)
                    if layout == .page { RoundedRectangle(cornerRadius: 14).frame(height: 155) }
                    lines(layout == .page ? 4 : 8)
                    lines(4)
                }
                .padding(20)
            }
            .clipped()
        }
    }

    private func lines(_ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(0..<count, id: \.self) { index in
                bar(index == count - 1 ? 0.58 : index.isMultiple(of: 2) ? 1 : 0.88)
            }
        }
    }

    private func bar(_ fraction: CGFloat, scale: CGFloat = 1) -> some View {
        GeometryReader { bounds in
            Capsule()
                .frame(width: bounds.size.width * fraction, height: bounds.size.height * 0.58)
                .frame(maxHeight: .infinity)
        }
        .frame(height: line * scale)
    }
}
