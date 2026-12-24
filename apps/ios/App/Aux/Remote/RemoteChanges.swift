import AuxCore
import AuxRemote
import SwiftUI
import UIKit

/// What a Mac chat's agent changed, every file at once on one scroll: the latest turn's, any earlier turn's, or the
/// whole branch's. Lines can be commented for the chat, and the changes committed, pushed or opened as a pull request.
/// It needs only a chat whose folder is a git repository, inside a Project or not.
struct RemoteChangesSheet: View {
    let session: RemoteSession

    enum GitDraftKind: String, Identifiable {
        case branch, pullRequest
        var id: String { rawValue }
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var scope: CodeChangeScope
    @State private var checkpoints: [RemoteTurnCheckpoint] = []
    @State private var status: RemoteCodeStatus?
    @State private var list: CodeChangeList?
    @State private var loadedKey: CacheKey?
    @State private var loadID = UUID()
    @State private var failures: [String: String] = [:]
    @State private var stale: String?
    @State private var refreshing = false
    @State private var patches: [String: RemoteFileDiff] = [:]
    @State private var layouts: [String: DiffLayout] = [:]
    @State private var problem: String?
    @State private var wrapLines = false
    @State private var hideTests = false
    @State private var selection: DiffReviewSelection?
    private var reviewKey: CacheKey? {
        model.remote.host.map { CacheKey(account: model.remote.account, host: $0.id, sessionID: session.id, scope: scope) }
    }

    private func visibleSelection(in sections: [DiffFileSection]) -> Binding<DiffSelection?> {
        let key = reviewKey
        return Binding(get: { selection?.visible(in: sections) }, set: { value in
            guard loadedKey == key, reviewKey == key else { return }
            selection = value.flatMap { DiffReviewSelection($0, in: sections) }
        })
    }
    @State private var jump: String?
    @State private var comments: [DiffLineComment] = []
    @State private var commenting: CodeLineTarget?
    @State private var committing = false
    @State private var showingStack = false
    @State private var reviewingPull = false
    @State private var gitDraft: GitDraftKind?
    @State private var gitBusy = false
    @State private var gitResult: RemoteGitResult?
    @State private var gitError: String?
    /// Nil until the Mac answers, and on a Mac too old to stage hunks.
    @State private var staged: RemoteStagedFilesResult?
    @State private var stagedHunks: Set<String> = []
    /// Hunks on their way to or from the index, so a second tap doesn't send the same change twice.
    @State private var stagingHunks: Set<String> = []
    @State private var conflicts: RemoteConflictsResult?
    @State private var prChecks: RemotePRChecksResult?
    @State private var showingChecks = false
    #if DEBUG
    @State private var openedChecksDemo = false
    #endif

    private var stagedPaths: Set<String> { Set(staged?.stagedFiles ?? []) }

    /// Hunks stage only where the rows are the working tree's, on a Mac that answers for its index.
    private var canStageHunks: Bool {
        (scope == .latestTurn || scope == .branch) && staged != nil && status?.isRepository == true
    }

    /// Opens on `turn`, the ID of the user message that started it, or on the latest turn.
    init(session: RemoteSession, turn: String? = nil) {
        self.session = session
        _scope = State(initialValue: turn.map(CodeChangeScope.turn) ?? .latestTurn)
    }

    /// Whether a chat can show its changes. Only the Mac offering code review matters: a chat outside a Project
    /// works in a folder too, and one that isn't a git repository says so on the screen.
    static func isAvailable(for _: RemoteSession, features: Set<RemoteFeature>) -> Bool {
        features.contains(.codeReview)
    }

    /// Detects test files across Swift, JS/TS, Python, Go, and Rust paths for Hide Tests.
    static func isTestFile(_ path: String) -> Bool {
        let lower = path.lowercased()
        let components = lower.split(separator: "/").map(String.init)
        if components.dropLast().contains(where: { ["tests", "test", "__tests__", "spec", "specs"].contains($0) }) { return true }
        guard let name = components.last else { return false }
        return name.contains(".test.") || name.contains(".spec.") || name.hasSuffix("tests.swift") || name.hasSuffix("test.swift")
            || name.hasSuffix("_test.go") || name.hasSuffix("_test.rs") || name.hasSuffix("_test.py") || name.hasPrefix("test_")
    }

    private var shownFiles: [RemoteChangedFile] {
        let files = list?.files ?? []
        return hideTests ? files.filter { !Self.isTestFile($0.path) } : files
    }

    private var testCount: Int { (list?.files ?? []).filter { Self.isTestFile($0.path) }.count }

