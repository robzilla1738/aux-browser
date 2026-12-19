import AuxRemote
import SwiftUI

/// What waits to go into the chat, from the cluster's "queued": each message can be sent now, edited where it is,
/// moved or removed, as the desktop's queue over its composer allows.
struct ChatQueueSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var editing: Double?
    @State private var editText = ""
    @State private var busy: Double?
    @FocusState private var fieldFocused: Bool

    private var agent: AgentStore { model.agent }
    private var paused: Bool { !agent.isRunning && agent.pendingSuspension == nil }

    var body: some View {
        let held = model.heldInOpenChat
        NavigationStack {
            List {
                if paused, held.contains(where: { if case .mac = $0 { true } else { false } }), model.remote.isReady, !model.remote.isDemo {
                    Section {
                        Button {
                            agent.resumeMacQueue()
                            dismiss()
                        } label: {
                            Label("Send the Queue", systemImage: "play.fill")
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                                .frame(minHeight: 44)
                        }
                    } footer: {
                        Text("The chat stopped with these still waiting.").font(AuxFont.meta)
                    }
                    .themedRows()
                }
                Section {
                    ForEach(held) { item in
                        switch item {
                        case .mac(let message): row(message, in: held)
                        case .phone(let text): phoneRow(text)
                        }
                    }
                }
                .themedRows()
                if held.isEmpty {
                    Text("Nothing waiting.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .listRowBackground(Color.clear)
                }
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader("Queued")
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onChange(of: held.isEmpty) { _, empty in if empty { dismiss() } }
    }

    private func when(_ message: RemoteHeldMessage) -> String {
        if paused { return "Paused in the queue" }
        return message.kind == .steering ? "Goes in after this step" : "Sends after this reply"
    }

    private func row(_ message: RemoteHeldMessage, in held: [ChatHeldItem]) -> some View {
        let isEditing = editing == message.timestamp
        let siblings = held.compactMap { if case .mac(let other) = $0, other.kind == message.kind { other } else { nil } }
        let place = siblings.firstIndex(of: message) ?? 0
        return VStack(alignment: .leading, spacing: 10) {
            Text(when(message))
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
            if isEditing {
                TextField("Message", text: $editText, axis: .vertical)
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1...8)
                    .focused($fieldFocused)
                HStack(spacing: 10) {
                    Button("Cancel") { editing = nil }
                        .buttonStyle(SecondaryButtonStyle(size: .compact))
                    Button("Save") {
                        let text = editText
                        editing = nil
                        run(message) { await model.editHeld(message, to: text) }
                    }
                    .buttonStyle(PrimaryButtonStyle(size: .compact))
                    .disabled(editText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            } else {
                Text(message.text)
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .lineLimit(6)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    Button("Send Now") { run(message) { await model.sendHeldNow(message) } }
                        .buttonStyle(PrimaryButtonStyle(size: .compact))
                    Button("Edit") {
                        editText = message.text
                        editing = message.timestamp
                        fieldFocused = true
                    }
                    .buttonStyle(SecondaryButtonStyle(size: .compact))
                    Button {
                        run(message) { await model.removeHeld(message) }
                    } label: {
                        Image(systemName: "trash")
                    }
                    .buttonStyle(SecondaryButtonStyle(size: .compact))
                    .frame(width: 56)
                    .accessibilityLabel("Remove")
                }
            }
        }
        .padding(.vertical, 6)
        .disabled(busy == message.timestamp)
        .opacity(busy == message.timestamp ? 0.5 : 1)
        .contextMenu {
            if place > 0 {
                Button("Move Up", systemImage: "arrow.up") { run(message) { await model.moveHeld(message, by: -1) } }
            }
            if place < siblings.count - 1 {
                Button("Move Down", systemImage: "arrow.down") { run(message) { await model.moveHeld(message, by: 1) } }
            }
        }
        .swipeActions(edge: .trailing) {
            Button("Remove", systemImage: "trash", role: .destructive) { run(message) { await model.removeHeld(message) } }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAction(named: "Send now") { run(message) { await model.sendHeldNow(message) } }
        .accessibilityAction(named: "Remove") { run(message) { await model.removeHeld(message) } }
    }

    /// The message queued on this device while its own agent answers: it goes next, or back into the composer.
    private func phoneRow(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Sends after this reply")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
            Text(text)
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .lineLimit(6)
            Button("Edit in Composer") {
                Haptics.tick()
                agent.unqueuePrompt()
                dismiss()
            }
            .buttonStyle(SecondaryButtonStyle(size: .compact))
            .fixedSize()
        }
        .padding(.vertical, 6)
    }

    private func run(_ message: RemoteHeldMessage, _ work: @escaping () async -> Void) {
        busy = message.timestamp
        Task {
            await work()
            busy = nil
        }
    }
}
