import Foundation
import Synchronization
import Testing
@testable import AuxRemote

/// Reviewing, committing, browsing and continuing code from the phone, as the Mac answers it.
@Suite("Code parity with the Mac")
struct CodeParityTests {
    @Test func aTurnsFilesAndPatchesComeInOneAnswer() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.checkpoints":
                .init(body: ["result": ["checkpoints": [["messageId": "m2", "at": 1_700_000_100_000], ["messageId": "m1", "at": 1_700_000_000_000]]]])
            default:
                .init(body: ["result": ["from": ["messageId": "m2"], "files": [
                    ["path": "a.swift", "status": "modified", "added": 2, "removed": 1, "binary": false, "patch": "@@ -1,2 +1,3 @@\n x\n-y\n+z\n+w\n"],
                    ["path": "logo.png", "status": "added", "added": .null, "removed": .null, "binary": true, "patch": ""],
                ]]])
            }
        }
        let turns = try await fake.client.checkpoints(of: "s1", host: "h1")
        #expect(turns.map(\.messageID) == ["m2", "m1"])
        #expect(turns[0].at == Date(timeIntervalSince1970: 1_700_000_100))
        let diff = try await fake.client.turnDiff(of: "s1", from: "m2", paths: ["a.swift", "logo.png"], host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "from": "m2", "paths": ["a.swift", "logo.png"]])
        #expect(diff.files.map(\.path) == ["a.swift", "logo.png"])
        #expect(diff.patches["a.swift"]?.lines == [.hunk("@@ -1,2 +1,3 @@"), .context("x"), .removed("y"), .added("z"), .added("w")])
        #expect(diff.patches["logo.png"]?.isBinary == true)
    }

    @Test func aCommitTakesOnlyTheChosenFilesAtTheReviewedRevision() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.commitPreview":
                .init(body: ["result": ["revision": "rev-1", "files": [["path": "a.swift", "status": "M"], ["path": "b.md", "status": "R", "previous": "c.md"]]]])
            case "/remote/hosts/h1/trpc/code.suggestCommit":
                .init(body: ["result": ["message": "Fix the flaky sign-in test"]])
            default:
                .init(body: ["result": ["commit": "abc1234"]])
            }
        }
        let preview = try await fake.client.commitPreview(of: "s1", host: "h1")
        #expect(preview.revision == "rev-1")
        #expect(preview.files == [.init(path: "a.swift", status: .modified), .init(path: "b.md", status: .renamed, previous: "c.md")])
        #expect(try await fake.client.suggestCommitMessage("s1", paths: ["a.swift"], revision: "rev-1", host: "h1") == "Fix the flaky sign-in test")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "scope": ["paths": ["a.swift"]], "revision": "rev-1"])
        _ = try await fake.client.commit("s1", paths: ["a.swift"], revision: "rev-1", message: "  Fix it  ", then: .push, host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "action": "commit_push", "scope": ["paths": ["a.swift"]], "revision": "rev-1", "message": "Fix it"])
        _ = try await fake.client.commit("s1", paths: nil, revision: "rev-1", message: "", host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "action": "commit", "scope": ["all": true], "revision": "rev-1"])
    }

    @Test func aRepositorysFilesReadAsTextOrSayWhyNot() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch (request.path, request.body["path"]?.string) {
            case ("/remote/hosts/h1/trpc/code.files", _): .init(body: ["result": ["files": ["README.md", "src/a.ts"], "truncated": false]])
            case ("/remote/hosts/h1/trpc/code.searchFiles", _):
                .init(body: ["result": ["files": [["path": "src/a.ts", "score": 40, "ranges": []]], "line": 12, "total": 1, "truncated": false]])
            case (_, "big.bin"): .init(body: ["result": ["path": "big.bin", "size": 9_000_000, "tooLarge": true, "text": .null]])
            case (_, "logo.png"): .init(body: ["result": ["path": "logo.png", "size": 20, "binary": true, "text": .null]])
            default: .init(body: ["result": ["path": "src/a.ts", "size": 12, "binary": false, "text": "let a = 1\n"]])
            }
        }
        let listed = try await fake.client.repositoryFiles(in: .chat("s1"), host: "h1")
        #expect(listed.paths == ["README.md", "src/a.ts"] && !listed.truncated)
        let found = try await fake.client.searchFiles(in: .chat("s1"), query: "a:12", host: "h1")
        #expect(found == RemoteFileSearch(paths: ["src/a.ts"], total: 1, line: 12))
        #expect(try await fake.client.sourceFile("src/a.ts", in: .chat("s1"), host: "h1").content == .text("let a = 1\n"))
        #expect(try await fake.client.sourceFile("big.bin", in: .chat("s1"), host: "h1").content == .tooLarge)
        #expect(try await fake.client.sourceFile("logo.png", in: .chat("s1"), host: "h1").content == .binary)
    }

    @Test func aProjectsFilesAreReadWithoutAChatOnlyFromAMacThatOffersIt() async throws {
        let offered = Mutex(["code-review-v1", "code-project-files-v1"])
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status": .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": .array(offered.withLock { $0 }.map(JSONValue.string))]]])
            case "/remote/hosts/h1/trpc/code.files": .init(body: ["result": ["files": ["README.md"], "truncated": false]])
            case "/remote/hosts/h1/trpc/code.searchFiles": .init(body: ["result": ["files": [["path": "README.md"]], "total": 1]])
            default: .init(body: ["result": ["path": "README.md", "binary": false, "text": "hi\n"]])
            }
        }
        #expect(try await fake.client.repositoryFiles(in: .project("p1"), host: "h1").paths == ["README.md"])
        #expect(fake.requests.last?.body == ["projectId": "p1"])
        #expect(try await fake.client.searchFiles(in: .project("p1"), query: "read", host: "h1").paths == ["README.md"])
        #expect(fake.requests.last?.body == ["projectId": "p1", "query": "read", "limit": 50])
        #expect(try await fake.client.sourceFile("README.md", in: .project("p1"), host: "h1").content == .text("hi\n"))
        #expect(fake.requests.last?.body == ["projectId": "p1", "path": "README.md"])
        offered.withLock { $0 = ["code-review-v1"] }
        await #expect(throws: RemoteError.self) { try await fake.client.repositoryFiles(in: .project("p1"), host: "h1") }
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/remoteControl.status")
    }

    @Test func theBranchsPatchesComeInCompareItselfOnAMacThatOffersIt() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["code-review-v1", "code-compare-paths-v1"]]]])
            default: .init(body: ["result": ["base": "main", "commits": [], "files": [
                ["path": "a.swift", "status": "modified", "added": 1, "removed": 1, "patch": "@@ -1 +1 @@\n-a\n+b\n", "binary": false],
                ["path": "b.swift", "status": "added", "added": 1, "removed": 0],
            ]]])
            }
        }
        let diff = try await fake.client.branchDiff(of: "s1", paths: ["a.swift"], host: "h1")
        #expect(diff.files.map(\.path) == ["a.swift", "b.swift"])
        #expect(diff.patches["a.swift"].map { Array($0.lines.prefix(3)) } == [.hunk("@@ -1 +1 @@"), .removed("a"), .added("b")] && diff.patches["b.swift"] == nil)
        #expect(fake.requests.last?.body == ["sessionId": "s1", "paths": ["a.swift"]])
    }

    @Test func excerptsReadAsTheMacWritesThemAndNothingElse() {
        let code = RemoteSourceExcerpt(text: "File: \"src/a b.ts\"\nVersion: 1a2b3c\nLines: 4-5\n\nlet a = 1\nlet b = 2")
        #expect(code == RemoteSourceExcerpt(kind: .code, source: "src/a b.ts", context: "1a2b3c", first: 4, last: 5, body: "let a = 1\nlet b = 2"))
        let terminal = RemoteSourceExcerpt(text: "Terminal: 2\nWorking directory: \"/Users/r/aux\"\nScrollback rows: 10-11\n\n$ ls\nREADME.md")
        #expect(terminal?.kind == .terminal && terminal?.source == "2" && terminal?.context == "/Users/r/aux")
        // The body has to have the lines the range names, and the range has to read forward.
        #expect(RemoteSourceExcerpt(text: "File: \"a.ts\"\nVersion: x\nLines: 4-6\n\nonly one line") == nil)
        #expect(RemoteSourceExcerpt(text: "File: \"a.ts\"\nVersion: x\nLines: 6-4\n\na\nb\nc") == nil)
        #expect(RemoteSourceExcerpt(text: "Just some notes\n\nwith a blank line") == nil)
    }

    @Test func theGitHubInboxListsEachProjectOrSaysWhyItCouldnt() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.githubInbox", "/remote/hosts/h1/trpc/code.setGithubInbox":
                .init(body: ["result": ["projects": [["id": "p1", "name": "Field Notes", "login": "taylor"]], "chosen": ["p1"], "view": "failing", "projectLimit": 20]])
            default:
                .init(body: ["result": [
                    ["projectId": "p1", "repository": "aux/field-notes", "login": "taylor", "scope": .string(String(repeating: "a", count: 64)), "cursor": "c2", "rows": [
                        ["id": "PR_1", "number": 42, "title": "Fix sync", "url": "https://github.com/aux/field-notes/pull/42", "author": "sam", "draft": false,
                         "chats": [["id": "s1", "title": "Review #42", "projectId": "p1", "archived": false]]],
                    ]],
                    ["projectId": "p2", "repository": "aux/web", "error": "account"],
                ]])
            }
        }
        let config = try await fake.client.gitHubInbox(host: "h1")
        #expect(config.view == .failing && config.chosen == ["p1"] && config.projects.first?.login == "taylor")
        _ = try await fake.client.setGitHubInbox(view: .reviews, host: "h1")
        #expect(fake.requests.last?.body == ["view": "reviews"])
        let items = try await fake.client.gitHubInboxItems(.reviews, host: "h1")
        #expect(items[0].rows.first?.chats == [RemoteRelatedChat(id: "s1", title: "Review #42")])
        #expect(items[0].more?.cursor == "c2" && items[1].problem == .account && items[1].rows.isEmpty)
        _ = try await fake.client.gitHubInboxItems(.reviews, more: ("p1", "c2", String(repeating: "a", count: 64)), host: "h1")
        #expect(fake.requests.last?.body["more"]?["cursor"] == "c2")
    }

    @Test func aReviewIsSavedAgainstTheRevisionItWasReadAt() async throws {
        let revision: JSONValue = ["number": 42, "repository": ["selector": "aux/field-notes"], "login": "taylor", "author": "sam",
                                   "head": .string(String(repeating: "1", count: 40)), "base": .string(String(repeating: "2", count: 40)),
                                   "title": "Fix sync", "open": true]
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.reviewSnapshot":
                .init(body: ["result": ["revision": revision, "draft": .null, "files": [["path": "a.swift", "status": "modified"]],
                                        "file": ["path": "a.swift", "hunks": [["header": "@@ -1 +1 @@", "lines": [["text": "-a", "left": 1], ["text": "+b", "right": 1]]]]]]])
            case "/remote/hosts/h1/trpc/code.reviewDraft" where request.body["action"] == "save":
                .init(body: ["result": ["id": "d1", "revision": revision, "verdict": "approve", "body": "", "notes": request.body["notes"] ?? []]])
            default:
                .init(body: ["result": ["url": "https://github.com/aux/field-notes/pull/42#pullrequestreview-1"]])
            }
        }
        let snapshot = try await fake.client.reviewSnapshot(of: "s1", number: 42, path: "a.swift", host: "h1")
        #expect(snapshot.revision.isOwn == false && snapshot.file?.hunks.first?.lines.map(\.left) == [1, nil])
        let note = RemoteReviewNote(path: "a.swift", side: .right, line: 3, startLine: 1, body: "Why?")
        let draft = try await fake.client.saveReview(of: "s1", revision: snapshot.revision, draftID: nil, verdict: .approve, body: "", notes: [note], host: "h1")
        #expect(fake.requests.last?.body["notes"] == [["path": "a.swift", "side": "RIGHT", "line": 3, "startLine": 1, "body": "Why?"]])
        #expect(fake.requests.last?.body["head"] == .string(String(repeating: "1", count: 40)))
        #expect(draft.notes == [note] && draft.revision.matches(snapshot.revision))
        let url = try await fake.client.submitReview(of: "s1", number: 42, draftID: draft.id, host: "h1")
        #expect(url?.fragment == "pullrequestreview-1")
        try await fake.client.reviewOperation(.resolve(threadID: "t1"), of: "s1", revision: snapshot.revision, host: "h1")
        #expect(fake.requests.last?.body["action"] == "resolveThread" && fake.requests.last?.body["commandId"]?.string != nil)
    }

    @Test func localInventoryUsesThePairedScanAndPreservesUnknownUsage() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["state": "scanning", "sessions": [
                ["source": "aux", "key": "s1", "chatId": "s1", "title": "Review", "folder": "Aux", "tokens": 870],
                ["source": "codex", "key": "codex:abc", "title": "Build", "folder": "/project", "lastActive": 1_700_000_500_000],
                ["source": "aux", "key": "s2", "chatId": "s2", "incognito": true],
                ["source": "aux", "key": "s3", "chatId": "s3", "ephemeral": true],
                ["source": "aux", "key": "missing"],
            ]]])
        }
        let inventory = try #require(try await fake.client.localSessions(host: "h1"))
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/nativeSessions.scan")
        #expect(fake.requests.last?.body == ["inventory": true])
        #expect(inventory.scanning)
        #expect(inventory.sessions.map(\.key) == ["s1", "codex:abc"])
        #expect(inventory.sessions.first?.state == .inAux && inventory.sessions.first?.tokens == 870)
        #expect(inventory.sessions.last?.tokens == nil && inventory.sessions.last?.folder == "/project")
        let older = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": ["folders": []]]) }
        #expect(try await older.client.localSessions(host: "h1") == nil)
    }

    @Test func otherToolsSessionsContinueInAuxAndAnOlderMacHasNone() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/nativeSessions.scan":
                .init(body: ["result": ["state": "scanning", "tools": [], "folders": [
                    ["key": "/Users/r/aux", "path": "/Users/r/aux", "name": "aux", "worktrees": [], "counts": ["claude": 1], "total": 1,
                     "lastActive": 1_700_000_500_000, "projectId": "p1"],
                ]]])
            case "/remote/hosts/h1/trpc/nativeSessions.list":
                .init(body: ["result": ["sessions": [
                    ["key": "claude:abc", "tool": "claude", "nativeId": "abc", "title": "", "firstPrompt": "Fix the login bug", "cwd": "/Users/r/aux",
                     "folderKey": "/Users/r/aux", "created": 1_700_000_000_000, "lastActive": 1_700_000_500_000, "turns": 6, "state": "inAux", "chatId": "n_1"],
                ], "cursor": "next"]])
            default:
                .init(body: ["result": ["chats": [["key": "claude:abc", "chatId": "n_1", "title": "Fix the login bug"]],
                                        "failed": [["key": "codex:def", "reason": "Codex has it open."]]]])
            }
        }
        let scan = try #require(try await fake.client.nativeFolders(host: "h1"))
        #expect(scan.scanning && scan.folders.first?.projectID == "p1" && scan.folders.first?.counts == ["claude": 1])
        let listed = try #require(try await fake.client.nativeSessions(folder: "/Users/r/aux", host: "h1"))
        #expect(listed.sessions.first?.title == "Fix the login bug" && listed.sessions.first?.state == .inAux && listed.cursor == "next")
        let result = try await fake.client.continueNativeSessions(["claude:abc", "codex:def"], host: "h1")
        #expect(fake.requests.last?.body == ["keys": ["claude:abc", "codex:def"], "mode": "same"])
        #expect(result.chats.map(\.chatID) == ["n_1"] && result.failed.first?.reason == "Codex has it open.")
        let older = FakeServer.make(credentials: signedIn()) { _ in .init(status: 403, body: ["error": "Procedure is not allowlisted: nativeSessions.scan", "code": "FORBIDDEN"]) }
        #expect(try await older.client.nativeFolders(host: "h1") == nil)
    }
}
