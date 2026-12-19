import AuxRemote
import SwiftUI

struct RemoteGitHubIssueScope: Hashable, Identifiable {
    let account: String
    let host: String
    let session: String

    var id: Self { self }

    @MainActor static func active(in model: AppModel) -> Self? {
        guard model.remote.features.contains(.gitHubIssueWrites),
              let account = model.remote.account, let host = model.remote.host?.id,
              let chat = model.agent.remoteSession, chat.projectID != nil || chat.cwd != nil,
              !chat.ephemeral, chat.archivedAt == nil, model.agent.isViewingRemoteChat(chat.id, host: host) else { return nil }
        return .init(account: account, host: host, session: chat.id)
    }

    @MainActor func verify(_ model: AppModel) async throws {
        guard Self.active(in: model) == self else {
            throw RemoteError(code: "ISSUE_SCOPE_CHANGED", message: "Open the Mac chat this issue belongs to and try again.")
        }
        guard model.remote.isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to review and manage issues.")
        }
        if !model.remote.isDemo, await model.remote.client.account != account {
            throw RemoteError.signedOut
        }
        try Task.checkCancellation()
        guard Self.active(in: model) == self else {
            throw RemoteError(code: "ISSUE_SCOPE_CHANGED", message: "Open the Mac chat this issue belongs to and try again.")
        }
    }
}

struct RemoteGitHubIssuesSheet: View {
    let scope: RemoteGitHubIssueScope
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var textSize
    @State private var query = ""
    @State private var filter = RemoteGitHubIssue.Filter.open
    @State private var reload = UUID()
    @State private var result: (search: Search, rows: [RemoteGitHubIssue])?
    @State private var problem: (search: Search, message: String)?
    @State private var editing: GitHubIssueEditorRequest?

    private struct Search: Hashable {
        let filter: RemoteGitHubIssue.Filter
        let query: String
        let reload: UUID
        let current: Bool

        /// A new reload token invalidates requests, not the rows already
        /// displayed for this filter and repository.
        func displays(_ previous: Search) -> Bool {
            current && previous.current && filter == previous.filter && query == previous.query
        }
    }

