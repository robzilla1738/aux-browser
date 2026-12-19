import AuxRemote
import SwiftUI

/// Puts one chat or several into a thread group: a new one by name, or one their Mac already has. Rows from several
/// Macs join a group of that name on each.
struct InboxGroupSheet: View {
    var rows: [InboxRow]

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @FocusState private var focused: Bool

    private var remote: RemoteStore { model.remote }
    private var hostIDs: Set<String> { Set(rows.map(\.host.id)) }

    /// Groups that exist on every Mac the rows are on, so joining one means the same group for all of them.
    private var shared: [(id: String, name: String)] {
        guard let first = hostIDs.first else { return [] }
        let others = hostIDs.subtracting([first]).map { Set(remote.inboxGroups(on: $0).map(\.id)) }
        return remote.inboxGroups(on: first).filter { group in others.allSatisfy { $0.contains(group.id) } }
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        TextField("New group name", text: $name)
                            .font(AuxFont.body)
                            .focused($focused)
                            .submitLabel(.done)
                            .onSubmit(createGroup)
                    } footer: {
                        Text("Groups keep related threads together on your Mac and here.").font(AuxFont.meta)
                    }
                    if !shared.isEmpty {
                        Section("Add to") {
                            ForEach(shared, id: \.id) { group in
                                Button {
                                    join(id: group.id, name: group.name)
                                } label: {
                                    Label(group.name, systemImage: "folder")
                                        .foregroundStyle(palette.ink)
                                }
                            }
                        }
                    }
                    if rows.contains(where: { $0.session.groupID != nil }) {
                        Section {
                            Button("Remove from Group", role: .destructive) {
                                rows.filter { $0.session.groupID != nil }.forEach {
                                    remote.setGroup($0.session, groupID: nil, groupName: nil, host: $0.host.id)
                                }
                                dismiss()
                            }
                            .font(AuxFont.row)
                        }
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader(rows.count == 1 ? "Group" : "Group \(rows.count) Chats") { createGroup() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear { focused = shared.isEmpty }
    }

    private func createGroup() {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        // One id for all of them, so several chats land in the same new group (the Mac keeps an id it's given).
        join(id: "grp_\(UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "").prefix(12))", name: clean)
    }

    private func join(id: String, name: String) {
        rows.forEach { remote.setGroup($0.session, groupID: id, groupName: name, host: $0.host.id) }
        dismiss()
    }
}

/// Answers a chat's open question card from the inbox: each question's choices or a typed answer, then Send, without
/// opening the chat. Stop & Cancel interrupts the waiting run, as the card's Cancel does.
struct InboxQuickAnswerSheet: View {
    var row: InboxRow

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var picks: [String: Set<Int>] = [:]
    @State private var typed: [String: String] = [:]
    @State private var sending = false
    @State private var cancelling = false

    private var questions: [RemoteSuspension.Question] { row.session.suspension?.questions ?? [] }
    private var busy: Bool { sending || cancelling }

    /// Formats one question's answer in the exact wire shape the Mac expects: preserving secret whitespace,
    /// prefixing custom answers typed alongside options with `custom: `, and passing `selectedIndices` for picks.
    static func buildAnswer(for question: RemoteSuspension.Question, picks: Set<Int>, typed: String) -> RemoteSuspensionResponse.QuestionAnswer? {
        let hasTyped = question.secret ? !typed.isEmpty : !typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasTyped {
            let answerText: String
            if question.options.isEmpty {
                answerText = question.secret ? typed : typed.trimmingCharacters(in: .whitespacesAndNewlines)
            } else if question.secret {
                answerText = "custom: \(typed)"
            } else {
                answerText = RemoteSuspensionResponse.custom(typed)
            }
            return RemoteSuspensionResponse.QuestionAnswer(
                header: question.header,
                answer: answerText,
                selectedIndices: question.options.isEmpty ? nil : []
            )
        }
        let valid = picks.sorted().filter { question.options.indices.contains($0) }
        guard !valid.isEmpty else { return nil }
        let labels = valid.map { question.options[$0].label }.joined(separator: ", ")
        let indices = valid.map { question.options[$0].originalIndex ?? $0 }
        return RemoteSuspensionResponse.QuestionAnswer(
            header: question.header,
            answer: labels,
            selectedIndices: indices
        )
    }

    private func builtAnswer(for question: RemoteSuspension.Question) -> RemoteSuspensionResponse.QuestionAnswer? {
        Self.buildAnswer(for: question, picks: picks[question.id] ?? [], typed: typed[question.id] ?? "")
    }

