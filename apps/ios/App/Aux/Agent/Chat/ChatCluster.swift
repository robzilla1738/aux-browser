import AuxRemote
import SwiftUI

/// The chat's one floating control over the bottom of the transcript, in place of strips stacked over the composer:
/// its sub-agents, what waits to go in, and the way back to the end. Each part comes and goes on
/// its own, in on 180 ms and out on 120 ms, as one cluster of glass.
struct ChatCluster: View {
    var runningSubagents: Int
    var held: Int
    var showsJump: Bool
    var jump: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showsQueue = false
    @State private var showsSubagents = false

    var body: some View {
        let hasSubagents = runningSubagents > 0, hasHeld = held > 0
        // One piece of glass holding the sub-agents and the queue, hairlines between them; the way back to the
        // end joins it as a round piece at its trailing end.
        GlassEffectContainer(spacing: 12) {
            HStack(spacing: 12) {
                if hasSubagents || hasHeld {
                    HStack(spacing: 0) {
                        if hasSubagents {
                            segment(compact ? "\(runningSubagents)" : runningSubagents == 1 ? "1 agent" : "\(runningSubagents) agents",
                                    symbol: "arrow.triangle.branch",
                                    label: runningSubagents == 1 ? "1 sub-agent working" : "\(runningSubagents) sub-agents working",
                                    hint: "Shows them") {
                                Haptics.open()
                                showsSubagents = true
                            }
                        }
                        if hasHeld {
                            if hasSubagents { hairline }
                            segment(compact ? "\(held)" : "\(held) queued", symbol: "text.line.last.and.arrowtriangle.forward",
                                    label: held == 1 ? "1 message queued" : "\(held) messages queued", hint: "Edit, send now or remove") {
                                Haptics.open()
                                showsQueue = true
                            }
                        }
                    }
                    .padding(.horizontal, 4)
                    .glassEffect(.regular.interactive(), in: .capsule)
                    .transition(Self.appear)
                }
                if showsJump {
                    Button {
                        Haptics.tap()
                        jump()
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(AuxFont.row.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .frame(width: 44, height: 44)
                            .contentShape(.circle)
                    }
                    .buttonStyle(.pressable)
                    .glassEffect(.regular.interactive(), in: .circle)
                    .accessibilityLabel("Jump to latest")
                    .transition(Self.appear)
                }
            }
        }
        // Floating over the transcript, it stops at the largest standard size, as the chat's other chrome does.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .animation(.easeOut(duration: 0.18), value: runningSubagents)
        .animation(.easeOut(duration: 0.18), value: held)
        .animation(.easeOut(duration: 0.18), value: showsJump)
        .padding(.bottom, 10)
        #if DEBUG
        .task(id: model.agent.remoteSession?.id) {
            guard model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxChatQueueDemo"), hasHeld else { return }
            try? await Task.sleep(for: .milliseconds(600))
            if !Task.isCancelled { showsQueue = true }
        }
        #endif
        .sheet(isPresented: $showsQueue) {
            ChatQueueSheet()
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(isPresented: $showsSubagents) {
            ChatSubagentsSheet()
                .environment(model)
                .environment(\.palette, palette)
        }
    }

    /// In with a fade over 180 ms, out over 120 ms; with Reduce Motion only the fade, never a move.
    private static let appear = AnyTransition.asymmetric(
        insertion: .opacity.animation(.easeOut(duration: 0.18)),
        removal: .opacity.animation(.easeIn(duration: 0.12))
    )

    /// At the largest text sizes a part shows its symbol and count, so the cluster still fits; VoiceOver reads it whole.
    private var compact: Bool { typeSize.isAccessibilitySize }

    /// The hairline between two parts of the cluster.
    private var hairline: some View {
        Rectangle()
            .fill(palette.hairline)
            .frame(width: 1, height: 16)
            .transition(Self.appear)
            .accessibilityHidden(true)
    }

    private func segment(_ title: String, symbol: String, label: String, hint: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: symbol).font(AuxFont.label.weight(.semibold))
                Text(title).font(AuxFont.meta).monospacedDigit()
            }
            .foregroundStyle(palette.ink)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel(label)
        .accessibilityHint(hint ?? "")
        .transition(Self.appear)
    }
}

/// The chat's sub-agents, each opening its own chat, from the cluster.
struct ChatSubagentsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(model.agent.subagentSteps) { step in
                    ChatSubagentRow(step: step) {
                        guard let id = step.subagent?.sessionID else { return }
                        dismiss()
                        Task { await model.agent.openSubagent(id) }
                    }
                    .themedRows()
                }
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader("Sub-agents")
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
    }
}

/// One sub-agent: working, waiting on you, or done, and its task.
struct ChatSubagentRow: View {
    let step: DisplayMessage.Step
    var open: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let preview = step.subagent?.sessionID.flatMap { model.agent.subagentPreviews[$0] }
        let running = preview?.isWorking ?? (step.state == .running)
        let waiting = preview?.needsYou == true
        Button(action: open) {
            HStack(spacing: 10) {
                Group {
                    if running {
                        RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 11, height: 11)
                    } else if waiting {
                        Circle().fill(RemoteTone.attentionWash).frame(width: 6, height: 6)
                    } else {
                        Circle().fill(palette.inkTertiary).frame(width: 6, height: 6)
                    }
                }
                .frame(width: 14)
                Text(step.subagent?.description ?? step.summary)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Spacer(minLength: 6)
                if step.subagent?.sessionID != nil {
                    Image(systemName: "chevron.forward")
                        .font(AuxFont.label.weight(.semibold))
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(step.subagent?.sessionID == nil)
        .accessibilityValue(waiting ? "Waiting for you" : running ? "Running" : "Done")
    }
}