    private var search: Search {
        .init(filter: filter, query: String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200)),
              reload: reload, current: RemoteGitHubIssueScope.active(in: model) == scope)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Group {
                        if textSize.isAccessibilitySize { stateFilter.pickerStyle(.menu) }
                        else { stateFilter.pickerStyle(.segmented) }
                    }
                    .disabled(!search.current)
                }
                if !search.current {
                    Text("Open the originating Mac chat to see its issues.").foregroundStyle(palette.inkSecondary)
                } else if let problem, problem.search == search {
                    Section {
                        Text(problem.message).foregroundStyle(palette.inkSecondary)
                        Button("Retry") { reload = UUID() }
                    }
                } else if let result, search.displays(result.search) {
                    if result.rows.isEmpty {
                        Text("No matching issues.").foregroundStyle(palette.inkSecondary)
                    }
                    ForEach(result.rows, id: \.url) { issue in
                        NavigationLink(value: issue) { GitHubIssueHeading(issue: issue) }
                            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                Button("Work on Issue", systemImage: "hammer") { workOn(issue) }
                                    .tint(.gray)
                            }
                            .contextMenu {
                                Button("Work on Issue", systemImage: "hammer") { workOn(issue) }
                                Link(destination: issue.url) { Label("Open in GitHub", systemImage: "arrow.up.right.square") }
                            }
                            .accessibilityAction(named: "Work on Issue") { workOn(issue) }
                    }
                } else {
                    LoadingSkeleton(.rows).accessibilityLabel("Loading Issues…")
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationDestination(for: RemoteGitHubIssue.self) { issue in
                GitHubIssueDetailsView(scope: scope, issue: issue, updated: { reload = UUID() }, workOn: workOn)
            }
            .navigationTitle("GitHub Issues")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "Search issues")
            .refreshable { reload = UUID() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close GitHub issues")
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("New Issue", systemImage: "square.and.pencil") { editing = .init(action: .create) }
                        .disabled(!search.current || !model.remote.isReady)
                }
            }
            .task(id: search) { await load(search) }
        }
        .sheet(item: $editing) { request in
            GitHubIssueEditor(scope: scope, request: request) { reload = UUID() }
                .environment(\.palette, palette)
        }
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        #if DEBUG
        .task {
            guard model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxGitHubIssueReviewDemo") else { return }
            try? await Task.sleep(for: .milliseconds(450))
            if !Task.isCancelled { editing = .init(action: .edit, detail: RemoteDemo.gitHubIssueDetails) }
        }
        #endif
    }

    private var stateFilter: some View {
        Picker("State", selection: $filter) {
            Text("Open").tag(RemoteGitHubIssue.Filter.open)
            Text("Closed").tag(RemoteGitHubIssue.Filter.closed)
            Text("All").tag(RemoteGitHubIssue.Filter.all)
        }
    }

    /// Starts a Mac chat on the issue, in this chat's Project, and goes to it.
    private func workOn(_ issue: RemoteGitHubIssue) {
        dismiss()
        model.agent.workOnGitHubItem(kind: "issue", number: issue.number, title: issue.title, url: issue.url,
                                     projectID: model.agent.remoteSession?.projectID)
    }

    private func load(_ request: Search) async {
        guard request.current else { return }
        do {
            if !request.query.isEmpty { try await Task.sleep(for: .milliseconds(300)) }
            try await scope.verify(model)
            let rows: [RemoteGitHubIssue]
            if model.remote.isDemo {
                #if DEBUG
                rows = RemoteDemo.gitHubIssues.filter {
                    (request.filter == .all || $0.state.rawValue.lowercased() == request.filter.rawValue)
                        && (request.query.isEmpty || $0.title.localizedStandardContains(request.query))
                }
                #else
                rows = []
                #endif
            } else {
                rows = try await model.remote.client.gitHubIssues(in: scope.session, host: scope.host, matching: request.query, filter: request.filter)
            }
            guard !Task.isCancelled, search == request else { return }
            result = (request, rows)
            problem = nil
        } catch is CancellationError {
        } catch {
            if search == request { problem = (request, error.localizedDescription) }
        }
    }
}

private struct GitHubIssueHeading: View {
    let issue: RemoteGitHubIssue
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(issue.title).font(AuxFont.row).foregroundStyle(palette.ink)
            metadata.font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
        .padding(.vertical, 4)
    }

    private var metadata: some View {
        let layout = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout())
        return layout {
            HStack {
                Text("#\(issue.number)").monospacedDigit()
                Label(issue.state == .open ? "Open" : "Closed", systemImage: issue.state == .open ? "circle" : "checkmark.circle")
            }
            if issue.linked { Label("Linked to chat", systemImage: "link") }
        }
    }
}

private struct GitHubIssueDetailsView: View {
    let scope: RemoteGitHubIssueScope
    let issue: RemoteGitHubIssue
    let updated: () -> Void
    let workOn: (RemoteGitHubIssue) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var detail: RemoteGitHubIssueDetails?
    @State private var editing: GitHubIssueEditorRequest?
    @State private var problem: String?
    @State private var loading = false

