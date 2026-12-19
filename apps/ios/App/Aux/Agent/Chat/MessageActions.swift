import AuxRemote
import SwiftUI

/// What a long-press on a message offers, as the desktop's message actions: copy it, quote it into the composer, and
/// in a Mac chat edit it and run again from there, rewind to before it, fork a new chat from it, or pin it into or
/// leave it out of the model's context.
struct MessageMenu: View {
    let message: DisplayMessage
    var edit: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.focusComposer) private var focusComposer

    private var agent: AgentStore { model.agent }
    /// A Mac chat of your own (not a sub-agent's), whose messages the Mac can rewind, edit and fork from.
    private var mutable: Bool {
        agent.supportsRemoteChatMutations && agent.remoteSession != nil && !agent.isSubagentChat
    }

    /// A sent message of a chat at rest can be rewound to, the chat's files with it when it works in a repository.
    private var rewinds: Bool {
        agent.canRewindRemote && agent.remoteSession != nil && message.role == .user && !agent.isRunning
    }

    var body: some View {
        Button("Copy", systemImage: "doc.on.doc") {
            UIPasteboard.general.string = message.text
            Haptics.success()
        }
        if message.role == .assistant {
            let reply = ShareableReply(message: message, chatTitle: agent.chatTitle)
            ShareLink(item: reply, subject: Text(reply.title), preview: SharePreview(reply.title))
        }
        Button("Quote", systemImage: "text.quote") {
            agent.draft = Self.quoting(message.text, into: agent.draft)
            Haptics.tick()
            focusComposer()
        }
        if mutable || rewinds {
            Section {
                if mutable, message.role == .user {
                    Button("Edit and Run Again…", systemImage: "pencil", action: edit)
                }
                if rewinds {
                    Button("Rewind to Here", systemImage: "arrow.uturn.backward") {
                        Task { await agent.rewindRemote(to: message.id) }
                    }
                }
                if mutable {
                    Button("Fork from Here", systemImage: "arrow.branch") {
                        Task { await agent.forkRemoteChat(from: message.id) }
                    }
                }
            }
        }
        if controlsContext {
            let pinned = agent.isMessagePinned(message)
            let excluded = agent.isMessageExcluded(message)
            Section("Context") {
                Button(pinned ? "Unpin from Context" : "Pin to Context", systemImage: pinned ? "pin.slash" : "pin") {
                    Task { await agent.toggleMessagePin(message) }
                }
                Button(excluded ? "Include in Context" : "Exclude from Context", systemImage: excluded ? "eye" : "eye.slash") {
                    Task { await agent.toggleMessageExclude(message) }
                }
            }
        }
    }

    /// A message of your own Mac chat the Mac can pin into, or leave out of, what the model reads.
    private var controlsContext: Bool {
        agent.remoteSession != nil && !agent.isSubagentChat && agent.messageControlKey(for: message) != nil
    }

    /// The message as a Markdown quote, on its own above whatever was already typed.
    static func quoting(_ text: String, into draft: String) -> String {
        let quote = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.isEmpty ? ">" : "> \($0)" }
            .joined(separator: "\n")
        let typed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return typed.isEmpty ? "\(quote)\n\n" : "\(quote)\n\n\(typed)"
    }
}

/// A small sheet with one field, in place of an alert used as a form: renaming a chat, or editing a sent message.
struct ChatTextSheet: View {
    var title: String
    var placeholder: String
    var initial: String
    var multiline = false
    var footer: String?
    var save: (String) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    /// A one-line field's room under the header, growing with its text.
    @ScaledMetric(relativeTo: .body) private var fieldRoom: CGFloat = 108
    @State private var text = ""
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(placeholder, text: $text, axis: multiline ? .vertical : .horizontal)
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                        .tint(palette.ink)
                        .lineLimit(multiline ? 3...12 : 1...1)
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit(finish)
                } footer: {
                    if let footer { Text(footer).font(AuxFont.meta) }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader(title) { if !trimmed.isEmpty { save(trimmed) } }
        }
        // One line gets a sheet that fits it, and nothing to pull it taller into.
        .presentationDetents(multiline ? [.medium, .large] : [.height(132 + fieldRoom)])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear {
            text = initial
            focused = true
        }
    }

    /// Return saves as Done does.
    private func finish() {
        guard !trimmed.isEmpty else { return }
        save(trimmed)
        dismiss()
    }
}
