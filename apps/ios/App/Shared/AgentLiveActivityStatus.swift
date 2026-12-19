import SwiftUI

/// A run's Live Activity on the Lock Screen, in Aux's own look: the near-black of the default Aura in ink, lit faintly
/// from below (green only when the run needs you), the Aux mark on a glass tile, the chat with its model's tile (the card's one brand
/// color) and where it runs, and how long it has been going in proportional Geist figures.
struct AgentLiveActivityStatus: View {
    let state: AgentRunActivity.ContentState
    let isStale: Bool
    let title: String?
    var source: AgentRunActivity.Source?
    var startedAt: Date?
    var provider: String?

    private var phase: AgentRunActivity.Phase { isStale ? .stale : state.phase }

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            AgentActivityMark(phase: phase, size: 46)
            VStack(alignment: .leading, spacing: 3) {
                AgentActivitySourceLine(source: source, provider: provider)
                Text(title ?? phase.headline)
                    .font(AgentActivityFont.semibold(17))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                    .privacySensitive(title != nil)
                AgentActivityPhaseLine(phase: phase)
            }
            Spacer(minLength: 8)
            if let startedAt {
                AgentActivityElapsed(startedAt: startedAt)
                    .font(AgentActivityFont.medium(21))
                    .foregroundStyle(.white)
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 16)
        .background { AgentActivityLight(phase: phase) }
        .accessibilityElement(children: .combine)
    }
}

/// Where the run is, after its model's tile when the card knows the model.
struct AgentActivitySourceLine: View {
    var source: AgentRunActivity.Source?
    var provider: String?

    var body: some View {
        HStack(spacing: 6) {
            if let provider { ProviderTile(provider: provider, size: 13) }
            Text(source.map { "Aux · \($0.label)" } ?? "Aux")
                .font(AgentActivityFont.medium(12))
                .foregroundStyle(.white.opacity(0.62))
                .lineLimit(1)
        }
        .environment(\.palette, .aux)
    }
}

/// The light behind a run's card: the default Aura's, rising from the middle of the foot, green when it needs you and
/// a faint white otherwise.
struct AgentActivityLight: View {
    let phase: AgentRunActivity.Phase

    var body: some View {
        ZStack {
            AgentActivityPalette.ground
            EllipticalGradient(colors: [phase.tint.opacity(0.42 * phase.glow), phase.tint.opacity(0.12 * phase.glow), .clear],
                               center: .init(x: 0.5, y: 1.25), startRadiusFraction: 0, endRadiusFraction: 0.78)
            // A rim of light along the top, as on lit glass.
            LinearGradient(colors: [.white.opacity(0.08), .clear], startPoint: .top, endPoint: .init(x: 0.5, y: 0.2))
        }
    }
}

/// The Aux mark on a small glass tile, lit from below green when the run needs you.
struct AgentActivityMark: View {
    let phase: AgentRunActivity.Phase
    var size: CGFloat = 46

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        ZStack {
            shape.fill(.white.opacity(0.07))
            shape.fill(RadialGradient(colors: [phase.tint.opacity(0.55 * phase.glow), .clear], center: .bottom, startRadius: 0, endRadius: size * 0.8))
            ArchMark()
                .fill(LinearGradient(colors: [.white, .white.opacity(0.78)], startPoint: .top, endPoint: .bottom))
                .frame(width: size * 0.6, height: size * 0.6)
            shape.strokeBorder(LinearGradient(colors: [.white.opacity(0.32), .white.opacity(0.06)], startPoint: .top, endPoint: .bottom),
                               lineWidth: 0.75)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Where the run stands, as a dot or symbol in the phase's color and its word.
struct AgentActivityPhaseLine: View {
    let phase: AgentRunActivity.Phase

    var body: some View {
        Label {
            Text(phase.label)
        } icon: {
            Image(systemName: phase.symbol).symbolRenderingMode(.hierarchical)
        }
        .font(AgentActivityFont.medium(13))
        .foregroundStyle(phase.tint)
        .labelStyle(PhaseLabelStyle())
        .lineLimit(1)
    }

    private struct PhaseLabelStyle: LabelStyle {
        func makeBody(configuration: Configuration) -> some View {
            HStack(spacing: 5) {
                configuration.icon.font(.system(size: 11, weight: .bold))
                configuration.title
            }
        }
    }
}

/// The phase's symbol alone, in its color: the Dynamic Island's compact and minimal views.
struct AgentActivityIcon: View {
    let phase: AgentRunActivity.Phase

    var body: some View {
        Image(systemName: phase.symbol)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(phase.tint)
            .accessibilityLabel(phase.label)
    }
}

struct AgentActivityElapsed: View {
    let startedAt: Date
    var minWidth: CGFloat? = 58

    var body: some View {
        // WidgetKit archives this layout before it starts updating the system clock.
        Text(.currentDate, format: .stopwatch(startingAt: startedAt, maxPrecision: .seconds(1)))
            .multilineTextAlignment(.trailing)
            .lineLimit(1)
            .minimumScaleFactor(0.75)
            .frame(minWidth: minWidth, alignment: .trailing)
    }
}

/// Geist, registered in the extension too, at fixed sizes: a Live Activity's room doesn't grow with Dynamic Type.
enum AgentActivityFont {
    static func semibold(_ size: CGFloat) -> Font { .custom("Geist-SemiBold", fixedSize: size) }
    static func medium(_ size: CGFloat) -> Font { .custom("Geist-Medium", fixedSize: size) }
}

enum AgentActivityPalette {
    /// The default Aura's ground.
    static let ground = Color(red: 12 / 255, green: 12 / 255, blue: 12 / 255)
}

extension AgentRunActivity.Phase {
    /// Aux's colors for meaning: ink while it works and when done, green when it needs you, faint when stale.
    var tint: Color {
        switch self {
        case .working, .finished: .white
        case .waiting: Color(red: 0.2, green: 0.83, blue: 0.6)
        case .stale: .white.opacity(0.55)
        }
    }

    /// How strongly the phase lights the card: one faint rise in every phase, green when it needs you. The word and its
    /// symbol carry the green; the light only hints at it.
    var glow: Double { 0.3 }

    /// What the card says when the chat's title is private.
    var headline: String {
        switch self {
        case .working: "Your agent is working"
        case .waiting: "Your agent needs you"
        case .finished: "Your agent is done"
        case .stale: "Open Aux to refresh"
        }
    }
}