    var body: some View {
        List {
            if RemoteGitHubIssueScope.active(in: model) != scope {
                Text("Open the originating Mac chat to see this issue.").foregroundStyle(palette.inkSecondary)
            } else {
                issueContent
            }
        }
        .scrollContentBackground(.hidden)
        .themedRows()
        .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
        .navigationTitle("Issue #\(issue.number)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if let detail, RemoteGitHubIssueScope.active(in: model) == scope {
                    Menu("Issue Actions", systemImage: "ellipsis.circle") {
                        change(.edit, detail: detail)
                        change(.comment, detail: detail)
                        change(detail.issue.state == .open ? .close : .reopen, detail: detail)
                    }
                    .disabled(loading || !model.remote.isReady)
                }
            }
        }
        .task(id: RemoteGitHubIssueScope.active(in: model) == scope) { await load() }
        .sheet(item: $editing) { request in
            GitHubIssueEditor(scope: scope, request: request) {
                updated()
                Task { await load() }
            }
            .environment(\.palette, palette)
        }
        .refreshable { await load() }
        .preferredColorScheme(palette.colorScheme)
    }

    @ViewBuilder private var issueContent: some View {
        let current = detail?.issue ?? issue
        Section {
            GitHubIssueHeading(issue: current)
            Button {
                workOn(current)
            } label: {
                Label("Work on Issue", systemImage: "hammer")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Starts a Mac chat on this issue")
            Link("Open in GitHub", destination: current.url)
                .frame(minHeight: 44)
        }

        if let detail {
            Section("Description") {
                Text(detail.body.isEmpty ? "No description" : detail.body)
                    .textSelection(.enabled)
                    .foregroundStyle(palette.ink)
            }
            if !detail.labels.isEmpty || !detail.assignees.isEmpty {
                Section {
                    if !detail.labels.isEmpty { LabeledContent("Labels", value: detail.labels.joined(separator: ", ")) }
                    if !detail.assignees.isEmpty {
                        LabeledContent("Assignees", value: detail.assignees.map { "@" + $0 }.joined(separator: ", "))
                    }
                }
            }
        }
        if let problem {
            Section {
                Text(problem).foregroundStyle(palette.inkSecondary)
                Button("Retry") { Task { await load() } }.disabled(loading)
            }
        } else if detail == nil {
            LoadingSkeleton(.lines).accessibilityLabel("Loading Issue…")
        }
    }

    private func change(_ action: RemoteGitHubIssueDraft.Action, detail: RemoteGitHubIssueDetails) -> some View {
        Button(action.editorTitle) { editing = .init(action: action, detail: detail) }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            try await scope.verify(model)
            let latest: RemoteGitHubIssueDetails
            if model.remote.isDemo {
                #if DEBUG
                guard let demo = RemoteDemo.gitHubIssueDetail(issue) else { return }
                latest = demo
                #else
                return
                #endif
            } else {
                latest = try await model.remote.client.gitHubIssue(issue.number, in: scope.session, host: scope.host)
            }
            guard RemoteGitHubIssueScope.active(in: model) == scope, !Task.isCancelled else { return }
            guard latest.issue.url == issue.url else {
                throw RemoteError(code: "CONFLICT", message: "The GitHub repository changed. Go back and reload the issue list.")
            }
            detail = latest
            problem = nil
        } catch is CancellationError {
        } catch {
            problem = error.localizedDescription
        }
    }
}

private struct GitHubIssueEditorRequest: Identifiable {
    let action: RemoteGitHubIssueDraft.Action
    var detail: RemoteGitHubIssueDetails?
    var id: String { action.rawValue + String(detail?.issue.number ?? 0) }
}

struct GitHubIssueFormValues {
    enum PeopleField: String, CaseIterable {
        case addLabels, removeLabels, addAssignees, removeAssignees

        var title: String {
            switch self {
            case .addLabels: "Add labels"
            case .removeLabels: "Remove labels"
            case .addAssignees: "Assign to"
            case .removeAssignees: "Remove assignees"
            }
        }
    }

    let action: RemoteGitHubIssueDraft.Action
    let original: RemoteGitHubIssueDetails?
    var title: String
    var body: String
    var reason = RemoteGitHubIssueDraft.Reason.completed
    var people: [PeopleField: String] = [:]

    init(action: RemoteGitHubIssueDraft.Action, original: RemoteGitHubIssueDetails?) {
        self.action = action
        self.original = original
        title = original?.issue.title ?? ""
        body = action == .edit ? original?.body ?? "" : ""
    }

    var editsIssue: Bool { action == .create || action == .edit }

    /// GitHub's own limit for an issue body or comment, which the Mac takes too.
    static let bodyLimit = 65_536

