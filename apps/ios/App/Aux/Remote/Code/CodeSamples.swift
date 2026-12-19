import AuxRemote
import Foundation

/// The sample Mac's code: its changes, files, pull requests and other tools' sessions, so every code screen can be
/// seen and checked without a Mac (`-AuxRemoteDemo sample`).
enum CodeSamples {
    static let files = [
        RemoteChangedFile(path: "App/Aux/Remote/MacHome.swift", status: .modified, added: 14, removed: 4),
        RemoteChangedFile(path: "App/Aux/Remote/RemoteChanges.swift", status: .added, added: 18, removed: 0),
        RemoteChangedFile(path: "Tests/AuxTests/RemoteChangesTests.swift", status: .added, added: 9, removed: 0),
        RemoteChangedFile(path: "docs/sync-guide.md", status: .renamed, from: "docs/desktop.md", added: 2, removed: 2),
        RemoteChangedFile(path: "App/Aux/Resources/mark.png", status: .modified),
    ]

    /// The first turn changed only the first two files.
    static func files(for scope: CodeChangeScope) -> [RemoteChangedFile] {
        switch scope {
        case .turn(let id) where id == checkpoints.last?.messageID: Array(files.prefix(2))
        case .latestTurn, .turn: Array(files.prefix(4))
        case .branch: files
        }
    }

    static let checkpoints = [
        RemoteTurnCheckpoint(messageID: "m3", at: .now - 240),
        RemoteTurnCheckpoint(messageID: "m2", at: .now - 1_800),
        RemoteTurnCheckpoint(messageID: "m1", at: .now - 5_400),
    ]

    static let patches: [String: RemoteFileDiff] = [
        "App/Aux/Remote/MacHome.swift": RemoteFileDiff(patch: """
        @@ -41,11 +41,16 @@ struct MacHome: View {
             @Environment(AppModel.self) private var model
             @Environment(\\.palette) private var palette
             @State private var refreshing = false

             var body: some View {
                 ScrollView {
                     if model.remote.reachesMacs {
                         VStack(alignment: .leading, spacing: 28) { signedIn }
        -                .animation(Motion.snappy, value: arrangement)
        +                .animation(model.chatRoute == nil ? Motion.snappy : nil, value: arrangement)
                     } else {
                         RemoteSignInView()
                     }
        +        // Changes arriving while a chat is open land quietly, so the list never jumps under a finger.
                 }
                 .frame(maxWidth: Layout.panel, alignment: .leading)
             }
        @@ -88,8 +93,12 @@ extension MacHome {
             @MainActor
             private func recoverOnForeground(networkChanged: Bool) async {
        -        guard !refreshing else { return }
        -        refreshing = true
        -        await model.remote.refresh()
        +        guard !refreshing, let host = model.remote.host?.id else { return }
        +        refreshing = true
        +        defer { refreshing = false }
        +        let outcome = await model.remote.client.recoverChannel(host: host, networkChanged: networkChanged, probeTimeout: .seconds(2))
        +        if outcome?.replacedSocket == true { await model.remote.refresh(chatsOnly: true) }
             }
        """),
        "App/Aux/Remote/RemoteChanges.swift": RemoteFileDiff(patch: """
        @@ -0,0 +1,18 @@
        +import AuxRemote
        +import SwiftUI
        +
        +/// What a Mac chat's agent changed, every file at once.
        +struct RemoteChangesSheet: View {
        +    let session: RemoteSession
        +    var turn: String?
        +
        +    @Environment(AppModel.self) private var model
        +    @State private var sections: [DiffFileSection] = []
        +
        +    var body: some View {
        +        NativeDiffTableView(sections: sections, wrapLines: false, selection: .constant(nil), jump: .constant(nil))
        +            .task { sections = await model.remote.loadSections(of: session.id, turn: turn) }
        +    }
        +}
        +
        +// Long lines scroll sideways together; the file headers stay put while they do.
        """),
        "Tests/AuxTests/RemoteChangesTests.swift": RemoteFileDiff(patch: """
        @@ -0,0 +1,9 @@
        +import Testing
        +@testable import Aux
        +
        +struct RemoteChangesTests {
        +    @Test func testFilesHideAndShow() {
        +        #expect(RemoteChangesSheet.isTestFile("Tests/AuxTests/RemoteChangesTests.swift"))
        +        #expect(!RemoteChangesSheet.isTestFile("App/Aux/Remote/RemoteChanges.swift"))
        +    }
        +}
        """),
        "docs/sync-guide.md": RemoteFileDiff(patch: """
        @@ -3,4 +3,4 @@
         Aux keeps your work in one place.
        -Changes show one file at a time.
        +Changes show every file at once, and long lines scroll sideways.
        -Comments go to the chat.
        +Comments on a line go to the chat as a review.
        """),
        "App/Aux/Resources/mark.png": RemoteFileDiff(lines: [], isBinary: true),
    ]

