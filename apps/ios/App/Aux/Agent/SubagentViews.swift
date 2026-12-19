import AuxCore
import AuxRemote
import SwiftUI

/// Text that a light passes across while something is under way, as the desktop's working lines do: the muted ink
/// with a brighter band moving through it every two seconds. Still with Reduce Motion.
struct Shimmering: ViewModifier {
    var active: Bool
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if active, !reduceMotion {
            TimelineView(.animation) { timeline in
                let phase = timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2) / 2
                content.foregroundStyle(LinearGradient(stops: [
                    .init(color: palette.inkSecondary, location: 0.35),
                    .init(color: palette.ink, location: 0.5),
                    .init(color: palette.inkSecondary, location: 0.65),
                ], startPoint: UnitPoint(x: -1 + 2 * phase, y: 0.5), endPoint: UnitPoint(x: 1 + 2 * phase, y: 0.5)))
            }
        } else {
            content
        }
    }
}

extension View {
    func shimmering(_ active: Bool) -> some View { modifier(Shimmering(active: active)) }
}

/// "4m 5s", "3h 4m", as the desktop counts a sub-agent's time.
enum Elapsed {
    static func text(_ seconds: TimeInterval) -> String {
        let total = max(0, Int(seconds))
        let (days, hours, minutes) = (total / 86_400, total / 3_600 % 24, total / 60 % 60)
        if days > 0 { return "\(days)d \(hours)h \(minutes)m" }
        if hours > 0 { return "\(hours)h \(minutes)m" }
        if minutes > 0 { return "\(minutes)m \(total % 60)s" }
        return "\(total)s"
    }
}

/// The sub-agents a reply started, as one group that stays above the answer (chat/view/SubagentRows.tsx): Aux's mark
/// and "Running 2 sub-agents", then a row per sub-agent on a tree line with its model's tile, what it was asked to do,
/// its model and time, and what it's doing now. A row opens that sub-agent's own chat when it has one.
struct SubagentGroup: View {
    var steps: [DisplayMessage.Step]
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private func preview(_ step: DisplayMessage.Step) -> RemoteSession? {
        step.subagent?.sessionID.flatMap { model.agent.subagentPreviews[$0] }
    }

    private func isRunning(_ step: DisplayMessage.Step) -> Bool {
        if let preview = preview(step) { return preview.isWorking }
        if let agent = step.subagent, agent.startedAt != nil { return agent.endedAt == nil && step.state == .running }
        return step.state == .running
    }