    private var sections: [DiffFileSection] {
        shownFiles.map { file in
            let content: DiffFileSection.Content = if file.isBinary || patches[file.path]?.isBinary == true {
                .note("A binary file, so there’s no text to compare.")
            } else if let patch = patches[file.path] {
                patch.lines.isEmpty ? .note("Nothing in this file’s text changed.")
                    : .rows(layouts[file.path] ?? DiffLayout(remoteDiff: patch), language: .detect(fileName: file.name), truncated: patch.isTruncated)
            } else if let error = failures[file.path] {
                .note(error)
            } else {
                .loading
            }
            let savedError = patches[file.path].flatMap { _ in failures[file.path] }
            let detail = Self.detail(of: file)
            let shownDetail = canStageHunks && stagedPaths.contains(file.path) ? (detail.isEmpty ? "Staged" : "Staged · " + detail) : detail
            return DiffFileSection(id: file.path, name: file.name, detail: savedError.map { "Saved copy · " + $0 } ?? shownDetail, added: file.added, removed: file.removed,
                                   commentCount: comments.filter { $0.filePath == file.path }.count, content: content)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header
                if let stale {
                    HStack {
                        Label(stale, systemImage: "exclamationmark.triangle")
                        Spacer()
                        Button("Retry") { Task { await load(forceRefresh: true, retryFailed: !failures.isEmpty) } }
                    }
                    .font(AuxFont.callout)
                    .padding(.horizontal)
                }
                if loadedKey == reviewKey || list == nil {
                    content
                        .overlay(alignment: .topTrailing) {
                            if refreshing, list != nil {
                                ProgressView()
                                    .padding(8)
                                    .background(palette.card, in: .circle)
                                    .padding(8)
                                    .allowsHitTesting(false)
                                    .accessibilityLabel("Refreshing changes")
                            }
                        }
                } else {
                    LoadingSkeleton(.code).accessibilityLabel("Loading the changes")
                }
            }
            .safeAreaBar(edge: .bottom, spacing: 0) { bottomBar }
            .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: selection != nil)
            .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: comments.count)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Changes")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .task(id: reviewKey) { await load() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
                Self.changesCache.removeAll()
            }
            #if DEBUG
            .task {
                if UserDefaults.standard.bool(forKey: "AuxChangesCommit") { committing = true }
                if UserDefaults.standard.bool(forKey: "AuxChangesBranch") { scope = .branch }
                if UserDefaults.standard.bool(forKey: "AuxChangesComment") {
                    commenting = CodeLineTarget(path: CodeSamples.files[0].path, lines: "L50", snippet: ".animation(model.chatRoute == nil ? Motion.snappy : nil, value: arrangement)")
                }
            }
            #endif
        }
        .sheet(isPresented: $committing) {
            CodeCommitSheet(session: session) { result in
                gitError = nil
                gitResult = result
                Task { await load(forceRefresh: true) }
            }
            .environment(\.palette, palette)
        }
        .sheet(item: $commenting) { target in
            CodeLineCommentSheet(target: target) { text in
                comments.append(DiffLineComment(filePath: target.path, lineLabel: target.lines, snippet: target.snippet, text: text))
                selection = nil
            }
            .environment(\.palette, palette)
        }
        .sheet(isPresented: $showingChecks) {
            if let prChecks {
                CodePRChecksSheet(session: session, initialChecks: prChecks) {
                    showingChecks = false
                    dismiss()
                }
                .environment(\.palette, palette)
            }
        }
        .sheet(isPresented: $reviewingPull) {
            if case .pull(let number, _, _, _, _, _, _)? = status?.subject {
                CodeReviewSheet(session: session, number: number)
                    .environment(\.palette, palette)
            }
        }
        .sheet(isPresented: $showingStack) {
            if let stack = status?.stack {
                RemoteStackSheet(stack: stack, busy: gitBusy, rebase: { Task { await runStackRebase() } }, merge: { method in Task { await runStackMerge(method: method) } })
                    .environment(\.palette, palette)
            }
        }
        .sheet(item: $gitDraft) { kind in
            RemoteGitActionSheet(kind: kind, currentBranch: status?.branch) { submission in
                switch submission {
                case .branch(let name):
                    await runGit(parse: RemoteGitResult.branch) { try await model.remote.client.gitBranch(session.id, name: name, host: $0) }
                case .pullRequest(let title, let body):
                    await runGit(parse: RemoteGitResult.pullRequest) { try await model.remote.client.gitPullRequest(session.id, title: title, body: body, host: $0) }
                }
            }
            .environment(\.palette, palette)
        }
        .presentationSizing(.page)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            // At the accessibility sizes the scope and its totals stack, so neither is cut short.
            let scopeLine = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
            scopeLine {
                scopeMenu
                if !typeSize.isAccessibilitySize { Spacer(minLength: 8) }
                if let list, !list.files.isEmpty {
                    summary(list.files)
                }
            }
            if status?.missingWorktree == true { missingWorktreeBanner }
            if let conflicts, conflicts.hasConflicts { conflictCard(conflicts) }
            if let prChecks, !prChecks.checks.isEmpty { checksRow(prChecks) }
            if case .pull(let number, let title, _, _, _, _, _)? = status?.subject {
                Button {
                    Haptics.tap()
                    reviewingPull = true
                } label: {
                    Label("Review #\(number) · \(title)", systemImage: "text.magnifyingglass")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Review pull request \(number), \(title)")
            }
            if let stack = status?.stack, stack.stacked {
                Button {
                    Haptics.tap()
                    showingStack = true
                } label: {
                    Label("\(stack.layers.count) stacked pull requests\(stack.rootBase.map { " on \($0)" } ?? "")", systemImage: "square.stack.3d.up")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
            if gitBusy {
                HStack(spacing: 8) {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                    Text("Running on your Mac…").font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                }
            } else if let gitResult {
                gitResultCard(gitResult)
            } else if let gitError {
                Label(gitError, systemImage: "exclamationmark.triangle")
                    .font(AuxFont.meta)
                    .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var scopeMenu: some View {
        Menu {
            Picker("Changes to show", selection: $scope) {
                Text("Latest Turn").tag(CodeChangeScope.latestTurn)
                ForEach(checkpoints.dropFirst()) { checkpoint in
                    Text("Turn at \(Self.when(checkpoint.at))").tag(CodeChangeScope.turn(checkpoint.messageID))
                }
                Text(status?.base.map { "Whole Branch vs \($0)" } ?? "Whole Branch").tag(CodeChangeScope.branch)
            }
        } label: {
            HStack(spacing: 4) {
                Text(scopeTitle)
                    .font(AuxFont.headline)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                Image(systemName: "chevron.down")
                    .font(AuxFont.label)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(palette.ink)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .onChange(of: scope) { Haptics.tick() }
        .accessibilityLabel("Changes to show")
        .accessibilityValue(scopeTitle)
    }

    private var scopeTitle: String {
        switch scope {
        case .latestTurn: "Latest Turn"
        case .turn(let id) where id == checkpoints.first?.messageID: "Latest Turn"
        case .turn(let id): checkpoints.first { $0.messageID == id }.map { "Turn at \(Self.when($0.at))" } ?? "One Turn"
        case .branch: "Whole Branch"
        }
    }

    private func summary(_ files: [RemoteChangedFile]) -> some View {
        let added = files.compactMap(\.added).reduce(0, +)
        let removed = files.compactMap(\.removed).reduce(0, +)
        let count = files.count == 1 ? "1 file" : "\(files.count) files"
        // In the turn card's type: counts are prose with even digits, not code.
        return Text("\(count)  +\(added) −\(removed)")
            .font(AuxFont.meta.weight(.medium))
            .monospacedDigit()
            .foregroundStyle(palette.inkSecondary)
            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
            .accessibilityLabel("\(count) changed, \(added) lines added, \(removed) removed")
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        if let problem {
            ScrollView { CodeNote(text: problem, systemImage: "exclamationmark.triangle") { Task { await load(forceRefresh: true) } } }
        } else if let list {
            if list.files.isEmpty {
                ScrollView { CodeNote(text: emptyNote(list)) }.refreshable { await load(forceRefresh: true) }
            } else if shownFiles.isEmpty {
                ScrollView { CodeNote(text: "Only test files changed. Show tests to review them.") }
            } else {
                let displayed = sections
                NativeDiffTableView(sections: displayed, wrapLines: wrapLines, selection: visibleSelection(in: displayed), jump: $jump,
                                    bottomInset: selection?.visible(in: displayed) != nil || !comments.isEmpty ? 84 : 24, onRefresh: { await load(forceRefresh: true) },
                                    stagedHunks: stagedHunks,
                                    onStageHunk: canStageHunks ? { path, hunk, action in Task { await stageHunk(path: path, hunk: hunk, action: action) } } : nil)
                    .ignoresSafeArea(edges: .bottom)
            }
        } else {
            LoadingSkeleton(.code)
                .accessibilityLabel("Loading the changes")
        }
    }

    private func emptyNote(_ list: CodeChangeList) -> String {
        switch scope {
        case .branch: list.base.map { "Nothing differs from \($0)." } ?? "This branch has nothing to compare with."
        case .latestTurn, .turn: "Nothing changed in this turn."
        }
    }

    @ViewBuilder private var bottomBar: some View {
        Group {
            if loadedKey == reviewKey, let chosen = selection, chosen.visible(in: sections) != nil {
                let layout = chosen.patch
                DiffSelectionBar(summary: layout.selectionSummary(for: chosen.rows)) {
                    Haptics.tap()
                    commenting = CodeLineTarget(path: chosen.path, lines: layout.lineLabel(for: chosen.rows),
                                                snippet: layout.selectedCodeText(in: chosen.rows))
                } copy: {
                    UIPasteboard.copy(layout.selectedCodeText(in: chosen.rows), model: model)
                    selection = nil
                } clear: {
                    selection = nil
                }
            } else if loadedKey == reviewKey, let chosen = selection, !hideTests || !Self.isTestFile(chosen.path) {
                DiffSelectionBar(summary: "Original selection · \(chosen.path)") {
                    commenting = CodeLineTarget(path: chosen.path, lines: chosen.patch.lineLabel(for: chosen.rows),
                                                snippet: chosen.patch.selectedCodeText(in: chosen.rows))
                } copy: {
                    UIPasteboard.copy(chosen.patch.selectedCodeText(in: chosen.rows), model: model)
                    selection = nil
                } clear: { selection = nil }
            } else if !comments.isEmpty {
                InlineCommentsBar(count: comments.count) {
                    model.agent.appendDiffComments(comments)
                    comments.removeAll()
                    dismiss()
                } clear: {
                    comments.removeAll()
                }
            }
        }
        .frame(maxWidth: Layout.panel)
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .motionTransition(.opacity)
    }

    // MARK: Toolbar

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button(role: .close) { dismiss() }.accessibilityLabel("Close Changes")
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            if shownFiles.count > 1 {
                Menu {
                    ForEach(shownFiles) { file in
                        Button {
                            Haptics.tick()
                            jump = file.path
                        } label: {
                            Text(file.name)
                            Text(Self.detail(of: file))
                        }
                    }
                } label: {
                    Label("Files", systemImage: "list.bullet")
                }
                .accessibilityLabel("Go to a file")
            }
            Menu {
                Toggle(isOn: $wrapLines) { Label("Wrap Lines", systemImage: "arrow.turn.down.left") }
                if testCount > 0 {
                    Toggle(isOn: $hideTests) { Label("Hide Tests (\(testCount))", systemImage: "eye.slash") }
                }
                if status?.isRepository == true {
                    Section {
                        Button("Push", systemImage: "arrow.up") {
                            let branch = status?.branch
                            Task { await runGit(parse: { RemoteGitResult.push($0, branch: branch) }) { try await model.remote.client.gitPush(session.id, host: $0) } }
                        }
                        Button("New Branch…", systemImage: "arrow.triangle.branch") { gitDraft = .branch }
                        Button("Open Pull Request…", systemImage: "arrow.triangle.pull") { gitDraft = .pullRequest }
                    }
                }
            } label: {
                Label("More", systemImage: "ellipsis")
            }
            .disabled(gitBusy)
            .accessibilityLabel("More for these changes")
            if status?.isRepository == true, !(list?.files.isEmpty ?? true) {
                Button("Commit") {
                    Haptics.tap()
                    committing = true
                }
                .fontWeight(.semibold)
                .disabled(gitBusy)
            }
        }
    }

    // MARK: Git

    @ViewBuilder
    private func gitResultCard(_ result: RemoteGitResult) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "checkmark.circle")
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .accessibilityHidden(true)
            Text(result.message)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let url = result.url {
                Button(result.urlLabel ?? "Open") {
                    Haptics.open()
                    dismiss()
                    model.open(url)
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .frame(minHeight: 44)
            } else if let detail = result.detail {
                Button {
                    UIPasteboard.copy(detail, model: model)
                } label: {
                    Text(detail.prefix(7))
                        .font(AuxFont.code)
                        .foregroundStyle(palette.inkSecondary)
                        .frame(minHeight: 44)
                }
                .accessibilityLabel("Copy \(detail)")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .workspaceCard(cornerRadius: 16)
    }

    private func runGit(parse: (JSONValue) -> RemoteGitResult, _ work: (String) async throws -> JSONValue) async {
        if model.remote.isDemo {
            Haptics.success()
            gitResult = parse(["branch": .string(status?.branch ?? "review-from-phone"), "url": "https://github.com/example/field-notes/pull/413"])
            return
        }
        gitBusy = true
        gitResult = nil
        gitError = nil
        defer { gitBusy = false }
        do {
            gitResult = parse(try await work(try model.remote.codeHost()))
            Haptics.success()
            await load(forceRefresh: true)
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            gitError = error.localizedDescription
        }
    }

    private var missingWorktreeBanner: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("This chat’s worktree is gone from your Mac")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                Text("Recreate its checkout to see changes and run commands.")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button("Recreate") { Task { await recoverMissingWorktree() } }
                .buttonStyle(PrimaryButtonStyle(size: .compact))
                .fixedSize()
                .disabled(gitBusy)
        }
        .padding(14)
        .workspaceCard(cornerRadius: 16)
    }

    /// A merge, rebase or cherry-pick stopped on conflicts: which files, and one tap to have the chat's agent resolve them.
    private func conflictCard(_ conflicts: RemoteConflictsResult) -> some View {
        let danger = RemoteTone.error(palette.isDark)
        let count = conflicts.files.count
        let title: String = switch conflicts.operation?.lowercased() {
        case "rebase": "Rebase conflicts"
        case "cherry-pick", "cherry_pick", "cherrypick": "Cherry-pick conflicts"
        case "merge": count == 1 ? "1 merge conflict" : "\(count) merge conflicts"
        default: count == 1 ? "1 conflict" : "\(count) conflicts"
        }
        let names = conflicts.files.map { $0.path.split(separator: "/").last.map(String.init) ?? $0.path }
        let shown = names.prefix(3).joined(separator: ", ") + (names.count > 3 ? " and \(names.count - 3) more" : "")
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "exclamationmark.triangle")
                    .font(AuxFont.row)
                    .foregroundStyle(danger)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                    if !shown.isEmpty {
                        Text(shown)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            Button {
                Haptics.tap()
                model.agent.send(conflicts.resolvePrompt)
                dismiss()
            } label: {
                Label("Ask Agent to Resolve Conflicts", systemImage: "arrow.triangle.merge")
            }
            .buttonStyle(PrimaryButtonStyle(size: .compact))
            .accessibilityHint("Sends the conflicted files to this chat’s agent and returns to the chat")
        }
        .padding(14)
        .workspaceCard(cornerRadius: 16)
    }

    /// The linked pull request's CI at a glance; red only when a check failed. Opens every check and its log.
    private func checksRow(_ checks: RemotePRChecksResult) -> some View {
        let failing = checks.failingChecks.count
        let pending = checks.pendingChecks.count
        let passing = checks.passingChecks.count
        let parts = [failing > 0 ? "\(failing) failing" : nil, passing > 0 ? "\(passing) passing" : nil, pending > 0 ? "\(pending) running" : nil]
            .compactMap { $0 }
        let summary = parts.isEmpty ? (checks.checks.count == 1 ? "1 check" : "\(checks.checks.count) checks") : parts.joined(separator: " · ")
        return Button {
            Haptics.tap()
            showingChecks = true
        } label: {
            HStack(spacing: 10) {
                Group {
                    if failing > 0 {
                        Image(systemName: "xmark.circle").foregroundStyle(RemoteTone.error(palette.isDark))
                    } else if pending > 0 {
                        RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                    } else {
                        Image(systemName: "checkmark.circle").foregroundStyle(palette.inkSecondary)
                    }
                }
                .font(AuxFont.meta)
                .accessibilityHidden(true)
                Text("PR #\(checks.number) Checks")
                    .font(AuxFont.meta.weight(.medium))
                    .foregroundStyle(palette.ink)
                Text(summary)
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(failing > 0 ? RemoteTone.error(palette.isDark) : palette.inkSecondary)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.forward")
                    .font(AuxFont.label)
                    .foregroundStyle(palette.inkTertiary)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Pull request \(checks.number) checks")
        .accessibilityValue(summary)
        .accessibilityHint("Shows every check and its log")
        .accessibilityAddTraits(.isButton)
    }

    private func stageHunk(path: String, hunk: Int, action: RemoteHunkStageAction) async {
        let key = DiffHunkKey.make(path: path, hunk: hunk)
        guard stagingHunks.insert(key).inserted else { return }
        defer { stagingHunks.remove(key) }
        do {
            let file = list?.files.first { $0.path == path }
            let isUntracked = staged?.files.first { $0.path == path }?.status == "??"
            let patch = isUntracked ? nil : patches[path]?.hunkPatch(at: hunk, path: path,
                                                                     status: file?.status ?? .modified,
                                                                     previousPath: file?.from)
            let result = try await model.remote.stageHunk(in: session.id, path: path, action: action,
                                                          patch: patch, hunkIndex: isUntracked ? nil : hunk)
            guard result.ok else {
                Haptics.error()
                model.showToast("exclamationmark.triangle", action == .stage ? "Couldn’t stage that hunk." : "Couldn’t unstage that hunk.")
                return
            }
            if action == .stage { stagedHunks.insert(key) } else { stagedHunks.remove(key) }
            if result.stagedFiles.isEmpty {
                if let fresh = try? await model.remote.stagedFiles(of: session.id) { staged = fresh }
            } else {
                staged?.stagedFiles = result.stagedFiles
            }
            Haptics.success()
            model.showToast(action == .stage ? "plus.circle" : "minus.circle", action == .stage ? "Staged hunk" : "Unstaged hunk")
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func recoverMissingWorktree() async {
        if model.remote.isDemo {
            status?.missingWorktree = false
            gitResult = RemoteGitResult(message: "Recreated the worktree.")
            return
        }
        gitBusy = true
        gitError = nil
        defer { gitBusy = false }
        do {
            let result = try await model.remote.client.recoverWorktree(of: session.id, host: try model.remote.codeHost())
            Haptics.success()
            gitResult = RemoteGitResult(message: result.recreated ? "Recreated the worktree." : "The worktree is there.", detail: result.cwd)
            await load(forceRefresh: true)
        } catch {
            Haptics.error()
            gitError = error.localizedDescription
        }
    }

    private func runStackRebase() async {
        if model.remote.isDemo {
            gitResult = RemoteGitResult(message: "Rebased 2 stacked branches onto main.")
            return
        }
        gitBusy = true
        gitResult = nil
        gitError = nil
        defer { gitBusy = false }
        do {
            let result = try await model.remote.client.codeStackRebase(of: session.id, host: try model.remote.codeHost())
            if result.ok {
                Haptics.success()
                let count = result.rebasedBranches.count
                gitResult = RemoteGitResult(message: count == 0 ? "The stack is up to date." : "Rebased \(count) stacked branch\(count == 1 ? "" : "es").")
            } else {
                Haptics.error()
                gitError = result.conflict?.message ?? "The rebase stopped with conflicts."
            }
            await load(forceRefresh: true)
        } catch {
            Haptics.error()
            gitError = error.localizedDescription
        }
    }

    private func runStackMerge(method: String) async {
        if model.remote.isDemo {
            gitResult = RemoteGitResult(message: "Merged 2 stacked pull requests.")
            return
        }
        gitBusy = true
        gitResult = nil
        gitError = nil
        defer { gitBusy = false }
        do {
            let result = try await model.remote.client.codeStackMerge(of: session.id, method: method, host: try model.remote.codeHost())
            if result.ok {
                Haptics.success()
                let count = result.mergedBranches.count
                gitResult = RemoteGitResult(message: "Merged \(count) stacked pull request\(count == 1 ? "" : "s").")
            } else {
                Haptics.error()
                gitError = result.failedReason ?? "The merge stopped on \(result.failedBranch ?? "a branch")."
            }
            await load(forceRefresh: true)
        } catch {
            Haptics.error()
            gitError = error.localizedDescription
        }
    }

    // MARK: Loading

    private struct CachedChanges {
        var status: RemoteCodeStatus
        var checkpoints: [RemoteTurnCheckpoint]
        var list: CodeChangeList
        var patches: [String: RemoteFileDiff]
        var fetchedAt: Date
    }

    private struct CacheKey: Hashable {
        let account: String?
        let host: String
        let sessionID: String
        let scope: CodeChangeScope
    }

    private static let maxCacheEntries = 12
    @MainActor private static var changesCache: [CacheKey: CachedChanges] = [:]

    @MainActor
    private static func storeCache(_ entry: CachedChanges, for key: CacheKey) {
        changesCache[key] = entry
        while changesCache.count > maxCacheEntries {
            guard let oldestKey = changesCache.min(by: { $0.value.fetchedAt < $1.value.fetchedAt })?.key else { break }
            changesCache.removeValue(forKey: oldestKey)
        }
    }

    private func cacheLayouts(from diffs: [String: RemoteFileDiff]) {
        for (path, diff) in diffs {
            layouts[path] = (!diff.isBinary && !diff.lines.isEmpty) ? DiffLayout(remoteDiff: diff) : nil
        }
    }

    private func invalidateCache() {
        let id = session.id
        Self.changesCache = Self.changesCache.filter { $0.key.sessionID != id }
    }

    private func load(forceRefresh: Bool = false, retryFailed: Bool = false) async {
        let request = UUID()
        let cacheKey = reviewKey
        loadID = request
        func current() -> Bool { !Task.isCancelled && loadID == request && reviewKey == cacheKey }
        refreshing = true
        defer { if loadID == request { refreshing = false } }
        problem = nil
        stale = nil
        if loadedKey != cacheKey {
            selection = nil
            failures = [:]
            if loadedKey?.host != cacheKey?.host || loadedKey?.account != cacheKey?.account || loadedKey?.sessionID != cacheKey?.sessionID {
                comments = []
                commenting = nil
                staged = nil
                stagedHunks = []
                conflicts = nil
                prChecks = nil
            }
        }
        if !retryFailed { failures = [:] }
        if !forceRefresh, let cacheKey, let cached = Self.changesCache[cacheKey],
           Date.now.timeIntervalSince(cached.fetchedAt) < 90 {
            status = cached.status
            checkpoints = cached.checkpoints
            list = cached.list
            patches = cached.patches
            layouts = [:]
            cacheLayouts(from: cached.patches)
            loadedKey = cacheKey
        } else if loadedKey != cacheKey {
            list = nil
            patches = [:]
            layouts = [:]
            loadedKey = nil
        }
        do {
            let loadedStatus: RemoteCodeStatus
            let loadedTurns: [RemoteTurnCheckpoint]
            let loaded: CodeChangeList
            if model.remote.isDemo {
                #if DEBUG
                let stacked = UserDefaults.standard.bool(forKey: "AuxStackedDiffDemo")
                #else
                let stacked = false
                #endif
                loadedStatus = RemoteCodeStatus(isRepository: true, branch: "review-from-phone", base: "main",
                                                subject: .pull(number: CodeSamples.pullRequest.number, title: CodeSamples.pullRequest.title, url: nil,
                                                               state: "open", checks: nil, review: nil, unresolvedComments: 1),
                                                stack: stacked ? RemoteDemo.codeStack : nil)
                loadedTurns = try await model.remote.checkpoints(of: session.id)
                loaded = try await model.remote.changeList(of: session.id, scope: scope, knownCheckpoints: loadedTurns)
            } else {
                let host = try model.remote.codeHost()
                async let fetchedStatus = model.remote.client.codeStatus(of: session.id, host: host)
                async let fetchedTurns = model.remote.checkpoints(of: session.id)
                if scope == .branch {
                    async let fetchedBranch = model.remote.changeList(of: session.id, scope: .branch)
                    loadedStatus = try await fetchedStatus
                    guard current() else { return }
                    guard loadedStatus.isRepository else {
                        status = loadedStatus
                        list = nil
                        patches = [:]
                        layouts = [:]
                        loadedKey = nil
                        problem = "This chat’s folder isn’t a git repository, so there are no changes to show."
                        return
                    }
                    loadedTurns = (try? await fetchedTurns) ?? []
                    loaded = try await fetchedBranch
                } else {
                    loadedStatus = try await fetchedStatus
                    guard current() else { return }
                    guard loadedStatus.isRepository else {
                        status = loadedStatus
                        list = nil
                        patches = [:]
                        layouts = [:]
                        loadedKey = nil
                        problem = "This chat’s folder isn’t a git repository, so there are no changes to show."
                        return
                    }
                    loadedTurns = (try? await fetchedTurns) ?? []
                    loaded = try await model.remote.changeList(of: session.id, scope: scope, knownCheckpoints: loadedTurns)
                }
            }
            guard current() else { return }
            let sameRevision = loadedKey == cacheKey && list == loaded && status?.branch == loadedStatus.branch
            if !sameRevision {
                patches = [:]
                layouts = [:]
                failures = [:]
                stagedHunks = []
                if list?.checkpoint != loaded.checkpoint || status?.branch != loadedStatus.branch { selection = nil }
            }
            status = loadedStatus
            checkpoints = loadedTurns
            list = loaded
            loadedKey = cacheKey
            // Keep the cached copy legible until its replacement arrives. Only a retry within this review can reuse successes.
            let keep = retryFailed && sameRevision ? Set(patches.keys).subtracting(failures.keys) : []
            // The index, conflicts and CI come alongside the patches; a Mac without them just leaves them out.
            async let gitState = readGitState()
            let missing = try await model.remote.patches(for: loaded, of: session.id, excluding: keep) { received in
                guard current() else { return }
                patches.merge(received) { _, new in new }
                for key in received.keys { failures[key] = nil }
                cacheLayouts(from: received)
            }
            let (loadedStaged, loadedConflicts, loadedChecks) = await gitState
            guard current() else { return }
            staged = loadedStaged
            conflicts = loadedConflicts
            prChecks = loadedChecks
            #if DEBUG
            if !openedChecksDemo, let loadedChecks, !loadedChecks.checks.isEmpty,
               UserDefaults.standard.bool(forKey: "AuxPRChecksDemo") || UserDefaults.standard.bool(forKey: "AuxPRCheckLogDemo") {
                openedChecksDemo = true
                showingChecks = true
            }
            #endif
            failures = missing
            if missing.isEmpty, let cacheKey {
                Self.storeCache(CachedChanges(status: loadedStatus, checkpoints: loadedTurns, list: loaded, patches: patches, fetchedAt: .now), for: cacheKey)
            } else if !missing.isEmpty {
                stale = missing.count == 1 ? "One file couldn’t refresh." : "\(missing.count) files couldn’t refresh."
            }
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxChangesSelectLines") {
                selection = DiffReviewSelection(DiffSelection(section: 0, rows: 9...10), in: sections)
            }
            #endif
        } catch is CancellationError {
            return
        } catch {
            guard current() else { return }
            if list == nil || loadedKey != cacheKey { problem = error.localizedDescription }
            else {
                stale = "Showing saved changes. " + error.localizedDescription
                for file in list?.files ?? [] where !file.isBinary && patches[file.path] == nil {
                    failures[file.path] = error.localizedDescription
                }
            }
        }
    }

    private func readGitState() async -> (RemoteStagedFilesResult?, RemoteConflictsResult?, RemotePRChecksResult?) {
        async let staged = model.remote.stagedFiles(of: session.id)
        async let conflicts = model.remote.codeConflicts(of: session.id)
        async let checks = model.remote.prChecks(of: session.id)
        return (try? await staged, try? await conflicts, try? await checks)
    }

    private static func detail(of file: RemoteChangedFile) -> String {
        let kind: String? = switch file.status {
        case .added: "New"
        case .deleted: "Deleted"
        case .renamed: file.from.map { "Renamed from \($0)" } ?? "Renamed"
        case .modified: file.isBinary ? "Binary" : nil
        }
        return [kind, file.folder.isEmpty ? nil : file.folder].compactMap { $0 }.joined(separator: " · ")
    }

    private static func when(_ date: Date) -> String {
        Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened) : date.formatted(date: .abbreviated, time: .shortened)
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

/// A stack of pull requests, each on the one before: where each stands, and rebasing or merging them together.
private struct RemoteStackSheet: View {
    let stack: RemoteStackStatus
    let busy: Bool
    let rebase: () -> Void
    let merge: (String) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(stack.layers) { layer in
                        HStack(spacing: 10) {
                            Image(systemName: layer.isCurrent ? "circle.fill" : "circle")
                                .font(AuxFont.label)
                                .foregroundStyle(layer.isCurrent ? palette.ink : palette.inkTertiary)
                            Text(layer.branch)
                                .font(AuxFont.code)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 4)
                            if layer.behind > 0 {
                                Text("\(layer.behind) behind").font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                            }
                            if let pr = layer.pr {
                                Text("#\(pr.number)").font(AuxFont.code).foregroundStyle(palette.inkSecondary)
                            }
                        }
                        .frame(minHeight: 44)
                        .accessibilityElement(children: .combine)
                    }
                } footer: {
                    if let root = stack.rootBase { Text("The stack starts from \(root).") }
                }
                Section {
                    Button("Rebase the Stack", systemImage: "arrow.triangle.2.circlepath") {
                        dismiss()
                        rebase()
                    }
                    Menu {
                        Button("Squash and Merge") { dismiss(); merge("squash") }
                        Button("Merge Commits") { dismiss(); merge("merge") }
                        Button("Rebase and Merge") { dismiss(); merge("rebase") }
                    } label: {
                        Label("Merge the Stack", systemImage: "arrow.triangle.merge")
                    }
                }
                .disabled(busy)
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader("Stacked Pull Requests")
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }
}

/// Parsed feedback from a Mac git RPC (`code.gitAction`, `code.branch`, `code.push`, `code.pullRequest`).
struct RemoteGitResult: Equatable {
    var message: String
    var detail: String?
    var url: URL?
    var urlLabel: String?

    static func commit(_ json: JSONValue) -> Self {
        let sha = json["commit"]?.text ?? json["sha"]?.text ?? json["hash"]?.text
        if let pullRequest = Self.webURL(json["url"]?.text ?? json["prUrl"]?.text) {
            return .init(message: sha.map { "Committed \($0.prefix(7)) and opened a pull request." } ?? "Committed and opened a pull request.",
                         detail: sha, url: pullRequest, urlLabel: "Open Pull Request")
        }
        return .init(message: sha.map { "Committed \($0.prefix(7))." } ?? "Committed.", detail: sha)
    }

    static func push(_ json: JSONValue, branch: String?) -> Self {
        let name = json["branch"]?.text ?? branch
        return .init(message: name.map { "Pushed \($0)." } ?? "Pushed.")
    }

    static func branch(_ json: JSONValue) -> Self {
        let name = json["branch"]?.text ?? json["name"]?.text
        return .init(message: name.map { "Created branch \($0)." } ?? "Created a branch.", detail: name)
    }

    static func pullRequest(_ json: JSONValue) -> Self {
        let created = json["created"]?.bool ?? true
        guard let url = webURL(json["url"]?.text ?? json["prUrl"]?.text) else { return .init(message: "Pull request ready.") }
        return .init(message: created ? "Pull request opened." : "Compare page ready to open a pull request.", detail: url.absoluteString,
                     url: url, urlLabel: created ? "Open Pull Request" : "Open Compare Page")
    }

    private static func webURL(_ text: String?) -> URL? {
        text.flatMap(URL.init(string:)).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
    }
}

private enum RemoteGitSubmission {
    case branch(name: String?)
    case pullRequest(title: String?, body: String?)
}

/// Naming a new branch, or titling a pull request, before the Mac makes it. Blank lets the Mac choose.
private struct RemoteGitActionSheet: View {
    let kind: RemoteChangesSheet.GitDraftKind
    let currentBranch: String?
    let submit: @MainActor (RemoteGitSubmission) async -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var primary = ""
    @State private var bodyText = ""

    var body: some View {
        NavigationStack {
            Form {
                switch kind {
                case .branch:
                    Section {
                        TextField("Branch name", text: $primary, prompt: palette.prompt("Leave blank to let your Mac name it"))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } footer: {
                        Text(currentBranch.map { "Starts from \($0)." } ?? "Starts from the current branch.")
                    }
                case .pullRequest:
                    Section("Title") {
                        TextField("Title", text: $primary, prompt: palette.prompt("Leave blank to fill from the commits"))
                    }
                    Section("Description") {
                        TextField("Description", text: $bodyText, prompt: palette.prompt("Optional"), axis: .vertical)
                            .lineLimit(4...10)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(kind == .branch ? "New Branch" : "Open Pull Request")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(kind == .branch ? "Create" : "Open") {
                        let title = primary.trimmingCharacters(in: .whitespacesAndNewlines)
                        let body = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
                        let submission: RemoteGitSubmission = kind == .branch
                            ? .branch(name: title.isEmpty ? nil : title)
                            : .pullRequest(title: title.isEmpty ? nil : title, body: body.isEmpty ? nil : body)
                        dismiss()
                        Task { await submit(submission) }
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }
}

/// One file's patch on its own, with lines to comment on and copy.
struct RemoteFileDiffView: View {
    let fileName: String
    let filePath: String
    @Binding var comments: [DiffLineComment]
    let read: @MainActor () async throws -> RemoteFileDiff

    init(fileName: String, filePath: String = "", comments: Binding<[DiffLineComment]> = .constant([]),
         read: @escaping @MainActor () async throws -> RemoteFileDiff) {
        self.fileName = fileName
        self.filePath = filePath.isEmpty ? fileName : filePath
        self._comments = comments
        self.read = read
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var section: DiffFileSection?
    @State private var problem: String?
    @State private var wrapLines = false
    @State private var selection: DiffSelection?
    @State private var commenting: CodeLineTarget?

    var body: some View {
        Group {
            if let problem {
                ScrollView { CodeNote(text: problem, systemImage: "exclamationmark.triangle") { Task { await load() } } }
            } else if let section {
                NativeDiffTableView(sections: [section], wrapLines: wrapLines, selection: $selection, jump: .constant(nil),
                                    showsFileHeaders: false, bottomInset: selection == nil ? 24 : 84, onRefresh: { await load() })
                    .ignoresSafeArea(edges: .bottom)
            } else {
                LoadingSkeleton(.code)
                    .accessibilityLabel("Loading the file’s changes")
            }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            if let chosen = selection, let layout = section?.layout {
                DiffSelectionBar(summary: layout.selectionSummary(for: chosen.rows)) {
                    commenting = CodeLineTarget(path: filePath, lines: layout.lineLabel(for: chosen.rows), snippet: layout.selectedCodeText(in: chosen.rows))
                } copy: {
                    UIPasteboard.copy(layout.selectedCodeText(in: chosen.rows), model: model)
                    selection = nil
                } clear: {
                    selection = nil
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
        .sheet(item: $commenting) { target in
            CodeLineCommentSheet(target: target) { text in
                comments.append(DiffLineComment(filePath: target.path, lineLabel: target.lines, snippet: target.snippet, text: text))
                selection = nil
            }
            .environment(\.palette, palette)
        }
        .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
        .navigationTitle(fileName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Toggle(isOn: $wrapLines) { Label("Wrap Lines", systemImage: "arrow.turn.down.left") }
                    .toggleStyle(.button)
                    .accessibilityLabel("Wrap lines")
            }
        }
        .task { await load() }
    }

    private func load() async {
        problem = nil
        do {
            let diff = try await read()
            let content: DiffFileSection.Content = if diff.isBinary { .note("A binary file, so there’s no text to compare.") }
                else if diff.lines.isEmpty { .note("Nothing in this file’s text changed.") }
                else { .rows(DiffLayout(remoteDiff: diff), language: .detect(fileName: fileName), truncated: diff.isTruncated) }
            section = DiffFileSection(id: filePath, name: fileName, detail: "", content: content)
            selection = nil
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }
}
