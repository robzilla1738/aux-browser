import AuxCore
import AuxRemote
import SwiftUI

extension RemoteReviewNote {
    /// Where a note on the chosen rows of a pull request's file lands, as GitHub places review comments: on the new
    /// side, or on the old side when only removed lines are chosen. Nil when the rows hold no line to comment on.
    static func target(in layout: DiffLayout, rows range: ClosedRange<Int>) -> (side: RemoteReviewSide, startLine: Int?, line: Int)? {
        let rows = layout.rows[max(0, range.lowerBound)...min(layout.rows.count - 1, range.upperBound)].filter { $0.kind != .hunk }
        let onlyRemoved = !rows.isEmpty && rows.allSatisfy { $0.kind == .removed }
        let numbers = rows.compactMap { onlyRemoved ? $0.oldLineNumber : $0.newLineNumber }
        guard let first = numbers.first, let last = numbers.last else { return nil }
        return (onlyRemoved ? .left : .right, first == last ? nil : first, last)
    }

    var lineLabel: String { startLine.map { "L\($0)-L\(line)" } ?? "L\(line)" }
}

extension DiffLayout {
    /// A pull request file's hunks, as the Mac's review reads them.
    init(reviewHunks hunks: [RemoteReviewSnapshot.Hunk]) {
        self.init(lines: hunks.flatMap { hunk in
            [InputLine.hunk(hunk.header)] + hunk.lines.map { line in
                let text = String(line.text.dropFirst())
                return switch line.text.first {
                case "+": .added(text)
                case "-": .removed(text)
                default: .context(text)
                }
            }
        })
    }
}

/// Reviewing a pull request line by line, the Mac's review on the phone: read each file, mark it viewed, choose lines
/// to note, then send the notes with a verdict and summary. Conversations on the pull request can be answered,
/// resolved and reopened. The draft lives on the Mac, so it waits there between visits.
struct CodeReviewSheet: View {
    let session: RemoteSession
    let number: Int

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var snapshot: RemoteReviewSnapshot?
    @State private var activity: RemoteReviewActivity?
    @State private var path: String?
    @State private var draftID: String?
    @State private var verdict = RemoteReviewVerdict.comment
    @State private var summary = ""
    @State private var notes: [RemoteReviewNote] = []
    @State private var selection: DiffSelection?
    @State private var noting: CodeLineTarget?
    @State private var finishing = false
    @State private var showingThreads = false
    @State private var problem: String?
    @State private var working = false

    private var layout: DiffLayout? {
        guard let file = snapshot?.file, file.path == path, !file.hunks.isEmpty else { return nil }
        return DiffLayout(reviewHunks: file.hunks)
    }

    private var section: DiffFileSection? {
        guard let path, let layout else { return nil }
        let name = path.split(separator: "/").last.map(String.init) ?? path
        return DiffFileSection(id: path, name: name, detail: path.split(separator: "/").dropLast().joined(separator: "/"),
                               added: layout.addedCount, removed: layout.removedCount,
                               commentCount: notes.filter { $0.path == path }.count + (activity?.threads.filter { $0.path == path }.count ?? 0),
                               content: .rows(layout, language: .detect(fileName: name), truncated: false))
    }

