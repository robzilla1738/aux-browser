import AuxRemote
import SwiftUI

/// Pull requests waiting on your review, under the inbox's shelves: one row that opens GitHub across the Mac's
/// Projects (or this Project's), shown only while there is something to review.
struct CodeHomeReviewSlot: View {
    var projectID: String?

    @Environment(AppModel.self) private var model
    @State private var waiting: Int?

    var body: some View {
        Group {
            if let waiting, waiting > 0 {
                CodeHomeLinkRow(title: waiting == 1 ? "1 pull request to review" : "\(waiting) pull requests to review",
                                symbol: "arrow.triangle.pull", hint: "Opens GitHub") {
                    model.sheet = .code(.gitHub)
                }
            }
        }
        .task(id: "\(model.remote.host?.id ?? "")|\(projectID ?? "")") {
            let projects = try? await model.remote.gitHubInboxItems(.reviews)
            waiting = projects?
                .filter { projectID == nil || $0.projectID == projectID }
                .reduce(0) { $0 + $1.rows.count }
        }
    }
}

/// Sessions from the other coding tools in this Project's folder, to continue in Aux. Only on a Project's page,
/// since those sessions belong to a folder.
struct CodeHomeOtherToolsSlot: View {
    var projectID: String?

    @Environment(AppModel.self) private var model

    var body: some View {
        if let projectID, let project = model.remote.projects.first(where: { $0.id == projectID }) {
            VStack(alignment: .leading, spacing: 20) {
                CodeHomeLinkRow(title: "Browse Files", symbol: "folder", hint: "Opens this Project's files") {
                    model.sheet = .code(.projectFiles(projectID: project.id, path: nil, line: nil))
                }
                CodeOtherToolsSection(project: project)
            }
        }
    }
}

/// One card row on Code's list that opens a sheet: a symbol, what it opens, and a chevron.
struct CodeHomeLinkRow: View {
    var title: String
    var symbol: String
    var hint: String
    var action: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(AuxFont.row)
                    .frame(width: 24)
                    .accessibilityHidden(true)
                Text(title)
                    .font(AuxFont.row)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .workspaceCard(cornerRadius: 18)
        .accessibilityHint(hint)
    }
}

/// Project navigation stays separate from the chat list so changing projects never counts
/// as a selection. The same folder name on two Macs has two distinct destinations.
struct InboxProjectFolders: View {
    var allMacs: Bool
    var query: String

    private struct Folder: Identifiable {
        let host: RemoteHost
        let project: RemoteProject
        var id: String { "\(host.id)/\(project.id)" }
    }

    @Environment(AppModel.self) private var model
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    private var folders: [Folder] {
        let remote = model.remote
        let hosts = allMacs ? remote.hosts.filter(\.remoteControlEnabled) : remote.host.map { [$0] } ?? []
        return hosts.flatMap { host in
            remote.projects(on: host.id).compactMap { project -> Folder? in
                guard !project.archived, query.isEmpty || project.name.localizedStandardContains(query)
                        || project.workspacePath?.localizedStandardContains(query) == true else { return nil }
                return Folder(host: host, project: project)
            }
        }.sorted { lhs, rhs in
            let left = lhs.project.lastActiveAt ?? .distantPast, right = rhs.project.lastActiveAt ?? .distantPast
            if left != right { return left > right }
            let order = lhs.project.name.localizedStandardCompare(rhs.project.name)
            return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
        }
    }

    var body: some View {
        let folders = folders
        if !folders.isEmpty {
            FoldableSection("Projects", count: folders.count, key: "inbox", filtered: !query.isEmpty) {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        ForEach(folders) { folder in chip(folder) }
                        if query.isEmpty && model.remote.isReady { NewProjectChip { inbox.showsNewProject = true } }
                    }
                }
                .scrollIndicators(.hidden)
            }
            .id(query)
        }
    }

    private func chip(_ folder: Folder) -> some View {
        Button {
            Haptics.open()
            model.openProject(folder.project.id, host: folder.host.id)
        } label: {
            HStack(spacing: 8) {
                ProjectGlyph(size: 18)
                VStack(alignment: .leading, spacing: 2) {
                    Text(folder.project.name).font(AuxFont.row)
                    if allMacs {
                        Text(folder.host.name).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                    }
                }
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                .multilineTextAlignment(.leading)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .frame(maxWidth: 240, minHeight: 44)
            .workspaceCard(cornerRadius: 18)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityHint("Opens the project’s chats and files")
    }
}
