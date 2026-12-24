import AuxRemote
import SwiftUI

/// GitHub across the Mac's Projects, as the Mac's inbox shows it: pull requests waiting for your review, your pull
/// requests whose checks are failing, and issues assigned to you, each with the chats that worked on it.
struct CodeReviewInbox: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var config: RemoteGitHubInboxConfig?
    @State private var view = RemoteGitHubInboxView.reviews
    @State private var projects: [RemoteGitHubInboxProject]?
    @State private var problem: String?
    @State private var loadingMore: String?
    @State private var choosingProjects = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    SegmentedChips(title: "Show", selection: $view, options: [
                        (.reviews, "To Review"), (.failing, "Failing"), (.issues, "Issues"),
                    ])
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                    .listRowBackground(Color.clear)
                }
                content
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .refreshable { await loadItems() }
            .navigationTitle("GitHub")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close GitHub")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Projects", systemImage: "folder.badge.gearshape") {
                        Haptics.tap()
                        choosingProjects = true
                    }
                    .disabled(config == nil)
                    .accessibilityLabel("Choose Projects")
                }
            }
            .task { await loadConfig() }
            .task(id: view) { await changeView() }
        }
        .sheet(isPresented: $choosingProjects) {
            if let config {
                CodeInboxProjectsSheet(config: config) { chosen in
                    Task {
                        self.config = try? await model.remote.setGitHubInbox(projectIDs: chosen)
                        await loadItems()
                    }
                }
                .environment(\.palette, palette)
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    @ViewBuilder private var content: some View {
        if let problem {
            CodeNote(text: problem, systemImage: "exclamationmark.triangle") { Task { await loadItems() } }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
        } else if let projects {
            if config?.chosen.isEmpty == true {
                CodeNote(text: "Choose the Projects whose GitHub repositories show here.")
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            } else if projects.allSatisfy({ $0.rows.isEmpty && $0.problem == nil }) {
                CodeNote(text: emptyNote)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            ForEach(projects, id: \.projectID) { project in
                if project.problem != nil || !project.rows.isEmpty { projectSection(project) }
            }
        } else {
            LoadingSkeleton(.rows)
                .accessibilityLabel("Asking GitHub…")
                .listRowBackground(Color.clear)
        }
    }

    private var emptyNote: String {
        switch view {
        case .reviews: "No pull requests are waiting for your review."
        case .failing: "None of your pull requests are failing."
        case .issues: "No open issues are assigned to you."
        }
    }

    private func projectSection(_ project: RemoteGitHubInboxProject) -> some View {
        Section {
            if let problem = project.problem {
                Label(Self.describe(problem), systemImage: "exclamationmark.circle")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(project.rows) { row in
                CodeInboxRow(row: row, isIssue: view == .issues, projectID: project.projectID)
            }
            if let more = project.more {
                Button {
                    Task { await loadMore(project.projectID, cursor: more.cursor, scope: more.scope) }
                } label: {
                    HStack(spacing: 8) {
                        if loadingMore == project.projectID {
                            RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                        }
                        Text("Show More")
                    }
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                }
                .disabled(loadingMore != nil)
            }
        } header: {
            Text(projectName(project)).textCase(nil)
        }
    }

    private func projectName(_ project: RemoteGitHubInboxProject) -> String {
        let name = config?.projects.first { $0.id == project.projectID }?.name
        return [name, project.repository].compactMap { $0 }.joined(separator: " · ")
    }

    static func describe(_ problem: RemoteGitHubInboxProject.Problem) -> String {
        switch problem {
        case .account: "Sign in to GitHub for this Project on your Mac."
        case .access: "Your GitHub account can’t see this repository."
        case .repository: "This Project’s folder doesn’t have a GitHub repository."
        case .unavailable: "GitHub didn’t answer. Pull to try again."
        case .changed: "The repository changed. Pull to refresh."
        case .search: "GitHub’s search failed for this repository."
        }
    }

    private func loadConfig() async {
        do {
            let loaded = try await model.remote.gitHubInbox()
            config = loaded
            if loaded.view != view { view = loaded.view } else { await loadItems() }
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    private func changeView() async {
        guard let config else { return }
        if config.view != view { self.config = try? await model.remote.setGitHubInbox(view: view) }
        await loadItems()
    }

    private func loadItems() async {
        problem = nil
        do {
            projects = try await model.remote.gitHubInboxItems(view)
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    private func loadMore(_ projectID: String, cursor: String, scope: String) async {
        loadingMore = projectID
        defer { loadingMore = nil }
        do {
            let more = try await model.remote.gitHubInboxItems(view, more: (projectID, cursor, scope))
            guard var projects, let index = projects.firstIndex(where: { $0.projectID == projectID }), let page = more.first(where: { $0.projectID == projectID }) else { return }
            projects[index].rows += page.rows.filter { row in !projects[index].rows.contains { $0.id == row.id } }
            projects[index].more = page.more
            self.projects = projects
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }
}

/// One pull request or issue: opens on GitHub in the app's browser, and its chats open in place.
private struct CodeInboxRow: View {
    let row: RemoteGitHubInboxProject.Row
    let isIssue: Bool
    let projectID: String

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Button {
                guard let url = row.url else { return }
                Haptics.open()
                dismiss()
                model.open(url)
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens on GitHub")
            Button(action: workOn) {
                Image(systemName: "hammer")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(workTitle)
            .accessibilityHint("Starts a Mac chat on #\(row.number)")
            chats
        }
        .padding(.vertical, 2)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button(workTitle, systemImage: "hammer", action: workOn).tint(.gray)
        }
        .contextMenu {
            Button(workTitle, systemImage: "hammer", action: workOn)
            if let url = row.url {
                Button("Open on GitHub", systemImage: "arrow.up.right.square") {
                    Haptics.open()
                    dismiss()
                    model.open(url)
                }
            }
        }
    }

    private var workTitle: String { isIssue ? "Work on Issue" : "Work on PR" }

    private func workOn() {
        dismiss()
        model.agent.workOnGitHubItem(kind: isIssue ? "issue" : "pr", number: row.number, title: row.title, url: row.url, projectID: projectID)
    }

    private var detail: String {
        ["#\(row.number)", row.author.map { "by \($0)" }, row.draft ? "Draft" : nil].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private var chats: some View {
        if row.chats.count == 1, let chat = row.chats.first {
            Button {
                open(chat)
            } label: {
                Image(systemName: "bubble.left")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open chat \(chat.title)")
        } else if row.chats.count > 1 {
            Menu {
                ForEach(row.chats, id: \.id) { chat in
                    Button(chat.title, systemImage: chat.archived ? "archivebox" : "bubble.left") { open(chat) }
                }
            } label: {
                // The chat mark with how many, so it reads as the single-chat button does.
                HStack(spacing: 3) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(AuxFont.row)
                    Text("\(row.chats.count)")
                        .font(AuxFont.meta)
                        .monospacedDigit()
                }
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 8)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
            }
            .accessibilityLabel("\(row.chats.count) chats about this \(isIssue ? "issue" : "pull request")")
        }
    }

    private func open(_ chat: RemoteRelatedChat) {
        Haptics.tap()
        dismiss()
        Task { await model.openMacChat(chat.id) }
    }
}

/// Which Projects' repositories the GitHub inbox covers.
private struct CodeInboxProjectsSheet: View {
    let config: RemoteGitHubInboxConfig
    let save: ([String]) -> Void

    @Environment(\.palette) private var palette
    @State private var chosen: Set<String> = []

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(config.projects, id: \.id) { project in
                        let isChosen = chosen.contains(project.id)
                        Button {
                            Haptics.tick()
                            if isChosen { chosen.remove(project.id) } else if chosen.count < config.projectLimit { chosen.insert(project.id) }
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: isChosen ? "checkmark.circle.fill" : "circle")
                                    .font(AuxFont.headline)
                                    .foregroundStyle(isChosen ? palette.ink : palette.inkTertiary)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(project.name).font(AuxFont.row).foregroundStyle(palette.ink)
                                    Text(project.login.map { "Signed in as \($0)" } ?? "Not signed in to GitHub")
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkSecondary)
                                }
                                Spacer(minLength: 0)
                            }
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(isChosen ? [.isSelected, .isButton] : .isButton)
                    }
                } footer: {
                    Text("Up to \(config.projectLimit) Projects.")
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader("Projects") { save(config.projects.map(\.id).filter(chosen.contains)) }
            .onAppear { chosen = Set(config.chosen) }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }
}

extension AppModel {
    /// Opens a Mac chat by its ID, from anywhere in the app.
    func openMacChat(_ id: String) async {
        guard let host = remote.host?.id else { return }
        let session: RemoteSession? = if let known = remote.session(id) {
            known
        } else {
            try? await remote.client.session(id, host: host)
        }
        guard let session else {
            showToast("questionmark.bubble", "That chat isn’t on your Mac anymore.")
            return
        }
        showChat(chatID: session.id)
        await agent.openRemote(session)
    }
}