    static var commitPreview: RemoteCommitPreview {
        #if DEBUG
        let staged = UserDefaults.standard.bool(forKey: "AuxStagedHunksDemo") ? ["App/Aux/Remote/MacHome.swift"] : []
        #else
        let staged: [String] = []
        #endif
        return RemoteCommitPreview(revision: "sample-revision", files: files.map { file in
            let status: RemoteCommitPreview.File.Status = switch file.status {
            case .added: .added
            case .deleted: .deleted
            case .renamed: .renamed
            case .modified: .modified
            }
            return RemoteCommitPreview.File(path: file.path, status: status, previous: file.from)
        }, stagedFiles: staged)
    }

    static var stagedFiles: RemoteStagedFilesResult {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "AuxStagedHunksDemo") {
            return RemoteStagedFilesResult(
                files: [
                    .init(path: "App/Aux/Remote/MacHome.swift", status: "MM", staged: true, unstaged: true),
                    .init(path: "App/Aux/Remote/RemoteChanges.swift", status: "A ", staged: true, unstaged: false),
                ],
                stagedFiles: ["App/Aux/Remote/MacHome.swift", "App/Aux/Remote/RemoteChanges.swift"]
            )
        }
        #endif
        return RemoteStagedFilesResult(
            files: files.map { .init(path: $0.path, status: " M", staged: false, unstaged: true) },
            stagedFiles: []
        )
    }

    static var conflicts: RemoteConflictsResult {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "AuxConflictsDemo") {
            return RemoteConflictsResult(
                hasConflicts: true,
                operation: "rebase",
                branch: "feat/ios-coding-parity",
                base: "main",
                files: [
                    .init(path: "App/Aux/Remote/MacHome.swift", status: "UU", conflictMarkers: 2, preview: "<<<<<<< HEAD\n.animation(nil, value: arrangement)"),
                    .init(path: "App/Aux/Agent/ChatComposer.swift", status: "UU", conflictMarkers: 1, preview: "<<<<<<< HEAD\nprivate var resting: Bool"),
                ]
            )
        }
        #endif
        return RemoteConflictsResult(hasConflicts: false)
    }

    static let prChecks = RemotePRChecksResult(
        number: 412,
        title: "Add live terminal streaming and diff comments",
        url: URL(string: "https://github.com/example/field-notes/pull/412"),
        headSha: "3f9c2e1a",
        state: "OPEN",
        checks: [
            RemotePRCheck(name: "iOS Unit Tests", status: .failing, rawStatus: "FAILURE", url: URL(string: "https://github.com/example/field-notes/actions/runs/9182/job/401"), required: true, runID: "9182", jobID: "401", isActions: true, hasLog: true),
            RemotePRCheck(name: "NotesKit Swift Tests", status: .passing, rawStatus: "SUCCESS", url: URL(string: "https://github.com/example/field-notes/actions/runs/9182/job/402"), required: true, runID: "9182", jobID: "402", isActions: true, hasLog: true),
            RemotePRCheck(name: "Strict Concurrency Check", status: .pending, rawStatus: "IN_PROGRESS", url: URL(string: "https://github.com/example/field-notes/actions/runs/9182/job/403"), required: false, runID: "9182", jobID: "403", isActions: true, hasLog: false),
        ]
    )

    static func prCheckLog(for check: String?) -> RemotePRCheckLog {
        RemotePRCheckLog(
            number: 412,
            check: check ?? "iOS Unit Tests",
            status: "failing",
            url: URL(string: "https://github.com/example/field-notes/actions/runs/9182/job/401"),
            log: """
            Test Suite 'RemoteChangesTests' started at 2026-12-14 09:12:04.118
            Test Case '-[AuxTests.RemoteChangesTests testHunkStagingRestoresSelection]' failed (0.142 seconds).
            /Users/runner/work/field-notes/Tests/AuxTests/RemoteChangesTests.swift:48: error: XCTAssertEqual failed: ("0") is not equal to ("1")
            Expected staged hunk count to equal 1 after stageHunk succeeded.
            ** TEST FAILED **
            """,
            errors: [
                "RemoteChangesTests.swift:48: XCTAssertEqual failed: (\"0\") is not equal to (\"1\")",
                "Expected staged hunk count to equal 1 after stageHunk succeeded.",
            ],
            truncated: false
        )
    }

    static let symbols: [RemoteCodeSymbol] = [
        .init(name: "RemoteTranscript", kind: "struct", path: "Packages/NotesKit/Sources/AuxRemote/RemoteTranscript.swift", line: 12),
        .init(name: "ChatComposer", kind: "struct", path: "App/Aux/Agent/ChatComposer.swift", line: 18),
        .init(name: "NativeDiffTableView", kind: "struct", path: "App/Aux/Remote/NativeDiffView.swift", line: 45),
        .init(name: "AgentStore", kind: "class", path: "App/Aux/Agent/AgentStore.swift", line: 108),
    ]

    static func contextDiff(scope: String) -> RemoteContextDiff {
        RemoteContextDiff(
            scope: scope,
            files: ["App/Aux/Remote/MacHome.swift"],
            stat: "1 file changed, 6 insertions(+), 4 deletions(-)",
            diff: patches["App/Aux/Remote/MacHome.swift"]?.unifiedPatch ?? ""
        )
    }

    static let contextCommits = RemoteContextCommits(
        branch: "feat/ios-coding-parity",
        commits: [
            .init(sha: "3f9c2e1a7b01", subject: "Stream live bash output frames on iPhone", author: "Taylor", relativeDate: "18m ago"),
            .init(sha: "9a4b7d2c1e04", subject: "Detect forward sequence gaps in RemoteTranscript", author: "Taylor", relativeDate: "1h ago"),
            .init(sha: "6e12c80f9a22", subject: "Add contextUsage breakdown and Verify-on-Stop sheet", author: "Taylor", relativeDate: "3h ago"),
        ]
    )

    static let contextConsole = RemoteContextConsole(
        available: true,
        targetID: "tab-1",
        url: "http://localhost:5173/settings",
        entries: [
            .init(id: "c1", level: "error", text: "TypeError: Cannot read properties of undefined (reading 'serviceTier')", source: "SettingsView.tsx:84"),
            .init(id: "c2", level: "warning", text: "MCP server 'github' is also configured in Claude Code", source: "mcp-panel.ts:41"),
        ],
        errorCount: 1,
        warningCount: 1
    )

    static let contextNetwork = RemoteContextNetwork(
        available: true,
        targetID: "tab-1",
        url: "http://localhost:5173/settings",
        capturing: true,
        entries: [
            .init(id: "n1", method: "POST", url: "http://localhost:5173/api/trpc/mcp.setChatServers", status: 500, durationMs: 142, error: "Internal Server Error"),
            .init(id: "n2", method: "GET", url: "http://localhost:5173/api/trpc/sessions.contextUsage", status: 200, durationMs: 38),
        ],
        failedCount: 1
    )

    static let suggestedCommitMessage = "Show every changed file at once on the phone"

    // MARK: Files

    static let repositoryFiles = [
        "AGENTS.md", "README.md", "project.yml",
        "App/Aux/AuxApp.swift", "App/Aux/RootView.swift",
        "App/Aux/Agent/AgentSheet.swift", "App/Aux/Agent/ChatComposer.swift", "App/Aux/Agent/ChatInfoPanel.swift",
        "App/Aux/Design/Components.swift", "App/Aux/Design/Typography.swift",
        "App/Aux/Model/AppModel.swift", "App/Aux/Model/DemoLaunch.swift",
        "App/Aux/Remote/MacHome.swift", "App/Aux/Remote/NativeDiffView.swift", "App/Aux/Remote/RemoteChanges.swift",
        "App/Aux/Remote/RemoteStore.swift", "App/Aux/Remote/Code/CodeFilesSheet.swift",
        "App/Aux/Resources/mark.png",
        "Packages/NotesKit/Package.swift", "Packages/NotesKit/Sources/AuxRemote/RemoteControl.swift",
        "Packages/NotesKit/Sources/AuxRemote/RemoteCode.swift", "Packages/NotesKit/Sources/AuxCore/DiffSyntaxHighlighter.swift",
        "Tests/AuxTests/RemoteChangesTests.swift", "docs/sync-guide.md",
    ]

    static func sourceFile(_ path: String) -> RemoteSourceFile {
        if path.hasSuffix(".png") { return RemoteSourceFile(path: path, size: 18_204, content: .binary) }
        let text = switch path {
        case "README.md": """
            # Aux for iPhone

            The browser in your pocket, and a window onto the Mac you code on.

            ## Build

            Run `xcodegen generate`, then open `FieldNotes.xcodeproj`. The app and its widgets share NotesKit, in `Packages/NotesKit`.

            """
        default: sampleSwift
        }
        return RemoteSourceFile(path: path, size: text.utf8.count, content: .text(text))
    }

    private static let sampleSwift = """
        import AuxRemote
        import SwiftUI

        /// The Mac's chats, projects and what needs you, on the Code tab.
        struct MacHome: View {
            @Environment(AppModel.self) private var model
            @Environment(\\.palette) private var palette
            @State private var refreshing = false

            var body: some View {
                ScrollView {
                    if model.remote.reachesMacs {
                        VStack(alignment: .leading, spacing: 28) { signedIn }
                            .animation(model.chatRoute == nil ? Motion.snappy : nil, value: arrangement)
                    } else {
                        RemoteSignInView()
                    }
                }
                .frame(maxWidth: Layout.panel, alignment: .leading)
                .refreshable { await model.remote.refresh() }
            }

            private var arrangement: [String] { model.remote.sessions.map(\\.id) }

            @ViewBuilder private var signedIn: some View {
                ForEach(model.remote.needsYou) { session in
                    RemoteSessionRow(session: session)
                }
            }

            @MainActor
            private func recoverOnForeground(networkChanged: Bool) async {
                guard !refreshing, let host = model.remote.host?.id else { return }
                refreshing = true
                defer { refreshing = false }
                let outcome = await model.remote.client.recoverChannel(host: host, networkChanged: networkChanged, probeTimeout: .seconds(2))
                if outcome?.replacedSocket == true { await model.remote.refresh(chatsOnly: true) }
            }
        }

        """

    static let excerpt = """
        File: "App/Aux/Remote/MacHome.swift"
        Version: 3f9c2e1
        Lines: 31-37

        @MainActor
        private func recoverOnForeground(networkChanged: Bool) async {
            guard !refreshing, let host = model.remote.host?.id else { return }
            refreshing = true
            defer { refreshing = false }
            let outcome = await model.remote.client.recoverChannel(host: host, networkChanged: networkChanged, probeTimeout: .seconds(2))
            if outcome?.replacedSocket == true { await model.remote.refresh(chatsOnly: true) }
        """

    // MARK: GitHub

    static let inboxConfig = RemoteGitHubInboxConfig(projects: [
        .init(id: "p2", name: "Aux", login: "taylor"),
        .init(id: "p1", name: "Field Notes", login: "taylor"),
        .init(id: "p3", name: "Notes Cloud"),
        .init(id: "p4", name: "Website"),
    ], chosen: ["p1", "p2", "p3"])

    static func inbox(_ view: RemoteGitHubInboxView) -> [RemoteGitHubInboxProject] {
        switch view {
        case .reviews: [
            RemoteGitHubInboxProject(projectID: "p1", repository: "aux-app/field-notes", login: "taylor", rows: [
                .init(id: "PR_412", number: 412, title: "Show every changed file at once", url: URL(string: "https://github.com/example/field-notes/pull/412"),
                      author: "sam", chats: [RemoteRelatedChat(id: "s3", title: "Polish the onboarding screens")]),
                .init(id: "PR_409", number: 409, title: "Keep the composer one row at rest", url: URL(string: "https://github.com/example/field-notes/pull/409"),
                      author: "maria", draft: true),
            ]),
            RemoteGitHubInboxProject(projectID: "p2", repository: "aux-app/aux", login: "taylor", rows: [
                .init(id: "PR_1880", number: 1880, title: "Continue Codex sessions in Aux with their history", url: URL(string: "https://github.com/example/field-notes/pull/1880"),
                      author: "devon", chats: [RemoteRelatedChat(id: "s4", title: "Release notes for 1.26"), RemoteRelatedChat(id: "s5", title: "Summarize this week's pull requests")]),
            ]),
            RemoteGitHubInboxProject(projectID: "p3", repository: "aux-app/notes-cloud", problem: .account),
        ]
        case .failing: [
            RemoteGitHubInboxProject(projectID: "p1", repository: "aux-app/field-notes", login: "taylor", rows: [
                .init(id: "PR_405", number: 405, title: "Pair over the local network first", url: URL(string: "https://github.com/example/field-notes/pull/405"), author: "taylor"),
            ]),
            RemoteGitHubInboxProject(projectID: "p2", repository: "aux-app/aux", login: "taylor"),
            RemoteGitHubInboxProject(projectID: "p3", repository: "aux-app/notes-cloud", problem: .account),
        ]
        case .issues: [
            RemoteGitHubInboxProject(projectID: "p1", repository: "aux-app/field-notes", login: "taylor", rows: [
                .init(id: "I_77", number: 77, title: "Diff rows clip at the largest text size", url: URL(string: "https://github.com/example/field-notes/issues/77"), author: "sam"),
            ]),
            RemoteGitHubInboxProject(projectID: "p2", repository: "aux-app/aux", login: "taylor"),
            RemoteGitHubInboxProject(projectID: "p3", repository: "aux-app/notes-cloud", problem: .account),
        ]
        }
    }

    static let pullRequest = RemotePullRequestRevision(number: 412, repository: "aux-app/field-notes", login: "taylor",
                                                       head: String(repeating: "3f9c2e1a", count: 5), base: String(repeating: "8d01b7c4", count: 5),
                                                       title: "Show every changed file at once", author: "sam")

    static func review(path: String?) -> RemoteReviewSnapshot {
        let files = ["App/Aux/Remote/MacHome.swift", "App/Aux/Remote/RemoteChanges.swift", "docs/sync-guide.md"]
            .map { RemoteReviewSnapshot.File(path: $0) }
        let chosen = path ?? files[0].path
        let hunks = (patches[chosen]?.lines ?? []).reduce(into: [RemoteReviewSnapshot.Hunk]()) { hunks, line in
            switch line {
            case .hunk(let header): hunks.append(.init(header: header, lines: []))
            case .context(let text): hunks[hunks.count - 1].lines.append(.init(text: " " + text))
            case .added(let text): hunks[hunks.count - 1].lines.append(.init(text: "+" + text))
            case .removed(let text): hunks[hunks.count - 1].lines.append(.init(text: "-" + text))
            }
        }
        return RemoteReviewSnapshot(revision: pullRequest, files: files, file: (chosen, hunks))
    }

    static let reviewActivity = RemoteReviewActivity(revision: pullRequest, viewed: ["App/Aux/Remote/MacHome.swift": .unviewed], threads: [
        .init(id: "t1", path: "App/Aux/Remote/MacHome.swift", line: 49, comments: [
            .init(id: "c1", body: "Does this still animate when a chat opens over the list?", author: "sam"),
            .init(id: "c2", body: "No: with a chat open, changes land without animation.", author: "taylor"),
        ]),
    ])

    // MARK: Other tools

    static let nativeFolders = [
        RemoteNativeFolder(key: "/Users/demo/Code/field-notes", path: "/Users/demo/Code/field-notes", name: "field-notes",
                           counts: ["claude": 3, "codex": 2, "t3": 1], total: 6, lastActive: .now - 900, projectID: "p1"),
        RemoteNativeFolder(key: "/Users/demo/Code/notes-desktop", path: "/Users/demo/Code/notes-desktop", name: "aux",
                           counts: ["codex": 4, "opencode": 1], total: 5, lastActive: .now - 7_200, projectID: "p2"),
    ]

    static func nativeSessions(folder: String?) -> [RemoteNativeSession] {
        let all = [
            RemoteNativeSession(key: "claude:7c1e", tool: "claude", title: "Make the pairing sheet resume after a dropped relay", folder: "/Users/demo/Code/field-notes",
                                branch: "fix/pairing-resume", lastActive: .now - 900, turns: 14, model: "claude-opus-4-5", state: .none),
            RemoteNativeSession(key: "codex:019a", tool: "codex", title: "Profile the chat list scroll on an iPhone SE", folder: "/Users/demo/Code/field-notes",
                                lastActive: .now - 3_600, turns: 8, model: "gpt-5.2-codex", state: .running, holder: "Codex"),
            RemoteNativeSession(key: "t3:4d2b", tool: "t3", title: "Write the 1.0.20 release notes", folder: "/Users/demo/Code/field-notes",
                                lastActive: .now - 26 * 3_600, turns: 5, state: .inAux, chatID: "s4"),
            RemoteNativeSession(key: "claude:a903", tool: "claude", title: "Why does the widget timeline stop after midnight?", folder: "/Users/demo/Code/field-notes",
                                lastActive: .now - 3 * 86_400, turns: 22, state: .none),
            RemoteNativeSession(key: "codex:77ee", tool: "codex", title: "Move the relay retry policy into one table", folder: "/Users/demo/Code/notes-desktop",
                                branch: "relay-retries", lastActive: .now - 7_200, turns: 11, state: .openElsewhere, holder: "Codex"),
            RemoteNativeSession(key: "opencode:52aa", tool: "opencode", title: "Audit the daemon's file watchers", folder: "/Users/demo/Code/notes-desktop",
                                lastActive: .now - 2 * 86_400, turns: 6, state: .none),
        ]
        return folder.map { key in all.filter { $0.folder == key } } ?? all
    }
}
