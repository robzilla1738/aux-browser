import ActivityKit
import SwiftUI
import WidgetKit

/// A run's Live Activity: the Lock Screen card, and in the Dynamic Island the Aux mark lit in the phase's color with the
/// elapsed time, opening to the chat, where it runs and where it stands.
struct AgentLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentRunActivity.self) { context in
            AgentLiveActivityStatus(state: context.state, isStale: context.isStale,
                                    title: context.attributes.visibleTitle(for: context.state, isStale: context.isStale),
                                    source: context.attributes.source,
                                    startedAt: context.attributes.elapsedStart(for: context.state, isStale: context.isStale),
                                    provider: context.attributes.provider)
                .activityBackgroundTint(AgentActivityPalette.ground)
                .activitySystemActionForegroundColor(.white)
                .widgetURL(context.attributes.url)
        } dynamicIsland: { context in
            let phase = context.isStale ? AgentRunActivity.Phase.stale : context.state.phase
            let title = context.attributes.visibleTitle(for: context.state, isStale: context.isStale)
            let startedAt = context.attributes.elapsedStart(for: context.state, isStale: context.isStale)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AgentActivityMark(phase: phase, size: 40)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Group {
                        if let startedAt {
                            AgentActivityElapsed(startedAt: startedAt).font(AgentActivityFont.medium(17))
                        } else {
                            AgentActivityIcon(phase: phase).font(.system(size: 20, weight: .semibold))
                        }
                    }
                    .foregroundStyle(.white)
                    .frame(maxHeight: .infinity)
                    .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(alignment: .leading, spacing: 2) {
                        AgentActivitySourceLine(source: context.attributes.source, provider: context.attributes.provider)
                        Text(title ?? phase.headline)
                            .font(AgentActivityFont.semibold(16))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .privacySensitive(title != nil)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        AgentActivityPhaseLine(phase: phase)
                        Spacer()
                        Text(phase == .waiting ? "Open to answer" : "Open chat")
                            .font(AgentActivityFont.medium(13))
                            .foregroundStyle(.white.opacity(0.55))
                    }
                    .padding(.horizontal, 6)
                    .padding(.top, 6)
                }
            } compactLeading: {
                IslandMark(phase: phase)
            } compactTrailing: {
                if let startedAt {
                    AgentActivityElapsed(startedAt: startedAt, minWidth: nil)
                        .font(AgentActivityFont.semibold(13))
                        .foregroundStyle(phase.tint)
                        .frame(maxWidth: 52, alignment: .trailing)
                } else {
                    AgentActivityIcon(phase: phase).font(.system(size: 13, weight: .semibold))
                }
            } minimal: {
                IslandMark(phase: phase)
            }
            .keylineTint(phase.tint)
            .widgetURL(context.attributes.url)
        }
    }
}

/// The Aux mark at the Dynamic Island's size: ink, green when the run needs you.
private struct IslandMark: View {
    let phase: AgentRunActivity.Phase

    var body: some View {
        ArchMark()
            .fill(phase.tint)
            .frame(width: 18, height: 18)
            .accessibilityLabel("Aux, \(phase.label)")
    }
}