    func draft() throws -> RemoteGitHubIssueDraft {
        let number = original?.issue.number
        guard action == .create || number != nil else { throw failure("Choose an issue.") }
        var changes = RemoteGitHubIssueDraft.Fields()
        if editsIssue {
            let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, title.utf16.count <= 256 else {
                throw failure("Use a title from 1 to 256 characters.")
            }
            guard body.utf16.count <= Self.bodyLimit else { throw failure("Use a description of up to 65,536 characters.") }
            if title != original?.issue.title { changes.title = title }
            if body != original?.body { changes.body = body }
            changes.addLabels = try names(.addLabels)
            changes.addAssignees = try names(.addAssignees)
            if action == .edit {
                changes.removeLabels = try names(.removeLabels)
                changes.removeAssignees = try names(.removeAssignees)
            }
            guard changes != .init() else { throw failure("Make a change to review it.") }
        } else if action == .comment {
            let comment = body.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !comment.isEmpty, comment.utf16.count <= Self.bodyLimit else {
                throw failure("Use a comment from 1 to 65,536 characters.")
            }
            changes.body = comment
        } else if action == .close {
            changes.reason = reason
        }
        return .init(action: action, number: number, fields: changes)
    }

    private func names(_ field: PeopleField) throws -> [String] {
        var seen = Set<String>()
        let lines = (people[field] ?? "").split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        guard lines.count <= 20, lines.allSatisfy({ $0.utf16.count <= 100 }) else {
            throw failure("Use up to 20 labels or usernames per field, each at most 100 characters.")
        }
        return lines
    }

    private func failure(_ message: String) -> RemoteError { .init(code: "ISSUE_DRAFT", message: message) }
}

private struct GitHubIssueEditor: View {
    let scope: RemoteGitHubIssueScope
    let completed: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var form: GitHubIssueFormValues
    @State private var labelsExpanded = false
    @State private var review: RemoteGitHubIssuePublication?
    @State private var receipt: RemoteGitHubIssueReceipt?
    @State private var problem: String?
    @State private var busy = false
    @State private var publishing = false
    @State private var uncertain = false

    init(scope: RemoteGitHubIssueScope, request: GitHubIssueEditorRequest, completed: @escaping () -> Void) {
        self.scope = scope
        self.completed = completed
        _form = State(initialValue: .init(action: request.action, original: request.detail))
    }

