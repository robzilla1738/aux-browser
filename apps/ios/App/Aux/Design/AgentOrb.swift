import AuxCore
import SwiftUI

/// The agent's face: the arch mark in a circle. Classic is plain ink, a soft disc with the mark in the text color, as
/// the desktop keeps the agent out of the color scheme; the other looks are colors someone chose in Your Agent.
/// Breathes softly while working, and wears a dot when it needs you or has replied.
struct AgentOrb: View {
    var look: AgentLook
    var size: CGFloat = 32
    var isWorking = false
    var status: ChatStatus = .idle
    /// The plain look as the mark alone, with no disc behind it: a screen's own heading, where the mark stands by itself.
    var bare = false

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var breathing = false

    private var isPlain: Bool { look == .classic || look == .custom }

    var body: some View {
        ZStack {
            if isPlain && bare {
                ArchMark()
                    .fill(palette.ink)
            } else if isPlain {
                Circle().fill(palette.ink.opacity(palette.isDark ? 0.12 : 0.08))
                ArchMark()
                    .fill(palette.ink.opacity(0.85))
                    .padding(size * 0.22)
            } else {
                let colors = look.colors.map { Color($0) }
                Circle()
                    .fill(colors[colors.count / 2])
                    .overlay { Circle().strokeBorder(.white.opacity(0.18), lineWidth: max(0.5, size * 0.02)) }
                ArchMark()
                    .fill(.white)
                    .padding(size * 0.2)
                    .shadow(color: .black.opacity(0.2), radius: size * 0.04, y: size * 0.02)
            }
        }
        .frame(width: size, height: size)
        .scaleEffect(breathing ? 0.92 : 1)
        .opacity(breathing ? 0.8 : 1)
        .onChange(of: isWorking && !reduceMotion, initial: true) { _, shouldBreathe in
            if shouldBreathe {
                withAnimation(.easeInOut(duration: 0.75).repeatForever()) { breathing = true }
            } else {
                withAnimation(.easeOut(duration: 0.2)) { breathing = false }
            }
        }
        .overlay(alignment: .topTrailing) { badge }
        .accessibilityLabel(isWorking ? "Agent working" : "Agent")
    }

    /// A look's colors, for its swatch in Your Agent. Classic shows as ink.
    static func colors(for look: AgentLook, palette: AuxPalette) -> [RGBColor] {
        guard look == .classic || look == .custom else { return look.colors }
        return palette.isDark ? ["#FAFAFA", "#A3A3A3", "#525252"] : ["#525252", "#262626", "#0A0A0A"]
    }

    @ViewBuilder private var badge: some View {
        switch status {
        case .needsApproval:
            dot(RemoteTone.attention(palette.isDark))
        case .unread:
            dot(palette.ink)
        default:
            EmptyView()
        }
    }

    private func dot(_ color: Color) -> some View {
        Circle()
            .fill(color)
            .frame(width: size * 0.3, height: size * 0.3)
            .overlay(Circle().stroke(palette.background, lineWidth: max(1.5, size * 0.05)))
            .offset(x: size * 0.06, y: -size * 0.06)
            .motionTransition(.scale.combined(with: .opacity))
    }
}
