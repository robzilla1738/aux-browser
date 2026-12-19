import AuxCore
import SwiftUI

/// The native page "Browse for me" writes: the steps it took, the answer, and its sources.
struct BrowsePage: View {
    let tabID: UUID
    let query: String

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let run = model.browseRun(for: tabID, query: query)
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 12) {
                    VenueChip(macName: run.macName)
                    Text(query)
                        .font(AuxFont.display)
                        .displayTracking()
                        .foregroundStyle(palette.ink)
                }
                .padding(.top, 12)

                BrowseProgress(run: run)

                if run.phase == .paused {
                    Label("iOS paused this research. Your progress is saved. Retry to start a fresh search.", systemImage: "pause.circle")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                    Button("Retry Research", systemImage: "arrow.clockwise") { Task { await run.retry(app: model) } }
                        .buttonStyle(PrimaryButtonStyle())
                }

                if case .failed(let message) = run.phase {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(message)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                        if message.contains("Settings") {
                            Button("Open AI Settings") { model.sheet = .settings }
                                .font(AuxFont.row)
                                .foregroundStyle(palette.accentColor)
                        } else {
                            Button("Retry Research", systemImage: "arrow.clockwise") { Task { await run.retry(app: model) } }
                                .font(AuxFont.row)
                                .foregroundStyle(palette.accentColor)
                            Button("Search the web instead") {
                                model.navigate(tabID: tabID, to: model.settings.searchEngine.searchURL(for: query))
                            }
                            .font(AuxFont.row)
                            .foregroundStyle(palette.accentColor)
                        }
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
                }

                if !run.answer.isEmpty || run.phase == .writing {
                    VStack(alignment: .leading, spacing: 18) {
                        HStack {
                            SectionLabel(text: run.phase == .paused ? "Saved progress" : "Answer")
                            if !run.isWorking {
                                let reply = ShareableReply(markdown: run.answer, title: query, citations: run.citations)
                                ShareLink(item: reply, subject: Text(query), preview: SharePreview(query)) {
                                    Image(systemName: "square.and.arrow.up")
                                }
                                .accessibilityLabel("Share answer")
                            }
                        }
                        if run.answer.isEmpty {
                            LoadingSkeleton(.lines, count: 5)
                        } else {
                            MarkdownText(text: run.answer, citations: run.citations, isStreaming: run.phase == .writing)
                        }
                    }
                    .padding(20)
                    .background(palette.card, in: .rect(cornerRadius: 24))
                    .overlay(RoundedRectangle(cornerRadius: 24).strokeBorder(palette.hairline))
                    .transition(.opacity)
                }

                if run.phase == .done, !run.sources.filter({ $0.state == .read }).isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        SectionLabel(text: "Sources")
                        ForEach(run.sources.filter { $0.state == .read }) { source in
                            SourceRow(source: source, destinationURL: Self.destinationURL(for: source.id, citations: run.citations, sources: run.sources) ?? source.url)
                        }
                    }
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity))

                    Button {
                        Haptics.summon()
                        model.agent.newChat()
                        model.agent.messages = [
                            DisplayMessage(role: .user, text: query),
                            DisplayMessage(role: .assistant, text: run.answer, citations: run.citations),
                        ]
                        model.agent.chatTitle = query
                        model.showChat(chatID: nil, prompt: nil)
                    } label: {
                        Label("Ask a follow-up", systemImage: "bubble.left.and.text.bubble.right")
                    }
                    .buttonStyle(PrimaryButtonStyle())
                }
            }
            .frame(maxWidth: Layout.reading)
            .padding(.horizontal, 22)
            .padding(.bottom, 110)
            .frame(maxWidth: .infinity)
            .animation(Motion.snappy, value: run.phase)
        }
        .scrollEdgeEffectStyle(.soft, for: .vertical)
        .environment(\.openURL, OpenURLAction { url in
            if url.scheme == "aux-cite", let index = Int(url.host() ?? ""),
               let destination = Self.destinationURL(for: index, citations: run.citations, sources: run.sources) {
                Haptics.tap()
                model.open(destination)
                return .handled
            }
            model.open(url)
            return .handled
        })
        .task { run.start(app: model) }
    }

    /// Prefers the verified `#:~:text=` quote-fragment URL from `citations`, falling back to the raw source URL.
    static func destinationURL(for sourceID: Int, citations: [Citation], sources: [BrowseRun.Source]) -> URL? {
        citations.first(where: { $0.id == sourceID })?.url ?? sources.first(where: { $0.id == sourceID })?.url
    }
}

/// Where the work is happening: this device, or the Mac it's going out through.
private struct VenueChip: View {
    var macName: String?
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: macName == nil ? Device.symbol : "macbook")
                .font(.system(size: 11, weight: .semibold))
            Text(macName.map { "Browsing on \($0)" } ?? "Browsing on this \(Device.kind)")
                .font(AuxFont.meta)
        }
        .foregroundStyle(macName == nil ? palette.inkSecondary : palette.accentColor)
        .padding(.horizontal, 10)
        .frame(height: 26)
        .glassEffect(.regular, in: .capsule)
        .contentTransition(.opacity)
        .animation(Motion.snappy, value: macName)
    }
}

private struct SourceRow: View {
    let source: BrowseRun.Source
    let destinationURL: URL
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            Haptics.tap()
            model.open(destinationURL)
        } label: {
            HStack(spacing: 12) {
                Text("\(source.id)")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.accentColor)
                    .frame(width: 22, height: 22)
                    .background(palette.accentColor.opacity(0.14), in: .circle)
                FaviconView(url: source.url, size: 20, cornerRadius: 5)
                VStack(alignment: .leading, spacing: 1) {
                    Text(source.title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    HStack(spacing: 4) {
                        Text(OmniboxInput.displayHost(source.url))
                        if source.viaMac {
                            Text("·")
                            Image(systemName: "macbook").font(.system(size: 9, weight: .semibold))
                            Text("read on Mac")
                        }
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                }
                Spacer()
            }
            .padding(12)
            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.pressable)
    }
}
