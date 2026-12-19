import AuxCore
import AuxRemote
import Testing
@testable import Aux

@MainActor
@Suite("Code screens")
struct CodeScreensTests {
    @Test func fileTreeListsOneFolderLevelFoldersFirst() {
        let paths = ["README.md", "App/Aux/RootView.swift", "App/Aux/Remote/MacHome.swift", "App/main.swift", "docs/a.md", "Package.swift"]
        let top = CodeFileTree(paths: paths, in: "")
        #expect(top.folders == ["App", "docs"])
        #expect(top.files == ["Package.swift", "README.md"])
        let app = CodeFileTree(paths: paths, in: "App")
        #expect(app.folders == ["Aux"])
        #expect(app.files == ["main.swift"])
        #expect(CodeFileTree(paths: paths, in: "Ap").files.isEmpty)
    }

    @Test func wholeFileNumbersEveryLineAndOffsetsAPiece() {
        let layout = DiffLayout(fileText: "one\ntwo\nthree\n")
        #expect(layout.rows.count == 3)
        #expect(layout.rows.map(\.newLineNumber) == [1, 2, 3])
        #expect(layout.lineLabel(for: 1...2) == "L2-L3")
        #expect(layout.lineLabel(for: 0...0, firstLine: 31) == "L31")
        #expect(layout.selectionSummary(for: 2...2, firstLine: 31) == "Line 33")
        #expect(layout.selectionSummary(for: 0...2) == "3 lines")
    }

    @Test func reviewNotesLandOnTheSideGitHubExpects() throws {
        let layout = DiffLayout(reviewHunks: [RemoteReviewSnapshot.Hunk(header: "@@ -10,3 +10,4 @@", lines: [
            .init(text: " let a = 1"), .init(text: "-let b = 2"), .init(text: "+let b = 3"), .init(text: "+let c = 4"), .init(text: " let d = 5"),
        ])])
        #expect(layout.rows.map(\.kind) == [.hunk, .context, .removed, .added, .added, .context])
        let removed = try #require(RemoteReviewNote.target(in: layout, rows: 2...2))
        #expect(removed.side == .left && removed.line == 11 && removed.startLine == nil)
        let added = try #require(RemoteReviewNote.target(in: layout, rows: 3...4))
        #expect(added.side == .right && added.startLine == 11 && added.line == 12)
        let mixed = try #require(RemoteReviewNote.target(in: layout, rows: 1...3))
        #expect(mixed.side == .right && mixed.startLine == 10 && mixed.line == 11)
        #expect(RemoteReviewNote.target(in: layout, rows: 0...0) == nil)
        #expect(RemoteReviewNote(path: "a", side: .right, line: 12, startLine: 11, body: "").lineLabel == "L11-L12")
    }

    @Test func commitSendsOnlyTheChosenFilesInTheMacsOrder() {
        let preview = RemoteCommitPreview(revision: "r", files: ["b.swift", "a.swift", "c.swift"].map { .init(path: $0, status: .modified) })
        #expect(CodeCommitSheet.paths(chosen: ["a.swift", "b.swift", "c.swift"], of: preview) == nil)
        #expect(CodeCommitSheet.paths(chosen: ["c.swift", "b.swift"], of: preview) == ["b.swift", "c.swift"])
    }

    @Test func askingAboutLinesQuotesThemIntoTheDraft() {
        let model = AppModel()
        model.agent.draft = "Why is this here?"
        model.agent.appendCodeReference(path: "App/Main.swift", lines: "L3-L4", code: "let a = 1\nlet b = 2")
        #expect(model.agent.draft == "Why is this here?\n\n`App/Main.swift:L3-L4`\n```swift\nlet a = 1\nlet b = 2\n```")
        model.agent.draft = ""
        model.agent.appendCodeReference(path: "Makefile", lines: "L1", code: "```")
        #expect(model.agent.draft == "`Makefile:L1`\n````\n```\n````")
    }

    @Test func sampleTurnsDifferAndEveryShownFileHasAPatchOrNote() {
        let latest = CodeSamples.files(for: .latestTurn)
        let first = CodeSamples.files(for: .turn("m1"))
        #expect(latest.count > first.count)
        #expect(CodeSamples.files(for: .branch).count == CodeSamples.files.count)
        for file in CodeSamples.files { #expect(CodeSamples.patches[file.path] != nil, "\(file.path) has no sample patch") }
        #expect(RemoteSourceExcerpt(text: CodeSamples.excerpt)?.first == 31)
    }
}
