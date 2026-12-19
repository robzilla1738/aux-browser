import AuxRemote
import SwiftUI

/// The code screens that open on their own, from anywhere in the app, as `SheetRoute.code`. Screens about a chat that
/// is open are presented by the chat itself instead, so the chat stays under them.
enum CodeRoute: Hashable {
    /// A chat's changes; `turn` names the user message that started one turn.
    case changes(sessionID: String, turn: String?)
    /// A chat's repository, optionally opened at a file and line.
    case files(sessionID: String, path: String?, line: Int?)
    /// A Project's repository without a chat, from the Project's page, optionally opened at a file and line.
    case projectFiles(projectID: String, path: String?, line: Int?)
    /// A source excerpt quoted into a chat, in its `text/x-aux-source-excerpt` form.
    case excerpt(sessionID: String, text: String)
    /// Reviewing a pull request line by line, through a chat working in its repository.
    case review(sessionID: String, number: Int)
    /// GitHub across the Mac's Projects.
    case gitHub
    /// Other tools' sessions in a Project's folder.
    case otherTools(projectID: String)

    var id: String {
        switch self {
        case .changes(let id, let turn): "code-changes-\(id)-\(turn ?? "latest")"
        case .files(let id, let path, _): "code-files-\(id)-\(path ?? "")"
        case .projectFiles(let id, let path, _): "code-project-files-\(id)-\(path ?? "")"
        case .excerpt(let id, let text): "code-excerpt-\(id)-\(text.hashValue)"
        case .review(let id, let number): "code-review-\(id)-\(number)"
        case .gitHub: "code-github"
        case .otherTools(let id): "code-other-tools-\(id)"
        }
    }
}

/// A code screen opened by route: finds its chat or Project, then shows it.
struct CodeRouteView: View {
    let route: CodeRoute

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var fetched: RemoteSession?
    @State private var problem: String?

    var body: some View {
        switch route {
        case .gitHub:
            CodeReviewInbox()
        case .projectFiles(let projectID, let path, let line):
            CodeFilesSheet(scope: .project(projectID), path: path, line: line)
        case .otherTools(let projectID):
            if let project = model.remote.projects.first(where: { $0.id == projectID }) {
                CodeOtherToolsSheet(project: project)
            } else {
                missing("That Project isn’t on your Mac anymore.")
            }
        case .changes(let id, _), .files(let id, _, _), .excerpt(let id, _), .review(let id, _):
            if let session = model.remote.session(id) ?? fetched {
                chatScreen(session)
            } else if let problem {
                missing(problem)
            } else {
                LoadingSkeleton(.code)
                    .task { await fetch(id) }
            }
        }
    }

    @ViewBuilder private func chatScreen(_ session: RemoteSession) -> some View {
        switch route {
        case .changes(_, let turn):
            RemoteChangesSheet(session: session, turn: turn)
        case .files(_, let path, let line):
            CodeFilesSheet(session: session, path: path, line: line)
        case .excerpt(_, let text):
            if let excerpt = RemoteSourceExcerpt(text: text) {
                CodeExcerptSheet(session: session, excerpt: excerpt)
            } else {
                missing("This excerpt can’t be read.")
            }
        case .review(_, let number):
            CodeReviewSheet(session: session, number: number)
        case .gitHub, .otherTools, .projectFiles:
            EmptyView()
        }
    }

    private func missing(_ text: String) -> some View {
        NavigationStack {
            ScrollView { CodeNote(text: text, systemImage: "questionmark.folder") }
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .sheetHeader("Code")
        }
        .presentationDetents([.medium])
    }

    private func fetch(_ id: String) async {
        do {
            fetched = try await model.remote.client.session(id, host: model.remote.codeHost())
        } catch {
            problem = error.localizedDescription
        }
    }
}

#if DEBUG
extension CodeRoute {
    /// The sample Mac’s code screens, for checking each by eye: `-AuxCode changes|turn|files|file|
    /// projectFiles|projectFile|excerpt|review|github|tools`.
    static func sample(_ name: String) -> CodeRoute? {
        switch name {
        case "changes": .changes(sessionID: "s1", turn: nil)
        case "turn": .changes(sessionID: "s1", turn: "m1")
        case "files": .files(sessionID: "s1", path: nil, line: nil)
        case "file": .files(sessionID: "s1", path: "App/Aux/Remote/MacHome.swift", line: 31)
        case "projectFiles": .projectFiles(projectID: "p1", path: nil, line: nil)
        case "projectFile": .projectFiles(projectID: "p1", path: "App/Aux/Remote/MacHome.swift", line: 31)
        case "excerpt": .excerpt(sessionID: "s1", text: CodeSamples.excerpt)
        case "review": .review(sessionID: "s1", number: CodeSamples.pullRequest.number)
        case "github": .gitHub
        case "tools": .otherTools(projectID: "p1")
        default: nil
        }
    }
}
#endif
