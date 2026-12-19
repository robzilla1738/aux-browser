import AuxRemote
import SwiftUI

/// The chat's objective stays above the draft. Even a long check scrolls inside the expanded strip.
struct ChatGoalStrip: View {
    let goal: RemoteGoal
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.verticalSizeClass) private var heightClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.keyboardIsUp) private var keyboardIsUp
    @State private var expanded = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                summary
                if model.remote.features.contains(.chatGoals) {
                    if goal.status == .active {
                        action(.pause, symbol: "pause.fill", label: "Pause goal")
                    } else if goal.status != .done {
                        action(.resume, symbol: "play.fill", label: "Resume goal")
                    }
                    action(.clear, symbol: "xmark", label: "Clear goal")
                }
            }
            .font(AuxFont.meta)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            if expanded {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(verbatim: goal.objective)
                        if let detail = goal.detail {
                            Text(verbatim: detail)
                                .foregroundStyle(palette.inkSecondary)
                        }
                    }
                    .font(AuxFont.callout)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 14)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: heightClass == .compact || keyboardIsUp ? 84 : 168)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .foregroundStyle(palette.ink)
        .glassEffect(.regular, in: .rect(cornerRadius: 22))
        .frame(maxWidth: Layout.reading)
        .padding(.horizontal, 12)
    }

    private var summary: some View {
        Button {
            Haptics.tick()
            withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) { expanded.toggle() }
        } label: {
            HStack(spacing: 8) {
                if model.agent.changingGoal {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: goal.status == .done ? "checkmark.circle" : "target")
                }
                Text(verbatim: goal.state).layoutPriority(1)
                if !expanded {
                    Text(verbatim: goal.objective)
                        .foregroundStyle(palette.inkSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Text("Round \(goal.round)").foregroundStyle(palette.inkSecondary)
                    Spacer(minLength: 0)
                }
                Image(systemName: "chevron.down")
                    .font(AuxFont.label)
                    .rotationEffect(.degrees(expanded ? 180 : 0))
            }
            .lineLimit(1)
            .padding(.leading, 16)
            .padding(.trailing, 8)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Goal, \(goal.state)")
        .accessibilityValue(expanded ? "Round \(goal.round)" : goal.objective)
        .accessibilityHint(expanded ? "Collapse details" : "Show the objective and latest check")
    }

    private func action(_ command: RemoteGoalCommand, symbol: String, label: String) -> some View {
        Button {
            guard model.agent.remoteSession?.goal == goal else { return }
            model.agent.controlGoal(command)
        } label: {
            Image(systemName: symbol)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel(label)
        .disabled(model.agent.changingGoal)
    }
}
