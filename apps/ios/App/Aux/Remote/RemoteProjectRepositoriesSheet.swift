import AuxRemote
import SwiftUI

struct RemoteProjectRepositoryScope: Hashable, Identifiable {
    let account: String
    let host: String
    let session: String
    let project: String

    var id: Self { self }

    @MainActor static func active(in model: AppModel) -> Self? {
        guard model.remote.features.contains(.projectRepositoryReview),
              let account = model.remote.account, let host = model.remote.host?.id,
              let chat = model.agent.remoteSession, let project = chat.projectID,
              !chat.ephemeral, chat.archivedAt == nil,
              model.agent.isViewingRemoteChat(chat.id, host: host) else { return nil }
        return .init(account: account, host: host, session: chat.id, project: project)
    }

    @MainActor func verify(_ model: AppModel) async throws {
        guard Self.active(in: model) == self else { throw Self.changed }
        guard model.remote.isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to review its repositories.")
        }
        if !model.remote.isDemo, await model.remote.client.account != account { throw RemoteError.signedOut }
        try Task.checkCancellation()
        guard Self.active(in: model) == self else { throw Self.changed }
    }

    private static var changed: RemoteError {
        RemoteError(code: "PROJECT_REPOSITORY_SCOPE_CHANGED", message: "Open the originating Mac chat to review its Project repositories.")
    }
}

private enum RepositoryPage: Hashable {
    case changes(RemoteProjectRepository)
    case file(RemoteProjectRepository, RemoteProjectRepositoryFile, head: String?)
}

struct RemoteProjectRepositoriesSheet: View {
    let scope: RemoteProjectRepositoryScope

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var repositories: [RemoteProjectRepository]?
    @State private var problem: String?
    @State private var pending = false
    @State private var pages: [RepositoryPage] = []

    private var isCurrent: Bool { RemoteProjectRepositoryScope.active(in: model) == scope }