    private var isViewed: Bool { path.map { activity?.viewed[$0] == .viewed } ?? false }
    private var openThreads: Int { activity?.threads.filter { !$0.isResolved }.count ?? 0 }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header
                content
            }
            .safeAreaBar(edge: .bottom, spacing: 0) { bottomBar }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Review #\(number)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .task { await load() }
            .task(id: path) { await loadFile() }
        }
        .sheet(item: $noting) { target in
            CodeLineCommentSheet(target: target, title: "Note on Line", actionTitle: "Add Note") { text in
                guard let layout, let chosen = selection, let place = RemoteReviewNote.target(in: layout, rows: chosen.rows) else { return }
                notes.append(RemoteReviewNote(path: target.path, side: place.side, line: place.line, startLine: place.startLine, body: text))
                selection = nil
                Task { await saveDraft() }
            }
            .environment(\.palette, palette)
        }
        .sheet(isPresented: $finishing) {
            if let snapshot {
                CodeReviewFinishSheet(revision: snapshot.revision, verdict: $verdict, summary: $summary, notes: $notes,
                                      hasDraft: draftID != nil, save: { await saveDraft() }, submit: { await submit() }, discard: { await discard() })
                    .environment(\.palette, palette)
            }
        }
        .sheet(isPresented: $showingThreads) {
            if let snapshot, let activity {
                CodeReviewThreadsSheet(session: session, revision: snapshot.revision, threads: activity.threads) { await loadActivity() }
                    .environment(\.palette, palette)
            }
        }
        .presentationSizing(.page)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }

    // MARK: Parts

    @ViewBuilder private var header: some View {
        if let revision = snapshot?.revision {
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(revision.title)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
                    Text([revision.repository, revision.author.map { "by \($0)" }].compactMap { $0 }.joined(separator: " · "))
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                }
                .accessibilityElement(children: .combine)
                if let files = snapshot?.files, !files.isEmpty { filePicker(files) }
                if let problem {
                    Label(problem, systemImage: "exclamationmark.triangle")
                        .font(AuxFont.meta)
                        .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func filePicker(_ files: [RemoteReviewSnapshot.File]) -> some View {
        // At the accessibility sizes the file, its place and Mark Viewed each take a line, so the name keeps the width.
        let line = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 8))
        return line {
            line {
                Menu {
                    Picker("File", selection: Binding(get: { path ?? "" }, set: { path = $0 })) {
                        ForEach(files) { file in
                            Label {
                                Text(file.name)
                                Text(file.path)
                            } icon: {
                                Image(systemName: activity?.viewed[file.path] == .viewed ? "checkmark.circle" : "circle")
                            }
                            .tag(file.path)
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(path.flatMap { $0.split(separator: "/").last.map(String.init) } ?? "Choose a File")
                            .font(AuxFont.row)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "chevron.up.chevron.down").font(AuxFont.label).accessibilityHidden(true)
                    }
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .accessibilityLabel("File")
                .accessibilityValue(path ?? "None")
                Text("\((files.firstIndex { $0.path == path } ?? 0) + 1) of \(files.count)")
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
            }
            if !typeSize.isAccessibilitySize { Spacer(minLength: 4) }
            Button {
                Task { await toggleViewed() }
            } label: {
                Label(isViewed ? "Viewed" : "Mark Viewed", systemImage: isViewed ? "checkmark.circle.fill" : "circle")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(working || path == nil)
            .accessibilityAddTraits(isViewed ? .isSelected : [])
        }
    }

    @ViewBuilder private var content: some View {
        if let section {
            NativeDiffTableView(sections: [section], wrapLines: false, selection: $selection, jump: .constant(nil),
                                bottomInset: 84, onRefresh: { await load() })
                .ignoresSafeArea(edges: .bottom)
        } else if snapshot?.file?.path == path, path != nil {
            ScrollView { CodeNote(text: "Nothing in this file’s text changed.") }
        } else if snapshot == nil, let problem {
            ScrollView { CodeNote(text: problem, systemImage: "exclamationmark.triangle") { Task { await load() } } }
        } else {
            LoadingSkeleton(.code)
                .accessibilityLabel("Loading the pull request")
        }
    }

    @ViewBuilder private var bottomBar: some View {
        Group {
            if let chosen = selection, let layout, let section {
                DiffSelectionBar(summary: layout.selectionSummary(for: chosen.rows), commentTitle: "Note") {
                    guard let place = RemoteReviewNote.target(in: layout, rows: chosen.rows) else { return }
                    noting = CodeLineTarget(path: section.id, lines: place.startLine.map { "L\($0)-L\(place.line)" } ?? "L\(place.line)",
                                            snippet: layout.selectedCodeText(in: chosen.rows))
                } copy: {
                    UIPasteboard.copy(layout.selectedCodeText(in: chosen.rows), model: model)
                    selection = nil
                } clear: {
                    selection = nil
                }
            } else if snapshot != nil {
                Button {
                    Haptics.tap()
                    finishing = true
                } label: {
                    Text(notes.isEmpty ? "Finish Review" : "Finish Review · \(notes.count == 1 ? "1 note" : "\(notes.count) notes")")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryButtonStyle())
            }
        }
        .frame(maxWidth: Layout.panel)
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button(role: .close) { dismiss() }.accessibilityLabel("Close Review")
        }
        ToolbarItem(placement: .topBarTrailing) {
            if let activity, !activity.threads.isEmpty {
                Button {
                    Haptics.tap()
                    showingThreads = true
                } label: {
                    Label(openThreads == 0 ? "Conversations" : "\(openThreads) Open", systemImage: "bubble.left.and.bubble.right")
                        .labelStyle(.titleAndIcon)
                }
                .accessibilityLabel("Conversations, \(openThreads) open")
            }
        }
    }

    // MARK: Loading

    private func load() async {
        problem = nil
        do {
            let loaded = try await model.remote.reviewSnapshot(of: session.id, number: number, path: path)
            snapshot = loaded
            if let draft = loaded.draft {
                draftID = draft.id
                verdict = draft.verdict
                summary = draft.body
                notes = draft.notes
            }
            if path == nil { path = loaded.file?.path ?? loaded.files.first?.path }
            await loadActivity()
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    private func loadFile() async {
        guard let path, snapshot != nil, snapshot?.file?.path != path else { return }
        selection = nil
        do {
            snapshot = try await model.remote.reviewSnapshot(of: session.id, number: number, path: path)
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    private func loadActivity() async {
        do {
            activity = try await model.remote.reviewActivity(of: session.id, number: number)
            if let activity, let snapshot, !activity.revision.matches(snapshot.revision) {
                problem = "The pull request changed since this was read. Pull down to read it again."
            }
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    // MARK: Actions

    private func toggleViewed() async {
        guard let path, let snapshot else { return }
        working = true
        defer { working = false }
        let viewed = isViewed
        do {
            try await model.remote.reviewOperation(viewed ? .markUnviewed(path: path) : .markViewed(path: path), of: session.id, revision: snapshot.revision)
            Haptics.tick()
            activity?.viewed[path] = viewed ? .unviewed : .viewed
            if !viewed, let next = snapshot.files.first(where: { activity?.viewed[$0.path] != .viewed }) { self.path = next.path }
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }

    private func saveDraft() async {
        guard let snapshot else { return }
        do {
            let saved = try await model.remote.saveReview(of: session.id, revision: snapshot.revision, draftID: draftID,
                                                         verdict: verdict, body: summary, notes: notes)
            draftID = saved.id
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    private func submit() async {
        await saveDraft()
        guard let draftID else { return }
        do {
            _ = try await model.remote.submitReview(of: session.id, number: number, draftID: draftID)
            Haptics.success()
            finishing = false
            dismiss()
            model.showToast("checkmark.bubble", verdict == .approve ? "Approved #\(number)" : "Review sent on #\(number)")
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }

    private func discard() async {
        if let draftID { try? await model.remote.discardReview(of: session.id, number: number, draftID: draftID) }
        draftID = nil
        notes = []
        summary = ""
        verdict = .comment
        finishing = false
    }
}

/// Finishing a review: the verdict, a summary, the notes made so far, then send it, keep it as a draft or throw it away.
private struct CodeReviewFinishSheet: View {
    let revision: RemotePullRequestRevision
    @Binding var verdict: RemoteReviewVerdict
    @Binding var summary: String
    @Binding var notes: [RemoteReviewNote]
    let hasDraft: Bool
    let save: () async -> Void
    let submit: () async -> Void
    let discard: () async -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var sending = false

    private var verdicts: [(RemoteReviewVerdict, String)] {
        // GitHub doesn't let an author approve or request changes on their own pull request.
        revision.isOwn ? [(.comment, "Comment")] : [(.comment, "Comment"), (.approve, "Approve"), (.requestChanges, "Request Changes")]
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(verdicts, id: \.0) { value, label in
                        Button {
                            Haptics.tick()
                            verdict = value
                        } label: {
                            HStack {
                                Text(label).font(AuxFont.row).foregroundStyle(palette.ink)
                                Spacer()
                                if verdict == value {
                                    Image(systemName: "checkmark").font(AuxFont.row).foregroundStyle(palette.ink)
                                }
                            }
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(verdict == value ? [.isSelected, .isButton] : .isButton)
                    }
                } header: {
                    Text("Verdict")
                }
                Section("Summary") {
                    TextField("Summary", text: $summary, prompt: palette.prompt(verdict == .approve ? "Optional" : "What should the author know?"), axis: .vertical)
                        .font(AuxFont.body)
                        .lineLimit(3...8)
                }
                if !notes.isEmpty {
                    Section(notes.count == 1 ? "1 Note" : "\(notes.count) Notes") {
                        ForEach(notes, id: \.self) { note in
                            VStack(alignment: .leading, spacing: 3) {
                                Text("\(note.path.split(separator: "/").last.map(String.init) ?? note.path) · \(note.lineLabel)")
                                    .font(AuxFont.code)
                                    .foregroundStyle(palette.inkSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Text(note.body)
                                    .font(AuxFont.callout)
                                    .foregroundStyle(palette.ink)
                            }
                            .padding(.vertical, 2)
                            .accessibilityElement(children: .combine)
                        }
                        .onDelete { notes.remove(atOffsets: $0) }
                    }
                }
                Section {
                    Button("Send Review") {
                        Task {
                            sending = true
                            await submit()
                            sending = false
                        }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    .disabled(sending || (verdict != .approve && summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && notes.isEmpty))
                }
                if hasDraft {
                    Section {
                        Button("Discard Review", role: .destructive) { Task { await discard() } }
                            .font(AuxFont.row)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Finish Review")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save Draft") {
                        Task {
                            await save()
                            dismiss()
                        }
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }
}

/// The pull request's conversations: each thread's comments, with a reply, and resolving or reopening it.
private struct CodeReviewThreadsSheet: View {
    let session: RemoteSession
    let revision: RemotePullRequestRevision
    let threads: [RemoteReviewActivity.Thread]
    let refresh: () async -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var replying: RemoteReviewActivity.Thread?
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            List {
                if let problem {
                    Label(problem, systemImage: "exclamationmark.triangle")
                        .font(AuxFont.callout)
                        .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                }
                ForEach(threads) { thread in
                    Section {
                        ForEach(thread.comments) { comment in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(comment.author ?? "Someone").font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                                Text(comment.body).font(AuxFont.callout).foregroundStyle(palette.ink)
                            }
                            .padding(.vertical, 2)
                            .accessibilityElement(children: .combine)
                        }
                        HStack(spacing: 16) {
                            if thread.canReply {
                                Button("Reply", systemImage: "arrowshape.turn.up.left") {
                                    Haptics.tap()
                                    replying = thread
                                }
                            }
                            Spacer()
                            if thread.isResolved, thread.canReopen {
                                Button("Reopen") { Task { await run(.reopen(threadID: thread.id)) } }
                            } else if !thread.isResolved, thread.canResolve {
                                Button("Resolve") { Task { await run(.resolve(threadID: thread.id)) } }
                            }
                        }
                        .buttonStyle(.borderless)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .frame(minHeight: 44)
                    } header: {
                        Text([thread.path.split(separator: "/").last.map(String.init), thread.line.map { "L\($0)" },
                              thread.isResolved ? "Resolved" : nil, thread.isOutdated ? "Outdated" : nil]
                            .compactMap { $0 }.joined(separator: " · "))
                            .textCase(nil)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .refreshable { await refresh() }
            .sheetHeader("Conversations")
        }
        .sheet(item: $replying) { thread in
            CodeLineCommentSheet(target: CodeLineTarget(path: thread.path, lines: thread.line.map { "L\($0)" } ?? "", snippet: thread.comments.last?.body ?? ""),
                                 title: "Reply", actionTitle: "Reply") { text in
                Task { await run(.reply(threadID: thread.id, body: text)) }
            }
            .environment(\.palette, palette)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }

    private func run(_ operation: RemoteReviewOperation) async {
        problem = nil
        do {
            try await model.remote.reviewOperation(operation, of: session.id, revision: revision)
            Haptics.success()
            await refresh()
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }
}
