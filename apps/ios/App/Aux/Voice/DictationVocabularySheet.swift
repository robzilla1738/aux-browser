import SwiftUI

/// Words the microphone should know: names, products and terms that dictation would otherwise spell wrong. Speaking a
/// message in these chats, Aux hands them to speech recognition as hints, so "Geist" isn't heard as "guest".
struct DictationVocabularySheet: View {
    let scope: DictationVocabulary.Scope
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var words: [String] = []
    @State private var entry = ""
    @State private var loaded = false
    @State private var saving = false
    @State private var failure: String?
    @FocusState private var typing: Bool

    private var wordLimit: Int {
        model.vocabularyWordLimit(in: scope)
    }

    private var overflow: Int {
        DictationVocabulary.overflowCount(in: words, limit: wordLimit)
    }

    private var hasMergedOverflow: Bool {
        overflow > 0 && model.sharedVocabularyProject(in: scope) != nil && !model.dictationVocabulary.words(in: scope).isEmpty
    }

    private var issue: String? {
        if overflow > 0 { return "Remove \(overflow) or trim to \(wordLimit) words to save." }
        if !words.allSatisfy(DictationVocabulary.isTerm) { return "Keep each one to \(DictationVocabulary.maxWordLength) characters or less." }
        return nil
    }

    /// What's typed, split at line breaks so a pasted list adds each line.
    private var entered: [String] {
        DictationVocabulary.normalize(entry.components(separatedBy: .newlines))
            .filter { term in !words.contains { $0.caseInsensitiveCompare(term) == .orderedSame } }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    explainer
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 8, trailing: 4))
                }
                if overflow > 0 {
                    Section {
                        overflowBanner
                    }
                    .themedRows()
                }
                Section {
                    HStack(spacing: 10) {
                        TextField("Add a name or phrase", text: $entry)
                            .font(AuxFont.body)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .focused($typing)
                            .onSubmit(add)
                        if !entered.isEmpty {
                            Button("Add", action: add)
                                .font(AuxFont.row)
                                .foregroundStyle(palette.accentColor)
                                .buttonStyle(.plain)
                                .transition(.opacity)
                        }
                    }
                    .frame(minHeight: 44)
                    .animation(Motion.snappy, value: entered.isEmpty)
                    ForEach(Array(words.enumerated()), id: \.element) { index, word in
                        HStack(spacing: 10) {
                            Text(word)
                                .font(AuxFont.body)
                                .foregroundStyle(index >= wordLimit ? palette.inkSecondary : palette.ink)
                            if index >= wordLimit {
                                Spacer(minLength: 4)
                                Text("Over limit")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkSecondary)
                            }
                        }
                    }
                    .onDelete { words.remove(atOffsets: $0) }
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if let problem = issue ?? failure {
                            Text(problem).foregroundStyle(palette.ink)
                        } else if words.isEmpty {
                            Text("Try a teammate’s name, your app’s name, or a library you use.")
                        } else {
                            Text("\(words.count) of \(wordLimit). Swipe one to remove it.")
                        }
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Dictation Words")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { Task { await save() } }
                        .fontWeight(.semibold)
                        .disabled(!loaded || saving || issue != nil)
                }
            }
        }
        .task {
            guard !loaded else { return }
            words = model.vocabularyWords(in: scope)
            loaded = true
        }
        .onChange(of: words) { failure = nil }
        .usesFullWidth()
    }

    private var explainer: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: "mic")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(width: 36, height: 36)
                .background(palette.ink.opacity(0.08), in: .circle)
            VStack(alignment: .leading, spacing: 4) {
                Text("Words the mic should know")
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                Text("Names and terms dictation gets wrong. When you speak a message \(place), Aux listens for these and spells them your way.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// Where these words apply, in the explainer's sentence.
    private var place: String {
        switch scope {
        case .space(let id):
            let name = model.spaces.first { $0.id == id }?.name
            return name.map { "in a \($0) chat on this \(Device.kind)" } ?? "in a chat on this \(Device.kind)"
        case .mac(_, let host, let project):
            let mac = model.remote.hosts.first { $0.id == host }?.name ?? "your Mac"
            if let name = model.sharedVocabularyProject(in: scope)?.name ?? model.remote.project(project)?.name {
                return "in \(name) chats on \(mac)"
            }
            return "in chats on \(mac)"
        }
    }

    private var overflowBanner: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.accentColor)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(overflow) over the \(wordLimit)-word limit")
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    Text(hasMergedOverflow
                         ? "Merged words from your Mac and this \(Device.kind) exceed Mac’s \(wordLimit)-word sync limit. Remove words below or trim the extras to save."
                         : model.sharedVocabularyProject(in: scope) != nil
                            ? "Syncing with Mac supports up to \(wordLimit) words. Remove \(overflow) below or trim the extras to save."
                            : "Supports up to \(wordLimit) words. Remove \(overflow) below or trim the extras to save.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Button {
                Haptics.tick()
                withAnimation(Motion.snappy) {
                    words = DictationVocabulary.trimmedToLimit(words, limit: wordLimit)
                }
            } label: {
                Text("Trim to \(wordLimit) Words")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(palette.accentColor, in: .capsule)
            }
            .buttonStyle(.plain)
            .frame(minHeight: 44, alignment: .leading)
        }
        .padding(.vertical, 4)
    }

    private func add() {
        let new = entered
        guard !new.isEmpty else {
            entry = ""
            return
        }
        Haptics.tick()
        withAnimation(Motion.snappy) { words.insert(contentsOf: new, at: 0) }
        entry = ""
        typing = true
    }

    private func save() async {
        add()
        guard loaded, !saving, issue == nil else { return }
        saving = true
        defer { saving = false }
        do {
            try await model.saveVocabulary(words, in: scope)
            Haptics.success()
            dismiss()
        } catch is CancellationError {
        } catch {
            failure = error.localizedDescription
        }
    }
}