    var body: some View {
        NavigationStack(path: $pages) {
            List {
                if !isCurrent {
                    Text("Open the originating Mac chat to review its Project repositories.")
                        .foregroundStyle(palette.inkSecondary)
                } else {
                    if let problem {
                        Section {
                            Text(problem).foregroundStyle(palette.inkSecondary)
                            Button("Retry") { Task { await load() } }.disabled(pending)
                        }
                    }
                    if let repositories {
                        if repositories.isEmpty {
                            Text("Add repositories to this Project in Aux on your Mac.")
                                .foregroundStyle(palette.inkSecondary)
                        }
                        ForEach(repositories) { repository in
                            Section {
                                Toggle(isOn: Binding(get: { repository.selected }, set: { selected in
                                    Task { await setSelected(repository, selected: selected) }
                                })) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(repository.name).font(AuxFont.row).foregroundStyle(palette.ink)
                                        Text(repository.pathOnMac).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                                            .lineLimit(2)
                                    }
                                    .fixedSize(horizontal: false, vertical: true)
                                    .padding(.vertical, 4)
                                }
                                .disabled(pending)
                                .accessibilityHint("Include this repository in this chat’s review")
                                if repository.selected {
                                    NavigationLink(value: RepositoryPage.changes(repository)) {
                                        Text("Review Changes").foregroundStyle(palette.ink)
                                    }
                                    .disabled(pending)
                                    .accessibilityHint(repository.name)
                                }
                            }
                        }
                    } else if problem == nil {
                        LoadingSkeleton(.rows).accessibilityLabel("Loading Repositories…")
                    }
                }
            }
            .themedRows()
            .navigationTitle("Project Repositories")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close Project repositories")
                }
            }
            .navigationDestination(for: RepositoryPage.self) { page in
                switch page {
                case .changes(let repository):
                    RemoteProjectRepositoryChangesView(scope: scope, repository: repository, onOpen: openChat)
                case .file(let repository, let file, let head):
                    RemoteFileDiffView(fileName: file.name) {
                        try await scope.verify(model)
                        if model.remote.isDemo { return ProjectRepositorySample.diff }
                        let diff = try await model.remote.client.projectRepositoryDiff(file, repository: repository, head: head, in: scope.session, projectID: scope.project, host: scope.host)
                        try await scope.verify(model)
                        return diff
                    }
                }
            }
            .refreshable { await load() }
            .task(id: isCurrent) { if isCurrent { await load() } }
        }
        .presentationCornerRadius(34)
        .tint(palette.ink)
    }

    private func load() async {
        guard !pending else { return }
        pending = true
        defer { pending = false }
        problem = nil
        do {
            try await scope.verify(model)
            if model.remote.isDemo {
                repositories = ProjectRepositorySample.repositories
                #if DEBUG
                switch UserDefaults.standard.string(forKey: "AuxProjectRepositoriesDemo") {
                case "changes": pages = [.changes(ProjectRepositorySample.repositories[0])]
                case "diff": pages = [.changes(ProjectRepositorySample.repositories[0]), .file(ProjectRepositorySample.repositories[0], ProjectRepositorySample.file, head: ProjectRepositorySample.head)]
                default: break
                }
                #endif
                return
            }
            let reply = try await model.remote.client.projectRepositories(in: scope.session, projectID: scope.project, host: scope.host)
            try await scope.verify(model)
            repositories = reply
        } catch is CancellationError {
        } catch {
            if isCurrent { problem = error.localizedDescription }
        }
    }

    private func setSelected(_ repository: RemoteProjectRepository, selected: Bool) async {
        guard !pending, let repositories else { return }
        pending = true
        defer { pending = false }
        problem = nil
        let ids = repositories.filter { $0.id == repository.id ? selected : $0.selected }.map(\.id)
        do {
            try await scope.verify(model)
            if model.remote.isDemo {
                self.repositories = ProjectRepositorySample.withSelection(ids)
                return
            }
            let reply = try await model.remote.client.selectProjectRepositories(ids, in: scope.session, projectID: scope.project, host: scope.host)
            try await scope.verify(model)
            self.repositories = reply
        } catch is CancellationError {
        } catch {
            if isCurrent { problem = error.localizedDescription }
        }
    }

    private func openChat(_ chatID: String) async {
        guard isCurrent else { return }
        dismiss()
        if model.remote.isDemo {
            if let chat = model.remote.sessions.first(where: { $0.id == chatID }) {
                model.showChat(chatID: chat.id)
                await model.agent.openRemote(chat)
            }
        } else {
            await model.remote.openChat(chatID, host: scope.host, requiredAccount: scope.account)
        }
    }
}

private struct RemoteProjectRepositoryChangesView: View {
    let scope: RemoteProjectRepositoryScope
    let repository: RemoteProjectRepository
    let onOpen: @MainActor (String) async -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var changes: RemoteProjectRepositoryChanges?
    @State private var problem: String?
    @State private var opening = false

    private var isCurrent: Bool { RemoteProjectRepositoryScope.active(in: model) == scope }

