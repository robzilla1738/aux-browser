import AuxRemote
import SwiftUI

enum MessageDetail: String, CaseIterable, Codable {
    case copy, share, pin, exclude, work, time, ttft, speed, tokens, cost

    static let actions: [Self] = [.copy, .share, .pin, .exclude]
    static let information: [Self] = [.work, .time, .ttft, .speed, .tokens, .cost]

    var title: String {
        switch self {
        case .copy: "Copy"
        case .share: "Share"
        case .pin: "Pin to context"
        case .exclude: "Exclude from context"
        case .work: "Work summary"
        case .time: "Timestamp"
        case .ttft: "Time to first token"
        case .speed: "Tokens per second"
        case .tokens: "Tokens"
        case .cost: "Cost"
        }
    }

    /// The same disclosure for live and finished replies. Format only visible
    /// fields so a stream with the defaults does no per-token formatting.
    static func summary(_ message: DisplayMessage, showing: Set<Self>) -> String? {
        var parts: [String] = []
        if showing.contains(.time), let timestamp = message.remoteTimestampMs {
            parts.append(Date(timeIntervalSince1970: Double(timestamp) / 1000).formatted(date: .omitted, time: .shortened))
        }
        let stats = message.telemetry
        if showing.contains(.work), let elapsed = stats?.elapsedMs, elapsed >= 0 {
            parts.append("Worked for " + seconds(Double(elapsed)))
        }
        if showing.contains(.ttft), let first = stats?.ttftMs, first >= 0 {
            parts.append(seconds(first) + " TTFT")
        }
        if showing.contains(.speed), let rate = stats?.tokensPerSec, rate > 0 {
            parts.append("\(rate.formatted(.number.precision(.fractionLength(0...1)))) tok/s")
        }
        if showing.contains(.tokens), let tokens = stats?.outputTokens, tokens >= 0 {
            parts.append("\(tokens.formatted()) tokens")
        }
        if showing.contains(.cost), let cost = stats?.costUsd, cost > 0 {
            let formatted = cost.formatted(.currency(code: "USD").precision(.fractionLength(cost < 0.01 ? 4 : 3)))
            parts.append((stats?.estimated == true ? "≈" : "") + formatted)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func seconds(_ ms: Double) -> String {
        if ms < 1000 { return "\(ms.formatted(.number.precision(.fractionLength(0))))ms" }
        return "\((ms / 1000).formatted(.number.precision(.fractionLength(0...1))))s"
    }
}

struct MessageDetailSettings: View {
    @Environment(\.palette) private var palette
    @Environment(AppModel.self) private var model

    var body: some View {
        Form {
            Group {
                Section {
                    choices(MessageDetail.actions)
                } header: { Text("Actions") } footer: {
                    Text("Choose what stays visible under replies. Touch and hold a reply for details and more actions.")
                }
                Section("Details") {
                    choices(MessageDetail.information)
                }
                Section {
                    let all = model.settings.messageDetails.count == MessageDetail.allCases.count
                    Button(all ? "Clear all" : "Select all") {
                        model.settings.messageDetails = all ? [] : Set(MessageDetail.allCases)
                    }
                    if !all && !model.settings.messageDetails.isEmpty {
                        Button("Clear all") { model.settings.messageDetails = [] }
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Message Details")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func choices(_ fields: [MessageDetail]) -> some View {
        ForEach(fields, id: \.self) { field in
            Toggle(field.title, isOn: Binding(
                get: { model.settings.messageDetails.contains(field) },
                set: { if $0 { model.settings.messageDetails.insert(field) } else { model.settings.messageDetails.remove(field) } }
            ))
        }
    }
}

struct ReplyDetails: View {
    let message: DisplayMessage
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var copied = false

    private var agent: AgentStore { model.agent }
    private var shown: Set<MessageDetail> { model.settings.messageDetails }

    var body: some View {
        let summary = MessageDetail.summary(message, showing: shown)
        VStack(alignment: .leading, spacing: 2) {
            if !message.isStreaming {
                HStack(spacing: 0) {
                    if shown.contains(.copy) {
                        Button {
                            UIPasteboard.general.items = [reply.pasteboardItem]
                            Haptics.success()
                            copied = true
                            AccessibilityNotification.Announcement("Copied").post()
                        } label: {
                            glyph(copied ? "checkmark" : "doc.on.doc")
                        }
                        .accessibilityLabel(copied ? "Copied" : "Copy")
                    }
                    if shown.contains(.share) {
                        ShareLink(item: reply, subject: Text(reply.title), preview: SharePreview(reply.title)) { glyph("square.and.arrow.up") }
                            .accessibilityLabel("Share")
                    }
                    if agent.remoteSession != nil, !agent.isSubagentChat, agent.messageControlKey(for: message) != nil {
                        if shown.contains(.pin) {
                            let pinned = agent.isMessagePinned(message)
                            Button {
                                Task { await agent.toggleMessagePin(message) }
                            } label: { glyph(pinned ? "pin.slash" : "pin") }
                                .accessibilityLabel(pinned ? "Unpin from context" : "Pin to context")
                        }
                        if shown.contains(.exclude) {
                            let excluded = agent.isMessageExcluded(message)
                            Button {
                                Task { await agent.toggleMessageExclude(message) }
                            } label: { glyph(excluded ? "eye" : "eye.slash") }
                                .accessibilityLabel(excluded ? "Include in context" : "Exclude from context")
                        }
                    }
                }
                .buttonStyle(.plain)
                .font(.system(size: 15))
                .padding(.leading, -12)
            }
            if let summary {
                Text(verbatim: summary)
                    .font(AuxFont.meta).monospacedDigit()
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(summary.replacingOccurrences(of: "TTFT", with: "time to first token")
                        .replacingOccurrences(of: "tok/s", with: "tokens per second"))
            }
        }
        .foregroundStyle(palette.inkTertiary)
        .task(id: copied) {
            guard copied else { return }
            do { try await Task.sleep(for: .seconds(1.6)) } catch { return }
            withAnimation(Motion.snappy) { copied = false }
        }
    }

    private var reply: ShareableReply {
        ShareableReply(message: message, chatTitle: agent.chatTitle)
    }

    private func glyph(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .contentTransition(.symbolEffect(.replace))
            .frame(width: 44, height: 44)
            .contentShape(.rect)
    }
}
