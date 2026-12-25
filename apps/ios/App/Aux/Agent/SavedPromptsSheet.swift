import SwiftUI

struct SavedPromptsSheet: View {
    let scope: SavedPrompt.Scope
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var composing = false
    @State private var deleting: SavedPrompt?
    @State private var problem: String?
    @State private var restoring: UUID?
    @State private var restoreTask: Task<Void, Never>?

    private var agent: AgentStore { model.agent }
    private var matchesScope: Bool { agent.promptScope == scope }

    var body: some View {
        let prompts = matchesScope ? agent.promptStash.prompts(in: scope) : []
        NavigationStack {
            ZStack {
                SpaceBackdrop(palette: palette)
                if prompts.isEmpty, let error = problem ?? agent.promptStash.storageProblem {
                    ContentUnavailableView("Saved Prompts Unavailable", systemImage: "exclamationmark.triangle", description: Text(error))
                } else if prompts.isEmpty {
                    ContentUnavailableView("No Saved Prompts", systemImage: "tray", description: Text("Tap + to write a prompt here, or choose Save Draft in the composer."))
                } else {
                    List {
                        Section {
                            ForEach(prompts) { prompt in
                                Button { restoreTask = Task { await restore(prompt) } } label: { row(prompt) }
                                    .buttonStyle(.plain)
                                    .disabled(restoring != nil || !agent.canModifyStashedDraft)
                                    .accessibilityHint("Restore to the composer for editing.")
                                    .swipeActions {
                                        Button(role: .destructive) { deleting = prompt } label: {
                                            Label("Remove", systemImage: "trash")
                                        }
                                        .disabled(restoring != nil)
                                    }
                                    .contextMenu {
                                        Button(role: .destructive) { deleting = prompt } label: {
                                            Label("Remove", systemImage: "trash")
                                        }
                                        .disabled(restoring != nil)
                                    }
                            }
                        } footer: {
                            Text(problem ?? agent.promptStash.storageProblem ?? "Restoring keeps a saved copy and preserves your current draft.")
                        }
                        .themedRows()
                    }
                    .scrollContentBackground(.hidden)
                }
            }
            .navigationTitle("Saved Prompts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("New saved prompt", systemImage: "plus") { composing = true }
                        .disabled(!matchesScope || restoring != nil)
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .sheet(isPresented: $composing) {
            NewSavedPrompt { text in
                guard agent.promptScope == scope else { throw CancellationError() }
                _ = try await agent.promptStash.save(.init(text: text, page: nil, files: []), in: scope)
                problem = nil
            }
        }
        .onChange(of: matchesScope) { _, matches in if !matches { dismiss() } }
        .onDisappear { restoreTask?.cancel() }
        .alert("Remove Saved Prompt?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { item in
            Button("Remove", role: .destructive) {
                guard matchesScope else { return }
                do { try agent.promptStash.remove(item.id, in: scope) }
                catch { problem = error.localizedDescription }
            }
            Button("Cancel", role: .cancel) {}
        } message: { item in
            Text(item.title)
        }
        .usesFullWidth()
    }

    private func row(_ prompt: SavedPrompt) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "tray")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
            VStack(alignment: .leading, spacing: 4) {
                Text(prompt.title)
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 4 : 2)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { details(prompt) }
                        .fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 4) { details(prompt) }
                }
                .labelStyle(.titleAndIcon)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
            }
            Spacer(minLength: 8)
            if restoring == prompt.id {
                ProgressView()
            } else {
                Image(systemName: "arrow.turn.down.left")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .accessibilityHidden(true)
            }
        }
        .frame(minHeight: 44)
        .contentShape(.rect)
    }

    @ViewBuilder
    private func details(_ prompt: SavedPrompt) -> some View {
        if !prompt.files.isEmpty {
            Label("\(prompt.files.count) \(prompt.files.count == 1 ? "file" : "files")", systemImage: "paperclip")
        }
        if prompt.page != nil { Label("Page", systemImage: "square.on.square") }
        Text(prompt.date, style: .relative)
    }

    private func restore(_ prompt: SavedPrompt) async {
        guard restoring == nil else { return }
        restoring = prompt.id
        defer { restoring = nil }
        do {
            try await agent.restoreStashedDraft(prompt.id, in: scope)
            Haptics.success()
            dismiss()
        } catch is CancellationError {
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// Write into the original chat’s stash without borrowing the composer or its attachments.
private struct NewSavedPrompt: View {
    let save: (String) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool
    @State private var text = ""
    @State private var saving = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Write a prompt", text: $text, axis: .vertical)
                        .font(AuxFont.body)
                        .focused($focused)
                        .lineLimit(5...16)
                        .disabled(saving)
                } footer: {
                    if let problem { Text(problem) }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("New Saved Prompt")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        guard !saving else { return }
                        saving = true
                        Task {
                            defer { saving = false }
                            do {
                                try await save(text)
                                Haptics.tick()
                                dismiss()
                            } catch { problem = error.localizedDescription }
                        }
                    }
                    .disabled(saving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .onAppear { focused = true }
        .interactiveDismissDisabled(saving)
        .usesFullWidth()
    }
}