    var body: some View {
        List {
            if !isCurrent {
                Text("Open the originating Mac chat to see these changes.").foregroundStyle(palette.inkSecondary)
            } else {
                if let problem {
                    Section { Text(problem).foregroundStyle(palette.inkSecondary) }
                }
                if let changes {
                    Section {
                        if let branch = changes.branch {
                            Label(branch, systemImage: "arrow.triangle.branch")
                                .font(AuxFont.row).foregroundStyle(palette.inkSecondary)
                        }
                        if repository.worktreeChatID == nil && changes.head == nil {
                            Text("Make an initial commit on the Mac to open a worktree chat.")
                                .foregroundStyle(palette.inkSecondary)
                        } else if repository.worktreeChatID != scope.session {
                            Button {
                                Task { await openWorktree() }
                            } label: {
                                Label(repository.worktreeChatID == nil ? "Open Worktree Chat" : "Open Linked Chat", systemImage: "bubble.left")
                            }
                            .disabled(opening)
                            .accessibilityHint("Work in this repository’s separate checkout on the Mac")
                        }
                    }
                    Section("Changed Files") {
                        if changes.files.isEmpty {
                            Text("No changed files.").foregroundStyle(palette.inkSecondary)
                        }
                        ForEach(changes.files) { file in
                            NavigationLink(value: RepositoryPage.file(repository, file, head: changes.head)) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(file.path).font(AuxFont.row).foregroundStyle(palette.ink)
                                    Text(file.previousPath.map { "Renamed from \($0)" } ?? file.status.rawValue.capitalized)
                                        .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.vertical, 4)
                            }
                        }
                        if changes.files.count < changes.total {
                            Text("Showing \(changes.files.count) of \(changes.total) files.")
                                .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                        }
                    }
                } else if problem == nil {
                    LoadingSkeleton(.rows).accessibilityLabel("Loading Changes…")
                } else {
                    Button("Retry") { Task { await load() } }
                }
            }
        }
        .themedRows()
        .navigationTitle(repository.name)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task(id: isCurrent) { if isCurrent { await load() } }
    }

    private func load() async {
        problem = nil
        do {
            try await scope.verify(model)
            let reply = if model.remote.isDemo {
                ProjectRepositorySample.changes(repository)
            } else {
                try await model.remote.client.projectRepositoryChanges(repository, in: scope.session, projectID: scope.project, host: scope.host)
            }
            try await scope.verify(model)
            changes = reply
        } catch is CancellationError {
        } catch {
            if isCurrent { problem = error.localizedDescription }
        }
    }

    private func openWorktree() async {
        guard !opening else { return }
        opening = true
        defer { opening = false }
        problem = nil
        do {
            try await scope.verify(model)
            let chatID = if model.remote.isDemo {
                repository.worktreeChatID ?? "sample-storefront-worktree"
            } else {
                try await model.remote.client.openProjectRepositoryWorktree(repository, head: changes?.head, in: scope.session, projectID: scope.project, host: scope.host)
            }
            try await scope.verify(model)
            await onOpen(chatID)
        } catch is CancellationError {
        } catch {
            if isCurrent { problem = error.localizedDescription }
        }
    }
}

private enum ProjectRepositorySample {
    static let service = String(repeating: "a", count: 64)
    static let head = String(repeating: "e", count: 40)
    static let repositories = withSelection(["primary", service])
    static let file = RemoteProjectRepositoryFile(json: ["path": "Sources/Cart/Checkout.swift", "status": "modified"])!
    static let diff = RemoteFileDiff(patch: "@@ -14,3 +14,3 @@\n struct Checkout {\n-    return subtotal\n+    return subtotal + tax\n }\n")

    static func withSelection(_ ids: [String]) -> [RemoteProjectRepository] {
        [
            RemoteProjectRepository(json: ["id": "primary", "checkoutId": .string(String(repeating: "b", count: 64)), "name": "Storefront", "root": "/Projects/Storefront", "selected": .bool(ids.contains("primary"))]),
            RemoteProjectRepository(json: ["id": .string(service), "checkoutId": .string(service), "name": "Payments API", "root": "/Projects/Services/Payments", "selected": .bool(ids.contains(service)), "worktreeChatId": "sample-payments-worktree"]),
        ].compactMap { $0 }
    }

    static func changes(_ repository: RemoteProjectRepository) -> RemoteProjectRepositoryChanges {
        RemoteProjectRepositoryChanges(json: ["groups": [
            ["id": .string(repository.id), "branch": repository.id == "primary" ? "fix/checkout" : "main", "head": .string(head), "total": 2, "files": [
                ["path": .string(file.path), "status": "modified"],
                ["path": "Tests/CheckoutTests.swift", "status": "added"],
            ]],
        ]], repositoryID: repository.id)!
    }
}
