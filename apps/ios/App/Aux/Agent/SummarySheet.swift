import AuxAI
import AuxCore
import SwiftUI

struct SummarySheet: View {
    let tabID: UUID
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var run = SummaryRun()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 12) {
                    AgentOrb(look: model.agentIdentity.look, size: 34, isWorking: run.phase == .reading || run.phase == .writing)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Summary")
                            .font(AuxFont.title)
                            .displayTracking()
                            .foregroundStyle(palette.ink)
                        Text(subtitle)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                            .contentTransition(.opacity)
                    }
                    Spacer()
                }

                switch run.phase {
                case .reading:
                    LoadingSkeleton()
                case .failed(let message):
                    VStack(alignment: .leading, spacing: 12) {
                        Text(message)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                        if message.contains("Settings") {
                            Button("Open AI Settings") { model.sheet = .settings }
                                .font(AuxFont.row)
                                .foregroundStyle(palette.accentColor)
                        }
                    }
                default:
                    if run.text.isEmpty {
                        LoadingSkeleton()
                    } else {
                        MarkdownText(text: run.text, isStreaming: run.phase == .writing)
                    }
                }

                if run.phase == .done {
                    let title = run.page?.title.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "Summary"
                    let reply = ShareableReply(markdown: run.text, title: title, citations: [])
                    HStack(spacing: 10) {
                        Button {
                            followUp()
                        } label: {
                            Label("Ask a follow-up", systemImage: "bubble.left.and.text.bubble.right")
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        ShareLink(item: reply, subject: Text(title), preview: SharePreview(title)) {
                            Image(systemName: "square.and.arrow.up")
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .frame(width: 54, height: 54)
                                .glassEffect(.clear.interactive(), in: .circle)
                        }
                        .accessibilityLabel("Share summary")
                    }
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .frame(maxWidth: Layout.reading)
            .padding(24)
            .frame(maxWidth: .infinity)
            .animation(Motion.snappy, value: run.phase)
        }
        .browserSheetSurface(palette)
        .presentationDetents([.medium, .large])
        .presentationSizing(.form)
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .task {
            guard let tab = model.tab(tabID) else { return }
            run.start(session: model.session(for: tab), app: model)
        }
        .onDisappear { run.cancel() }
    }

    private var subtitle: String {
        switch run.phase {
        case .reading: "Reading the page…"
        case .writing:
            if let mac = run.macName { "Written on \(mac)" } else { run.page.map { OmniboxInput.displayHost($0.url) } ?? "Writing…" }
        default: run.page?.title ?? ""
        }
    }

    private func followUp() {
        Haptics.summon()
        let page = run.page
        let summary = run.text
        model.agent.newChat(page: page)
        model.agent.messages = [
            DisplayMessage(role: .user, text: "Summarize this page"),
            DisplayMessage(role: .assistant, text: summary),
        ]
        model.agent.chatTitle = page?.title ?? "Summary"
        model.showChat(chatID: nil, prompt: nil)
    }
}
