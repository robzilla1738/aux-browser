import SwiftUI

/// Sends wait here while their Mac or chat is busy. The rows show which Mac will receive them even if the user
/// switched Macs after sending.
struct RemoteOutboxSheet: View {
    var session: String?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var removal: OutboxPrompt?
    @State private var problem: String?

    private var palette: AuxPalette { model.palette }
    private var outbox: RemoteOutbox { model.remote.outbox }
    private var prompts: [OutboxPrompt] {
        outbox.forAccount(model.remote.account).filter { session == nil || $0.session == session }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let problem = outbox.storageProblem {
                        Label(problem, systemImage: "exclamationmark.circle")
                            .foregroundStyle(palette.inkSecondary)
                    } else if prompts.isEmpty {
                        ContentUnavailableView("Outbox is empty", systemImage: "tray")
                    }
                    ForEach(prompts) { prompt in row(prompt) }
                }
                .frame(maxWidth: Layout.reading, alignment: .leading)
                .padding(22)
                .frame(maxWidth: .infinity)
            }
            .background(palette.background.ignoresSafeArea())
            .navigationTitle("Outbox")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .tint(palette.ink)
        .preferredColorScheme(palette.colorScheme)
        .alert("Remove queued message?", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }), presenting: removal) { prompt in
            Button("Keep", role: .cancel) {}
            Button("Remove", role: .destructive) {
                perform {
                    try outbox.remove(prompt.id, allowingSubmitted: prompt.submitted)
                    model.agent.outboxPromptRemoved(prompt)
                }
            }
        } message: { prompt in
            if prompt.submitted {
                Text("\(prompt.hostName) may already have accepted this message. Removing it here stops retries.")
            } else {
                Text("This message will leave the outbox on this device.")
            }
        }
        .alert("Couldn’t Update the Outbox", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(problem ?? "") }
        .usesFullWidth()
    }

    private func row(_ prompt: OutboxPrompt) -> some View {
        let shown = AgentStore.userDisplayText(of: prompt.text)
        return VStack(alignment: .leading, spacing: 8) {
            Text(shown.isEmpty ? "Attachments" : shown)
                .font(AuxFont.body.weight(.medium))
                .foregroundStyle(palette.ink)
                .textSelection(.enabled)
            ForEach(prompt.files) { file in
                ShareLink(item: outbox.file(file, of: prompt), preview: SharePreview(file.name)) {
                    Label(file.name, systemImage: "paperclip")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.ink)
                        .frame(minHeight: 35)
                }
            }
            Text("\(prompt.hostName) · \(prompt.chatTitle ?? "New chat")")
                .font(AuxFont.meta.weight(.medium))
                .foregroundStyle(palette.ink)
            let sending = outbox.sending.contains(prompt.id)
            Label(status(of: prompt, sending: sending), systemImage: sending ? "arrow.up.circle" : "clock")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 14) { actions(prompt, sending: sending) }
                VStack(alignment: .leading, spacing: 0) { actions(prompt, sending: sending) }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 14))
    }

    @ViewBuilder
    private func actions(_ prompt: OutboxPrompt, sending: Bool) -> some View {
        if prompt.problem != nil, !sending {
            Button("Retry") { perform { try outbox.retry(prompt.id) } }
                .frame(minHeight: 44)
        }
        Button(prompt.submitted ? "Remove from Outbox" : "Cancel Send") { removal = prompt }
            .frame(minHeight: 44)
    }

    private func status(of prompt: OutboxPrompt, sending: Bool) -> String {
        if sending { return "Sending…" }
        if let problem = prompt.problem { return problem }
        if prompt.submitted { return "Waiting for confirmation" }
        return "Waiting to send"
    }

    private func perform(_ action: () throws -> Void) {
        do { try action() } catch { problem = error.localizedDescription }
    }
}