    private var canSend: Bool { !questions.isEmpty && !busy && questions.allSatisfy { builtAnswer(for: $0) != nil } }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(row.session.displayTitle)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    if let elicit = row.session.suspension?.mcpElicitation { elicitation(elicit) }
                }
                ForEach(questions) { question in
                    Section {
                        questionRows(question)
                    } header: {
                        if question.header != question.question { Text(question.header) }
                    }
                }
                Section {
                    Button(role: .destructive) {
                        Task { await cancelQuestion() }
                    } label: {
                        HStack(spacing: 8) {
                            if cancelling {
                                RemoteSpinner(color: Brand.dangerText(isDark: palette.isDark), lineWidth: 1.5).frame(width: 14, height: 14)
                            }
                            Text("Stop & Cancel Question")
                        }
                        .font(AuxFont.row)
                        .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(.rect)
                    }
                    .disabled(busy)
                    .accessibilityHint("Stops the chat’s run without answering")
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(questions.count > 1 ? "Answer (\(questions.count))" : "Answer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if sending {
                        RemoteSpinner(color: palette.ink, lineWidth: 1.5).frame(width: 16, height: 16)
                            .accessibilityLabel("Sending answer")
                    } else {
                        Button("Send") { Task { await send() } }
                            .fontWeight(.semibold)
                            .accessibilityLabel("Send answer")
                            .disabled(!canSend)
                    }
                }
            }
        }
        .interactiveDismissDisabled(busy)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    @ViewBuilder
    private func elicitation(_ elicit: RemoteSuspension.McpElicitation) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("MCP · \(elicit.server)")
                .font(AuxFont.meta.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
            if let message = elicit.message, !message.isEmpty {
                Text(message)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
        if elicit.mode == .url, let url = elicit.url {
            Button {
                Haptics.open()
                dismiss()
                model.open(url)
            } label: {
                Label("Open \(url.host() ?? url.absoluteString)", systemImage: "arrow.up.right.square")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder
    private func questionRows(_ question: RemoteSuspension.Question) -> some View {
        Text(question.question)
            .font(AuxFont.row)
            .foregroundStyle(palette.ink)
            .fixedSize(horizontal: false, vertical: true)
        ForEach(Array(question.options.enumerated()), id: \.offset) { index, option in
            optionRow(option, index: index, of: question)
        }
        let field = Binding(get: { typed[question.id] ?? "" }, set: { text in
            typed[question.id] = text
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { picks[question.id] = nil }
        })
        let prompt = palette.prompt(question.options.isEmpty ? "Type your answer" : "Or type your own answer")
        Group {
            if question.secret {
                SecureField("Answer", text: field, prompt: prompt)
            } else {
                TextField("Answer", text: field, prompt: prompt, axis: .vertical)
                    .lineLimit(1...6)
            }
        }
        .font(AuxFont.body)
        .frame(minHeight: 44)
        .disabled(busy)
    }

    private func optionRow(_ option: RemoteSuspension.Option, index: Int, of question: RemoteSuspension.Question) -> some View {
        let chosen = picks[question.id]?.contains(index) == true && (typed[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return Button {
            Haptics.tick()
            var current = picks[question.id] ?? []
            if question.multiple {
                if current.contains(index) { current.remove(index) } else { current.insert(index) }
            } else {
                current = current == [index] ? [] : [index]
            }
            picks[question.id] = current
            typed[question.id] = nil
        } label: {
            HStack(spacing: 12) {
                if question.multiple {
                    Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                        .font(AuxFont.headline)
                        .foregroundStyle(chosen ? palette.ink : palette.inkTertiary)
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                    if let detail = option.detail, !detail.isEmpty {
                        Text(detail)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if !question.multiple, chosen {
                    Image(systemName: "checkmark")
                        .font(AuxFont.row.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(chosen ? [.isSelected, .isButton] : .isButton)
        .accessibilityHint(question.multiple ? "Toggles this choice" : "Chooses this answer")
    }

    private func send() async {
        let answers = questions.compactMap(builtAnswer(for:))
        guard answers.count == questions.count else { return }
        sending = true
        defer { sending = false }
        if await model.quickAnswerQuestion(row, answers: answers) { dismiss() }
    }

    private func cancelQuestion() async {
        cancelling = true
        defer { cancelling = false }
        if await model.cancelQuestion(row) { dismiss() }
    }
}

extension View {
    /// The inbox's small sheets: rename, group, snooze, answering a question, and renaming a Mac.
    func inboxSheets(_ state: InboxState, model: AppModel, palette: AuxPalette) -> some View {
        @Bindable var inbox = state
        return self
            .sheet(item: $inbox.answeringQuestion) { row in
                InboxQuickAnswerSheet(row: row)
                    .environment(model)
                    .environment(\.palette, palette)
            }
            #if DEBUG
            .task {
                guard model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxInboxQuickAnswerDemo"), state.answeringQuestion == nil,
                      let row = model.remote.inboxRows(allMacs: state.allMacs).first(where: \.canQuickAnswerQuestion) else { return }
                state.answeringQuestion = row
            }
            #endif
            .sheet(item: $inbox.renaming) { row in
                FieldSheet(title: "Rename Chat", placeholder: "Title", initial: row.session.displayTitle) { title in
                    model.remote.rename(row.session, to: title, host: row.host.id)
                }
                .environment(\.palette, palette)
            }
            .sheet(item: Binding(get: { inbox.grouping.map(RowBatch.init) }, set: { inbox.grouping = $0?.rows })) { batch in
                InboxGroupSheet(rows: batch.rows)
                    .environment(model)
                    .environment(\.palette, palette)
            }
            .sheet(item: Binding(get: { inbox.snoozing.map(RowBatch.init) }, set: { inbox.snoozing = $0?.rows })) { batch in
                SnoozeThreadSheet(rows: batch.rows)
                    .environment(model)
                    .environment(\.palette, palette)
            }
            .sheet(item: $inbox.renamingMac) { mac in
                FieldSheet(title: "Rename Mac", placeholder: "Name", initial: mac.name,
                                footer: "Only on this \(Device.kind). The Mac calls itself “\(mac.macName)”.",
                                alternative: mac.nickname == nil ? nil : (title: "Use “\(mac.macName)”", action: { model.remote.rename(mac, to: "") })) { name in
                    model.remote.rename(mac, to: name)
                }
                .environment(\.palette, palette)
            }
    }
}

/// Rows a sheet acts on together.
private struct RowBatch: Identifiable {
    var rows: [InboxRow]
    var id: String { rows.map(\.id).joined(separator: ",") }
}