    var body: some View {
        let running = steps.filter(isRunning).count
        let waiting = steps.filter { preview($0)?.needsYou == true }.count
        let status = if running > 0 { "Running \(count(running))" }
                     else if waiting > 0 { "\(count(waiting)) waiting for you" }
                     else { "Ran \(count(steps.count))" }
        // No space between the rows: each draws its stretch of one continuous line.
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                ArchMark()
                    .fill(palette.inkSecondary)
                    .frame(width: 16, height: 16)
                    .frame(width: 24, height: 24)
                Text(status)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .shimmering(running > 0)
                    .contentTransition(.opacity)
            }
            ForEach(Array(steps.enumerated()), id: \.element.id) { index, step in
                row(step, isFirst: index == 0, isLast: index == steps.count - 1)
            }
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: steps)
    }

    private func count(_ n: Int) -> String { n == 1 ? "1 sub-agent" : "\(n) sub-agents" }

    private func row(_ step: DisplayMessage.Step, isFirst: Bool, isLast: Bool) -> some View {
        let agent = step.subagent
        let preview = preview(step)
        let running = isRunning(step)
        let waiting = preview?.needsYou == true
        let interrupted = agent?.interrupted == true || preview?.status == .interrupted
        let failed = preview?.failed == true || preview?.status == .aborted || step.state == .failed
        // A sub-agent of Aux's own runs on the chat's model unless it says otherwise.
        let selection = preview?.model ?? agent?.model ?? model.agent.remoteSession?.model
        return Button {
            open(step)
        } label: {
            HStack(alignment: .top, spacing: 8) {
                Group {
                    if let provider = selection?.provider {
                        ProviderTile(provider: provider, size: 18)
                    } else {
                        ProviderTile(provider: "agent", size: 18)
                    }
                }
                .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(agent?.description ?? step.summary)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        if running {
                            RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.6)
                                .frame(width: 12, height: 12)
                        } else if waiting {
                            Circle().fill(RemoteTone.attentionWash).frame(width: 6, height: 6)
                        }
                        Spacer(minLength: 0)
                    }
                    // What it runs on and for how long, then what it's doing now: one quiet line.
                    TimelineView(.periodic(from: .now, by: running ? 1 : 60)) { _ in
                        Text([meta(step, selection: selection, running: running), activity(preview: preview, running: running, failed: failed, agent: agent)]
                            .compactMap { $0?.nilIfEmpty }.joined(separator: " · "))
                            .font(AuxFont.meta)
                            .monospacedDigit()
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(1)
                            .shimmering(running)
                    }
                }
            }
            .padding(.vertical, 6)
            .padding(.leading, 4)
            .padding(.trailing, 8)
            .contentShape(.rect)
        }
        .buttonStyle(PressableStyle(scale: 0.98))
        .disabled(agent?.sessionID == nil)
        .padding(.leading, 30)
        .background(alignment: .topLeading) { TreeLine(isFirst: isFirst, isLast: isLast).stroke(palette.hairline, lineWidth: 1).padding(.leading, 11.5) }
        .accessibilityElement(children: .combine)
        .accessibilityValue(waiting ? "Waiting for you" : running ? "Running" : interrupted ? "Interrupted" : failed ? "Failed" : "Done")
    }

    private func meta(_ step: DisplayMessage.Step, selection: RemoteModelSelection?, running: Bool) -> String {
        let name = selection.flatMap { model.remote.model(for: $0)?.shortName ?? $0.modelId }
        let agent = step.subagent
        let preview = preview(step)
        let started = preview?.latestRunAt ?? agent?.startedAt
        var time: String?
        if running, let started {
            time = Elapsed.text(Date.now.timeIntervalSince(started))
        } else if let ended = agent?.endedAt ?? preview?.updatedAt {
            time = ended.formatted(.relative(presentation: .named))
        }
        let progress = agent?.steps.flatMap { $0 > 0 ? ($0 == 1 ? "1 step" : "\($0) steps") : nil }
        return [name, time, progress].compactMap { $0 }.joined(separator: " · ")
    }

    /// What it's doing now: its live tool step while it runs, native or CLI, then the last thing its chat said.
    private func activity(preview: RemoteSession?, running: Bool, failed: Bool, agent: RemoteChatItem.Subagent?) -> String? {
        if agent?.interrupted == true || preview?.status == .interrupted { return "Interrupted" }
        if failed { return "Stopped" }
        if preview?.needsYou == true { return "Waiting for you" }
        if running, let action = Self.firstLine(agent?.latestAction) { return action }
        if let text = Self.firstLine(preview?.previewText) { return text }
        return running ? "Thinking" : nil
    }

    private static func firstLine(_ text: String?) -> String? {
        text?.split(whereSeparator: \.isNewline).lazy
            .map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
    }

    private func open(_ step: DisplayMessage.Step) {
        guard let id = step.subagent?.sessionID else { return }
        Haptics.open()
        Task { await model.agent.openSubagent(id) }
    }
}

/// The tree line beside a sub-agent row: down from the group's mark, with a rounded elbow into the row, and ending
/// there on the last one.
private struct TreeLine: Shape {
    var isFirst: Bool
    var isLast: Bool

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let elbow: CGFloat = 16
        // The first stretch starts just under the group's mark (16 pt in a 24 pt slot, so 4 pt above this row).
        path.move(to: CGPoint(x: 0, y: isFirst ? -2 : 0))
        path.addLine(to: CGPoint(x: 0, y: elbow - 6))
        path.addQuadCurve(to: CGPoint(x: 6, y: elbow), control: CGPoint(x: 0, y: elbow))
        path.addLine(to: CGPoint(x: 16, y: elbow))
        if !isLast {
            path.move(to: CGPoint(x: 0, y: elbow - 6))
            path.addLine(to: CGPoint(x: 0, y: rect.height))
        }
        return path
    }
}

/// The back button in a sub-agent's chat: one level up, to the chat that started it.
struct ParentChatButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            Haptics.tap()
            Task { await model.agent.backToParent() }
        } label: {
            Image(systemName: "chevron.backward")
        }
        .accessibilityLabel(model.agent.parentChat.map { "Back to \($0.displayTitle)" } ?? "Back to the main chat")
    }
}