    var body: some View {
        NavigationStack {
            Form {
                if RemoteGitHubIssueScope.active(in: model) != scope {
                    Text("Open the originating Mac chat to manage this issue.").foregroundStyle(palette.inkSecondary)
                } else if let receipt {
                    Section {
                        Label(form.action.completion, systemImage: "checkmark.circle")
                        if let url = receipt.url { Link("Open in GitHub", destination: url) }
                    }
                } else if let review {
                    reviewContent(review)
                } else {
                    formContent.disabled(busy)
                }
                if let problem, RemoteGitHubIssueScope.active(in: model) == scope {
                    Section { Text(problem).foregroundStyle(palette.inkSecondary) }
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(receipt != nil ? "GitHub" : review != nil ? "Review Issue" : form.action.editorTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(receipt != nil ? "Done" : review != nil && !uncertain ? "Back" : "Cancel") {
                        if review != nil, receipt == nil, !uncertain {
                            self.review = nil
                            problem = nil
                        } else {
                            dismiss()
                        }
                    }
                    .disabled(busy)
                }
            }
        }
        .interactiveDismissDisabled(publishing)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        #if DEBUG
        .task {
            guard model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxGitHubIssueReviewDemo") else { return }
            form.title = "Preview drops the checkout line item after refresh"
            form.body = "Refreshing a preview checkout drops the item. Reproduces with the default sample project."
            form.people[.addLabels] = "bug\npreview"
            form.people[.addAssignees] = "sample-reviewer"
            await prepare()
        }
        #endif
    }

    @ViewBuilder private var formContent: some View {
        if let original = form.original {
            Section { GitHubIssueHeading(issue: original.issue) }
        }
        if form.editsIssue {
            Section("Title") {
                TextField("Issue title", text: $form.title)
            }
            Section("Description") {
                TextField("Describe the issue", text: $form.body, axis: .vertical).lineLimit(4...12)
            }
            Section {
                DisclosureGroup("Labels and Assignees", isExpanded: $labelsExpanded) {
                    if let original = form.original {
                        if !original.labels.isEmpty { LabeledContent("Labels", value: original.labels.joined(separator: ", ")) }
                        if !original.assignees.isEmpty {
                            LabeledContent("Assignees", value: original.assignees.map { "@" + $0 }.joined(separator: ", "))
                        }
                    }
                    ForEach(GitHubIssueFormValues.PeopleField.allCases, id: \.self) { field in
                        if form.action == .edit || field == .addLabels || field == .addAssignees {
                            entry(field)
                        }
                    }
                }
            } footer: {
                Text("Use one exact label or GitHub username per line.")
            }
        } else if form.action == .comment {
            Section("Comment") {
                TextField("Write a comment", text: $form.body, axis: .vertical).lineLimit(4...12)
            }
        } else if form.action == .close {
            Section {
                Picker("Reason", selection: $form.reason) {
                    ForEach(RemoteGitHubIssueDraft.Reason.allCases, id: \.self) { reason in
                        Text(reason.title).tag(reason)
                    }
                }
            }
        }
        Section {
            Button { Task { await send() } } label: {
                if busy { ProgressView("Sending to GitHub…") } else { Text(form.action.confirmTitle).fontWeight(.semibold) }
            }
            .disabled(busy || RemoteGitHubIssueScope.active(in: model) != scope)
        }
    }

    private func entry(_ field: GitHubIssueFormValues.PeopleField) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(field.title).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
            TextField(field.title, text: Binding(get: { form.people[field] ?? "" }, set: { form.people[field] = $0 }), axis: .vertical)
                .textInputAutocapitalization(.never)
        }
    }

    private func reviewContent(_ item: RemoteGitHubIssuePublication) -> some View {
        let preview = item.preview
        let names: [(String, [String])] = [
            ("Add labels", preview.fields.addLabels), ("Remove labels", preview.fields.removeLabels),
            ("Assign to", preview.fields.addAssignees.map { "@" + $0 }),
            ("Remove assignees", preview.fields.removeAssignees.map { "@" + $0 }),
        ]
        return Group {
            Section("GitHub Destination") {
                VStack(alignment: .leading, spacing: 6) {
                    Text(preview.number.map { "\(preview.repository) #\($0)" } ?? preview.repository)
                        .font(AuxFont.headline).foregroundStyle(palette.ink)
                    Text("@\(preview.login)").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                    if let host = preview.host { Text(host).font(AuxFont.meta).foregroundStyle(palette.inkSecondary) }
                    if let title = preview.title { Text(title).font(AuxFont.callout).foregroundStyle(palette.inkSecondary) }
                }
                .accessibilityElement(children: .combine)
            }
            Section("Changes") {
                if let title = preview.fields.title { reviewedField("Title", value: title) }
                if let body = preview.fields.body {
                    reviewedField(form.action == .comment ? "Comment" : "Description", value: body.isEmpty ? "Empty description" : body)
                }
                if let reason = preview.fields.reason { reviewedField("Reason", value: reason.title) }
                ForEach(names.indices, id: \.self) { index in
                    if !names[index].1.isEmpty { reviewedField(names[index].0, value: names[index].1.joined(separator: ", ")) }
                }
                if form.action == .reopen { Text("Reopen this issue.") }
            }
            Section {
                if uncertain {
                    if let url = form.original?.issue.url { Link("Check Issue on GitHub", destination: url) }
                    Button("Send Again") {
                        uncertain = false
                        review = nil
                        Task { await send() }
                    }
                    .disabled(busy || RemoteGitHubIssueScope.active(in: model) != scope)
                    Text("If the first one went through, sending again makes it twice.").foregroundStyle(palette.inkSecondary)
                } else {
                    Button { Task { await publish(item) } } label: {
                        if busy { ProgressView("Sending to GitHub…") } else { Text(form.action.confirmTitle).fontWeight(.semibold) }
                    }
                    .disabled(busy || RemoteGitHubIssueScope.active(in: model) != scope)
                }
            }
        }
    }

    private func reviewedField(_ name: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(name).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
            Text(value).font(AuxFont.body).foregroundStyle(palette.ink).textSelection(.enabled)
        }
    }

    /// The person wrote the change in the form; one tap has the Mac preview it (checking the issue hasn't changed
    /// since it loaded) and publishes exactly that preview. The review screen shows only if something needs a look.
    private func send() async {
        await prepare()
        guard let review, problem == nil else { return }
        await publish(review)
    }

    private func prepare() async {
        guard !busy else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            let draft = try form.draft()
            try await scope.verify(model)
            let candidate: RemoteGitHubIssuePublication
            if model.remote.isDemo {
                #if DEBUG
                guard let demo = RemoteDemo.previewGitHubIssue(draft, original: form.original) else { return }
                candidate = demo
                #else
                return
                #endif
            } else {
                candidate = try await model.remote.client.previewGitHubIssue(draft, in: scope.session, host: scope.host)
            }
            guard RemoteGitHubIssueScope.active(in: model) == scope, !Task.isCancelled else { return }
            if let expected = form.original?.issue, !candidate.preview.matches(expected) {
                throw RemoteError(code: "CONFLICT", message: "The GitHub repository changed. Go back and reload the issue list.")
            }
            Haptics.tick()
            review = candidate
        } catch is CancellationError {
        } catch {
            problem = error.localizedDescription
        }
    }

    private func publish(_ item: RemoteGitHubIssuePublication) async {
        guard !busy, !uncertain, review == item else { return }
        busy = true
        publishing = true
        problem = nil
        var attempted = false
        defer {
            busy = false
            publishing = false
        }
        do {
            try await scope.verify(model)
            attempted = true
            let result: RemoteGitHubIssueReceipt
            if model.remote.isDemo {
                #if DEBUG
                guard let demo = RemoteGitHubIssueReceipt(json: ["url": .string(form.original?.issue.url.absoluteString ?? "")]) else { return }
                result = demo
                #else
                return
                #endif
            } else {
                result = try await model.remote.client.publishGitHubIssue(item, in: scope.session, host: scope.host)
            }
            guard RemoteGitHubIssueScope.active(in: model) == scope else { return }
            Haptics.success()
            receipt = result
            completed()
        } catch {
            let code = (error as? RemoteError)?.code
            let declined: Set<String> = ["CONFLICT", "BAD_REQUEST", "PRECONDITION_FAILED", "NOT_FOUND", "FORBIDDEN", "HOST_OFFLINE",
                                         "HOST_DISABLED", "HOST_FORBIDDEN", "PAIRING_REQUIRED", "SIGNED_OUT"]
            uncertain = attempted && !(code.map(declined.contains) ?? false)
            if code == "CONFLICT" || code == "PRECONDITION_FAILED" { review = nil }
            Haptics.error()
            problem = uncertain ? "GitHub hasn’t confirmed whether the change went through." : error.localizedDescription
        }
    }
}

private extension RemoteGitHubIssueDraft.Action {
    var editorTitle: String {
        switch self {
        case .create: "New Issue"
        case .edit: "Edit Issue"
        case .comment: "Write Comment"
        case .close: "Close Issue"
        case .reopen: "Reopen Issue"
        }
    }

    var confirmTitle: String {
        switch self {
        case .create: "Create Issue"
        case .edit: "Update Issue"
        case .comment: "Post Comment"
        case .close: "Close Issue"
        case .reopen: "Reopen Issue"
        }
    }

    var completion: String {
        switch self {
        case .create: "Issue created"
        case .edit: "Issue updated"
        case .comment: "Comment posted"
        case .close: "Issue closed"
        case .reopen: "Issue reopened"
        }
    }
}

private extension RemoteGitHubIssueDraft.Reason {
    var title: String { self == .completed ? "Completed" : "Not planned" }
}
